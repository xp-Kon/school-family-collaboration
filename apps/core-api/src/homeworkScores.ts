import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import {
  homeworkScoreImportSchema, homeworkScorePolicy, homeworkScorePreviewSchema,
  type Capability,
  type HomeworkScoreList, type HomeworkScorePreview, type HomeworkScorePreviewError,
  type HomeworkScorePreviewRow, type HomeworkScoreRow,
} from '../../../packages/contracts/src/index.js';
import { idempotent, requireIdempotencyKey } from './notifications.js';
import { conflict, invalid, invisible, schoolTransaction, uuid, type Identity } from './security.js';
import { mapSqlState } from './db-errors.js';

interface RosterStudent { id: string; name: string }
interface AnalyzeResult {
  hash: string; rows: HomeworkScorePreviewRow[]; errors: HomeworkScorePreviewError[];
}
interface ScoreRow {
  assignment_id: string; student_id: string; student_name: string; score: string;
  comment: string | null; version: number; updated_at: Date;
}

async function transaction<T>(school: string, identity: Identity,
  work: (client: PoolClient, capability: Capability) => Promise<T>): Promise<T> {
  return schoolTransaction(school, identity, work).catch(mapSqlState);
}

async function publishedAssignment(client: PoolClient, school: string, id: string): Promise<string> {
  const result = await client.query<{ class_id: string; status: string }>(
    'SELECT class_id,status FROM core.homework_assignments WHERE school_id=$1 AND id=$2', [school, id]);
  if (!result.rows[0] || result.rows[0].status !== 'published') throw invisible();
  return result.rows[0].class_id;
}
async function assignmentVisible(client: PoolClient, school: string, id: string): Promise<string> {
  const result = await client.query<{ class_id: string }>(
    'SELECT class_id FROM core.homework_assignments WHERE school_id=$1 AND id=$2', [school, id]);
  if (!result.rows[0]) throw invisible();
  return result.rows[0].class_id;
}
async function rosterRows(client: PoolClient, school: string, classId: string): Promise<RosterStudent[]> {
  const result = await client.query<RosterStudent>(`SELECT id,name FROM core.students
    WHERE school_id=$1 AND class_id=$2 AND active ORDER BY name,id`, [school, classId]);
  return result.rows;
}

const scorePattern = /^(?:100(?:\.0{1,2})?|(?:[0-9]|[1-9][0-9])(?:\.[0-9]{1,2})?)$/;
const scoreListQuery = z.object({ studentId: z.string().uuid().optional() }).strict();

// 空行跳过，行号仍按原文从 1 数
function scoreLines(text: string): { line: number; value: string }[] {
  const result: { line: number; value: string }[] = [];
  text.split(/\r?\n/).forEach((raw, index) => {
    const value = raw.trim();
    if (value) result.push({ line: index + 1, value });
  });
  if (!result.length || result.length > homeworkScorePolicy.maxLines) throw invalid();
  return result;
}

