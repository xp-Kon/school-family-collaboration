import { createHash, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { importAnalyzeSchema, importCommitSchema, importEmptyReason, importSkipReason,
  type ImportAnalysis, type ImportJobList, type ImportJobStatus, type ImportJobView, type ImportRowIssue } from '../../../packages/contracts/src/index.js';
import { classAccess, pagination } from './d3-common.js';
import { idempotent, record, requireIdempotencyKey } from './notifications.js';
import { ApiFailure, invisible, invalid, schoolTransaction, type Identity } from './security.js';
import { mapSqlState } from './db-errors.js';

interface JobRow {
  id: string; class_id: string; row_count: number; created_count: number; skipped_count: number;
  preview_hash: string; status: ImportJobStatus; created_by: string; created_at: Date; version: number;
}
interface Analysis extends ImportAnalysis { kept: string[] }

async function withTenant<T>(school: string, identity: Identity,
  work: (client: PoolClient, role: 'teacher' | 'guardian') => Promise<T>): Promise<T> {
  try {
    return await schoolTransaction(school, identity, work);
  } catch (error) {
    return mapSqlState(error);
  }
}
// 预检去空行去重；哈希覆盖提交时会重算的内容
function analyzeRows(classId: string, rows: { name: string }[]): Analysis {
  const seen = new Set<string>();
  const kept: string[] = [];
  const skipped: ImportRowIssue[] = [];
  const errors: ImportRowIssue[] = [];
  rows.forEach((row, index) => {
    const name = row.name.trim();
    if (!name) { errors.push({ index, reason: importEmptyReason }); return; }
    if (seen.has(name)) { skipped.push({ index, reason: importSkipReason }); return; }
    seen.add(name);
    kept.push(name);
  });
  const previewHash = createHash('sha256')
    .update(JSON.stringify({ classId, names: rows.map(row => row.name.trim()) })).digest('hex');
  return { previewHash, willCreate: kept.length, skipped, errors, kept };
}
function buildView(school: string, row: JobRow): ImportJobView {
  return { id: row.id, schoolId: school, classId: row.class_id, rowCount: row.row_count,
    createdCount: row.created_count, skippedCount: row.skipped_count, previewHash: row.preview_hash,
    status: row.status, createdBy: row.created_by, createdAt: row.created_at.toISOString(), version: row.version };
}
async function jobRow(client: PoolClient, school: string, id: string): Promise<JobRow | undefined> {
  const result = await client.query<JobRow>(`SELECT id,class_id,row_count,created_count,skipped_count,preview_hash,
    status,created_by,created_at,version FROM core.import_jobs WHERE school_id=$1 AND id=$2`, [school, id]);
  return result.rows[0];
}

export async function analyzeImport(school: string, identity: Identity, raw: unknown): Promise<ImportAnalysis> {
  return withTenant(school, identity, async (client, role) => {
    if (role !== 'teacher') throw invisible();
    const input = importAnalyzeSchema.parse(raw);
    await classAccess(client, school, input.classId, true);
    const analysis = analyzeRows(input.classId, input.rows);
    return { previewHash: analysis.previewHash, willCreate: analysis.willCreate,
      skipped: analysis.skipped, errors: analysis.errors };
  });
}

export async function commitImport(school: string, identity: Identity, raw: unknown, key: string | undefined,
  requestId: string): Promise<ImportJobView> {
  return withTenant(school, identity, async (client, role) => {
    if (role !== 'teacher') throw invisible();
    const input = importCommitSchema.parse(raw);
    requireIdempotencyKey(key);
    await classAccess(client, school, input.classId, true);
    const analysis = analyzeRows(input.classId, input.rows);
    if (analysis.errors.length) throw invalid();
    if (analysis.previewHash !== input.previewHash) throw new ApiFailure('CONFLICT', '内容已变化，请重新分析', 409);
    const result = await idempotent(client, school, identity, 'POST /import-jobs', key, input, async () => {
      const id = randomUUID();
      // id 提前生成，不用 RETURNING
      for (const name of analysis.kept) {
        await client.query('INSERT INTO core.students(school_id,id,class_id,name,active) VALUES ($1,$2,$3,$4,true)',
          [school, randomUUID(), input.classId, name]);
      }
      await client.query(`INSERT INTO core.import_jobs(school_id,id,class_id,row_count,created_count,skipped_count,
        preview_hash,status,created_by,version) VALUES ($1,$2,$3,$4,$5,$6,$7,'applied',$8,1)`,
        [school, id, input.classId, input.rows.length, analysis.kept.length, analysis.skipped.length,
          analysis.previewHash, identity.userId]);
      await record(client, school, identity, 'import.applied', id, 1, requestId,
        { createdCount: analysis.kept.length, skippedCount: analysis.skipped.length });
      return { id };
    });
    const row = await jobRow(client, school, result.id);
    if (!row) throw invisible();
    return buildView(school, row);
  });
}

export async function listImportJobs(school: string, identity: Identity, raw: unknown): Promise<ImportJobList> {
  const paging = pagination.parse(raw);
  return withTenant(school, identity, async (client, role) => {
    if (role !== 'teacher') throw invisible();
    const result = await client.query<JobRow>(`SELECT id,class_id,row_count,created_count,skipped_count,preview_hash,
      status,created_by,created_at,version FROM core.import_jobs WHERE school_id=$1
      AND ($2::uuid IS NULL OR id>$2::uuid) ORDER BY id LIMIT $3`, [school, paging.cursor ?? null, paging.limit + 1]);
    const page = result.rows.slice(0, paging.limit);
    return { items: page.map(row => buildView(school, row)),
      nextCursor: result.rows.length > paging.limit ? page[page.length - 1]!.id : null };
  });
}