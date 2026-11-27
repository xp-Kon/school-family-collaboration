import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import {
  homeworkAssignmentInputSchema, homeworkBurdenQuerySchema, homeworkFeedbackInputSchema, homeworkFeedbackQuerySchema,
  homeworkPolicy, homeworkRangeQuerySchema,
  type HomeworkAssignmentList, type HomeworkAssignmentView, type HomeworkBurdenDay, type HomeworkBurdenView,
  type HomeworkFeedbackList, type HomeworkFeedbackView,
} from '../../../packages/contracts/src/index.js';
import { expectedSchema, idempotent, requireIdempotencyKey } from './notifications.js';
import { invisible, schoolTransaction, uuid, type Identity } from './security.js';
import { mapSqlState } from './db-errors.js';

type Operation = 'create_assignment' | 'withdraw_assignment' | 'record_feedback';
const events: Record<Operation, string> = {
  create_assignment: 'homework.assignment_created',
  withdraw_assignment: 'homework.assignment_withdrawn',
  record_feedback: 'homework.feedback_recorded',
};

interface AssignmentRow {
  id: string; class_id: string; class_name: string; subject: string; title: string; body: string | null;
  due_from: string; due_to: string; minutes_min: number; minutes_max: number;
  owner_id: string; owner_name: string; status: 'published' | 'withdrawn'; version: number; created_at: Date;
}
interface FeedbackRow {
  id: string; assignment_id: string; student_id: string; student_name: string;
  author_id: string; author_name: string; text: string; version: number; created_at: Date;
}

const transaction = <T>(school: string, identity: Identity,
  work: (client: PoolClient, role: 'teacher' | 'guardian') => Promise<T>): Promise<T> =>
  schoolTransaction(school, identity, work).catch(mapSqlState);
async function command(client: PoolClient, school: string, op: Operation, target: string, expected: number,
  data: unknown, requestId: string): Promise<string> {
  const result = await client.query<{ id: string }>('SELECT core.homework_command($1,$2,$3,$4,$5::jsonb,$6,$7) AS id',
    [school, op, target, expected, JSON.stringify(data), requestId, events[op]]);
  return result.rows[0]!.id;
}
async function classAccess(client: PoolClient, school: string, classId: string, identity: Identity,
  role: 'teacher' | 'guardian'): Promise<void> {
  if (role === 'teacher') {
    const check = await client.query('SELECT 1 WHERE core.teaches($1,$2)', [school, classId]);
    if (!check.rowCount) throw invisible();
    return;
  }
  const check = await client.query(`SELECT 1 FROM core.students st WHERE st.school_id=$1 AND st.class_id=$2
    AND st.active AND core.linked($1,st.id,$3)`, [school, classId, identity.userId]);
  if (!check.rowCount) throw invisible();
}
async function assignmentRow(client: PoolClient, school: string, id: string): Promise<AssignmentRow> {
  const result = await client.query<AssignmentRow>('SELECT * FROM core.homework_assignment_context($1,$2)', [school, id]);
  if (!result.rows[0]) throw invisible();
  return result.rows[0];
}
function assignmentView(school: string, row: AssignmentRow, identity: Identity): HomeworkAssignmentView {
  return {
    id: row.id, schoolId: school, classId: row.class_id, className: row.class_name, subject: row.subject,
    title: row.title, body: row.body, dueFrom: row.due_from, dueTo: row.due_to,
    minutesMin: row.minutes_min, minutesMax: row.minutes_max, ownerId: row.owner_id, ownerName: row.owner_name,
    status: row.status, version: row.version, createdAt: row.created_at.toISOString(),
    canWithdraw: row.status === 'published' && row.owner_id === identity.userId,
  };
}
function feedbackView(row: FeedbackRow): HomeworkFeedbackView {
  return { id: row.id, assignmentId: row.assignment_id, studentId: row.student_id, studentName: row.student_name,
    authorId: row.author_id, authorName: row.author_name, text: row.text, version: row.version,
    createdAt: row.created_at.toISOString() };
}