function analyzeText(text: string, roster: RosterStudent[]): AnalyzeResult {
  const errors: HomeworkScorePreviewError[] = [];
  const rows: HomeworkScorePreviewRow[] = [];
  const byName = new Map<string, RosterStudent[]>();
  for (const student of roster) {
    const matches = byName.get(student.name);
    if (matches) matches.push(student); else byName.set(student.name, [student]);
  }
  const seen = new Map<string, number>();
  for (const { line, value } of scoreLines(text)) {
    // 评语里可能出现同一个分隔符，要拼回去
    const separator = value.includes('\t') ? '\t' : value.includes(',') ? ',' : value.includes('，') ? '，' : '';
    const parts = separator ? value.split(separator) : [value];
    if (parts.length < 2) {
      errors.push({ line, message: '格式应为“学生姓名,分数[,评语]”。' });
      continue;
    }
    const name = parts[0]!.trim();
    const scoreText = parts[1]!.trim();
    const commentText = parts.length > 2 ? parts.slice(2).join(separator).trim() : '';
    const messages: string[] = [];
    if (!name) messages.push('学生姓名不能为空。');
    if (!scorePattern.test(scoreText)) {
      messages.push(`分数需为 0 至 ${homeworkScorePolicy.maxScore} 之间、最多两位小数的数字。`);
    }
    if (commentText.length > homeworkScorePolicy.commentMaxLength) {
      messages.push(`评语最多 ${homeworkScorePolicy.commentMaxLength} 个字符。`);
    }
    let student: RosterStudent | undefined;
    if (name) {
      const matches = byName.get(name) ?? [];
      if (!matches.length) {
        messages.push(`班级中没有找到在读学生“${name}”，请核对姓名。`);
      } else if (matches.length > 1) {
        messages.push(`班级内有多位学生叫“${name}”，无法确定是哪一位。`);
      } else {
        const found = matches[0]!;
        student = found;
        const previous = seen.get(found.id);
        if (previous !== undefined) messages.push(`该学生与第 ${previous} 行重复，请合并为一行。`);
        else seen.set(found.id, line);
      }
    }
    if (!messages.length && student) {
      rows.push({ line, studentId: student.id, studentName: student.name,
        score: Number(scoreText), comment: commentText || null });
    }
    for (const message of messages) errors.push({ line, message });
  }
  const hash = createHash('sha256').update(JSON.stringify(rows.map(row =>
    ({ studentId: row.studentId, score: row.score, comment: row.comment })))).digest('hex');
  return { hash, rows, errors };
}

export async function previewHomeworkScores(school: string, assignmentId: string, identity: Identity,
  raw: unknown): Promise<HomeworkScorePreview> {
  uuid.parse(assignmentId);
  return transaction(school, identity, async (client, capability) => {
    if (capability !== 'teacher') throw invisible();
    const classId = await publishedAssignment(client, school, assignmentId);
    const input = homeworkScorePreviewSchema.parse(raw);
    const analysis = analyzeText(input.text, await rosterRows(client, school, classId));
    return { hash: analysis.hash, rows: analysis.rows, errors: analysis.errors,
      ready: !analysis.errors.length && analysis.rows.length > 0 };
  });
}

export async function importHomeworkScores(school: string, assignmentId: string, identity: Identity,
  raw: unknown, key: string | undefined, requestId: string): Promise<{ imported: number }> {
  uuid.parse(assignmentId);
  return transaction(school, identity, async (client, capability) => {
    if (capability !== 'teacher') throw invisible();
    const classId = await publishedAssignment(client, school, assignmentId);
    const input = homeworkScoreImportSchema.parse(raw);
    const analysis = analyzeText(input.text, await rosterRows(client, school, classId));
    if (analysis.errors.length) throw invalid();
    if (analysis.hash !== input.hash) throw conflict();
    requireIdempotencyKey(key);
    const result = await idempotent<{ id: string; imported: number }>(client, school, identity,
      `POST /homework-assignments/${assignmentId}/scores/import`, key, input, async () => {
        const data = { rows: analysis.rows.map(row =>
          ({ studentId: row.studentId, score: row.score, comment: row.comment })) };
        const imported = await client.query<{ imported: number }>(
          'SELECT core.homework_score_import($1,$2,$3::jsonb,$4) AS imported',
          [school, assignmentId, JSON.stringify(data), requestId]);
        return { id: assignmentId, imported: Number(imported.rows[0]?.imported ?? 0) };
      });
    return { imported: result.imported };
  });
}

export async function listHomeworkScores(school: string, assignmentId: string, identity: Identity, raw: unknown): Promise<HomeworkScoreList> {
  uuid.parse(assignmentId);
  const query = scoreListQuery.parse(raw);
  return transaction(school, identity, async client => {
    await assignmentVisible(client, school, assignmentId);
    const result = await client.query<ScoreRow>('SELECT * FROM core.homework_score_context($1,$2)',
      [school, assignmentId]);
    const items: HomeworkScoreRow[] = result.rows
      .filter(row => !query.studentId || row.student_id === query.studentId)
      .map(row => ({
        studentId: row.student_id, studentName: row.student_name, score: Number(row.score),
        comment: row.comment, version: row.version, updatedAt: row.updated_at.toISOString(),
      }));
    return { assignmentId, items };
  });
}