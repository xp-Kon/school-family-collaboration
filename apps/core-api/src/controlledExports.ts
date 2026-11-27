import type { PoolClient } from 'pg';
import { exportJobCreateSchema, type ExportJobKind, type ExportJobList, type ExportJobState,
  type ExportJobView, type ExportScope } from '../../../packages/contracts/src/index.js';
import { classAccess, pagination } from './d3-common.js';
import { idempotent, requireIdempotencyKey } from './notifications.js';
import { invisible, schoolTransaction, uuid, type Identity } from './security.js';
import { mapSqlState } from './db-errors.js';

interface JobRow {
  id: string; requester_id: string; kind: ExportJobKind; scope: ExportScope;
  state: ExportJobState; created_at: Date; ready_at: Date | null; version: number;
}
interface CommandResult { id: string }
interface DownloadRow { payload: string; state: ExportJobState }

async function transaction<T>(school: string, identity: Identity,
  work: (client: PoolClient, role: 'teacher' | 'guardian') => Promise<T>): Promise<T> {
  return schoolTransaction(school, identity, work).catch(mapSqlState);
}
async function command(client: PoolClient, school: string, op: 'create' | 'deliver', target: string | null,
  data: unknown, payload: string | null, requestId: string): Promise<CommandResult> {
  const result = await client.query<CommandResult>('SELECT core.export_command($1,$2,$3,$4::jsonb,$5,$6) AS id',
    [school, op, target, JSON.stringify(data), payload, requestId]);
  return { id: result.rows[0]!.id };
}
function parseScope(raw: unknown): ExportScope {
  const scope = raw as ExportScope;
  return { classId: scope.classId, ...(scope.dateFrom ? { dateFrom: scope.dateFrom } : {}), ...(scope.dateTo ? { dateTo: scope.dateTo } : {}) };
}
function buildView(school: string, row: JobRow): ExportJobView {
  return { id: row.id, schoolId: school, requesterId: row.requester_id, kind: row.kind, scope: parseScope(row.scope),
    state: row.state, createdAt: row.created_at.toISOString(), readyAt: row.ready_at?.toISOString() ?? null, version: row.version };
}
async function jobRow(client: PoolClient, school: string, id: string): Promise<JobRow | undefined> {
  const result = await client.query<JobRow>(`SELECT id,requester_id,kind,scope,state,created_at,ready_at,version
    FROM core.export_jobs WHERE school_id=$1 AND id=$2`, [school, id]);
  return result.rows[0];
}
function csvField(value: string | number): string {
  const text = String(value);
  // 防 Excel 公式注入
  const literal = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return /[",\r\n]/.test(literal) ? `"${literal.replaceAll('"', '""')}"` : literal;
}
async function buildPayload(client: PoolClient, school: string, kind: ExportJobKind,
  scope: ExportScope): Promise<string> {
  if (kind === 'class_roster') {
    const klass = await client.query<{ name: string }>('SELECT name FROM core.classes WHERE school_id=$1 AND id=$2', [school, scope.classId]);
    if (!klass.rows[0]) throw invisible();
    const students = await client.query<{ id: string; name: string }>(`SELECT id,name FROM core.students
      WHERE school_id=$1 AND class_id=$2 AND active ORDER BY id`, [school, scope.classId]);
    const rows = students.rows.map(student => [student.id, klass.rows[0]!.name, student.name].map(csvField).join(','));
    return ['student_id,class_name,student_name', ...rows].join('\r\n');
  }
  const counts = await client.query<{ attendance_date: string; kind: string; count: number }>(`SELECT to_char(attendance_date,'YYYY-MM-DD') AS attendance_date,kind,count(*)::int AS count
    FROM core.attendance_records WHERE school_id=$1 AND class_id=$2
    AND attendance_date BETWEEN $3::date AND $4::date GROUP BY 1,2 ORDER BY 1,2`,
    [school, scope.classId, scope.dateFrom!, scope.dateTo!]);
  const rows = counts.rows.map(row => [row.attendance_date, row.kind, row.count].map(csvField).join(','));
  return ['attendance_date,kind,count', ...rows].join('\r\n');
}

export async function createExportJob(school: string, identity: Identity, raw: unknown, key: string | undefined,
  requestId: string): Promise<ExportJobView> {
  return transaction(school, identity, async (client, role) => {
    if (role !== 'teacher') throw invisible();
    const input = exportJobCreateSchema.parse(raw);
    requireIdempotencyKey(key);
    await classAccess(client, school, input.classId, true);
    const kind = input.kind;
    const scope: ExportScope = { classId: input.classId,
      ...(kind === 'attendance_summary' ? { dateFrom: input.dateFrom!, dateTo: input.dateTo! } : {}) };
    const payload = await buildPayload(client, school, kind, scope);
    const result = await idempotent(client, school, identity, 'POST /export-jobs', key, input,
      () => command(client, school, 'create', null, { kind, scope }, payload, requestId));
    const row = await jobRow(client, school, result.id);
    if (!row) throw invisible();
    return buildView(school, row);
  });
}

export async function getExportJob(school: string, id: string, identity: Identity): Promise<ExportJobView> {
  uuid.parse(id);
  return transaction(school, identity, async client => {
    const row = await jobRow(client, school, id);
    if (!row) throw invisible();
    return buildView(school, row);
  });
}

export async function listExportJobs(school: string, identity: Identity, raw: unknown): Promise<ExportJobList> {
  const paging = pagination.parse(raw);
  return transaction(school, identity, async client => {
    const result = await client.query<JobRow>(`SELECT id,requester_id,kind,scope,state,created_at,ready_at,version
      FROM core.export_jobs WHERE school_id=$1 AND ($2::uuid IS NULL OR id>$2::uuid) ORDER BY id LIMIT $3`,
      [school, paging.cursor ?? null, paging.limit + 1]);
    const page = result.rows.slice(0, paging.limit);
    return { items: page.map(row => buildView(school, row)),
      nextCursor: result.rows.length > paging.limit ? page[page.length - 1]!.id : null };
  });
}

export async function downloadExport(school: string, id: string, identity: Identity,
  requestId: string): Promise<{ filename: string; csv: string }> {
  uuid.parse(id);
  return transaction(school, identity, async (client, role) => {
    if (role !== 'teacher') throw invisible();
    const row = await jobRow(client, school, id);
    if (!row) throw invisible();
    // 下载前按当前任课状态重新授权
    const teaches = await client.query('SELECT 1 WHERE core.teaches($1,$2)', [school, row.scope.classId]);
    if (!teaches.rowCount) throw invisible();
    const payload = await client.query<DownloadRow>('SELECT payload,state FROM core.export_job_payload($1,$2)', [school, id]);
    if (!payload.rows[0]) throw invisible();
    if (row.state === 'ready') await command(client, school, 'deliver', id, {}, null, requestId);
    return { filename: `export-${row.kind}-${row.id}.csv`, csv: payload.rows[0].payload };
  });
}