export async function listHomeworkAssignments(school: string, identity: Identity, raw: unknown): Promise<HomeworkAssignmentList> {
  const query = homeworkRangeQuerySchema.parse(raw);
  return transaction(school, identity, async (client, role) => {
    await classAccess(client, school, query.classId, identity, role);
    const ids = await client.query<{ id: string }>(`SELECT id FROM core.homework_assignments
      WHERE school_id=$1 AND class_id=$2 AND ($3::date IS NULL OR due_to>=$3::date)
        AND ($4::date IS NULL OR due_from<=$4::date) ORDER BY due_from,id`,
      [school, query.classId, query.from ?? null, query.to ?? null]);
    const items: HomeworkAssignmentView[] = [];
    for (const entry of ids.rows) items.push(assignmentView(school, await assignmentRow(client, school, entry.id), identity));
    return { items };
  });
}
export async function createHomeworkAssignment(school: string, identity: Identity, raw: unknown,
  key: string | undefined, requestId: string): Promise<HomeworkAssignmentView> {
  const input = homeworkAssignmentInputSchema.parse(raw);
  return transaction(school, identity, async (client, role) => {
    if (role !== 'teacher') throw invisible();
    await classAccess(client, school, input.classId, identity, role);
    requireIdempotencyKey(key);
    const result = await idempotent(client, school, identity, 'POST /homework-assignments', key, input, async () => {
      const id = randomUUID();
      await command(client, school, 'create_assignment', id, 0, input, requestId);
      return { id };
    });
    return assignmentView(school, await assignmentRow(client, school, result.id!), identity);
  });
}
export async function withdrawHomeworkAssignment(school: string, id: string, identity: Identity, raw: unknown,
  key: string | undefined, requestId: string): Promise<HomeworkAssignmentView> {
  uuid.parse(id);
  return transaction(school, identity, async (client, role) => {
    if (role !== 'teacher') throw invisible();
    const input = expectedSchema.parse(raw);
    requireIdempotencyKey(key);
    await idempotent(client, school, identity, `POST /homework-assignments/${id}/withdraw`, key, input, async () => {
      await command(client, school, 'withdraw_assignment', id, input.expectedVersion, input, requestId);
      return { id };
    });
    return assignmentView(school, await assignmentRow(client, school, id), identity);
  });
}
export async function recordHomeworkFeedback(school: string, id: string, identity: Identity, raw: unknown,
  key: string | undefined, requestId: string): Promise<HomeworkFeedbackView> {
  uuid.parse(id);
  return transaction(school, identity, async (client, role) => {
    if (role !== 'teacher') throw invisible();
    const input = homeworkFeedbackInputSchema.parse(raw);
    requireIdempotencyKey(key);
    await idempotent(client, school, identity, `POST /homework-assignments/${id}/feedback`, key, input, async () => {
      await command(client, school, 'record_feedback', id, 0, input, requestId);
      return { id };
    });
    const rows = await client.query<FeedbackRow>('SELECT * FROM core.homework_feedback_context($1,$2)', [school, id]);
    const row = rows.rows.find(item => item.student_id === input.studentId);
    if (!row) throw invisible();
    return feedbackView(row);
  });
}
export async function listHomeworkFeedback(school: string, id: string, identity: Identity, raw: unknown): Promise<HomeworkFeedbackList> {
  uuid.parse(id);
  const query = homeworkFeedbackQuerySchema.parse(raw);
  return transaction(school, identity, async (client, role) => {
    const assignment = await assignmentRow(client, school, id);
    if (query.studentId) {
      if (role === 'guardian') {
        const own = await client.query('SELECT 1 WHERE core.linked($1,$2,$3)', [school, query.studentId, identity.userId]);
        if (!own.rowCount) throw invisible();
      } else {
        const inClass = await client.query('SELECT 1 FROM core.students WHERE school_id=$1 AND id=$2 AND class_id=$3 AND active',
          [school, query.studentId, assignment.class_id]);
        if (!inClass.rowCount) throw invisible();
      }
    }
    const rows = await client.query<FeedbackRow>('SELECT * FROM core.homework_feedback_context($1,$2)', [school, id]);
    return { items: rows.rows.filter(row => !query.studentId || row.student_id === query.studentId).map(feedbackView) };
  });
}

function dates(from: string, to: string): string[] {
  const result: string[] = [];
  const end = Date.parse(`${to}T00:00:00Z`);
  for (let cursor = Date.parse(`${from}T00:00:00Z`); cursor <= end; cursor += 86_400_000) {
    result.push(new Date(cursor).toISOString().slice(0, 10));
  }
  return result;
}
// 整数均分，多出的分钟给前几天
function spread(total: number, dayCount: number): number[] {
  const base = Math.floor(total / dayCount);
  const remainder = total % dayCount;
  return Array.from({ length: dayCount }, (_, index) => base + (index < remainder ? 1 : 0));
}
export async function homeworkBurden(school: string, identity: Identity, raw: unknown): Promise<HomeworkBurdenView> {
  const query = homeworkBurdenQuerySchema.parse(raw);
  return transaction(school, identity, async (client, role) => {
    await classAccess(client, school, query.classId, identity, role);
    const ids = await client.query<{ id: string }>(`SELECT id FROM core.homework_assignments
      WHERE school_id=$1 AND class_id=$2 AND status='published' AND due_to>=$3::date AND due_from<=$4::date
      ORDER BY due_from,id`, [school, query.classId, query.dateFrom, query.dateTo]);
    const range = dates(query.dateFrom, query.dateTo);
    const allowed = new Set(range);
    const days = new Map<string, HomeworkBurdenDay>(range.map(date => [date,
      { date, minutesMin: 0, minutesMax: 0, overThreshold: false, sources: [] }]));
    for (const entry of ids.rows) {
      const row = await assignmentRow(client, school, entry.id);
      if (row.status !== 'published') continue;
      const window = dates(row.due_from, row.due_to);
      const minShares = spread(row.minutes_min, window.length);
      const maxShares = spread(row.minutes_max, window.length);
      for (const [index, date] of window.entries()) {
        const day = allowed.has(date) ? days.get(date) : undefined;
        if (!day) continue;
        day.minutesMin += minShares[index]!;
        day.minutesMax += maxShares[index]!;
        day.sources.push({ assignmentId: row.id, subject: row.subject });
      }
    }
    const result = range.map(date => days.get(date)!);
    for (const day of result) {
      day.sources.sort((left, right) => left.assignmentId.localeCompare(right.assignmentId));
      day.overThreshold = day.minutesMin > homeworkPolicy.dailyMinutesThreshold;
    }
    return { schoolId: school, classId: query.classId, dateFrom: query.dateFrom, dateTo: query.dateTo,
      timezone: homeworkPolicy.timezone, policyVersion: homeworkPolicy.version,
      thresholdMinutes: homeworkPolicy.dailyMinutesThreshold, days: result };
  });
}