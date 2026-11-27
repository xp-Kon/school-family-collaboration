import type { PoolClient } from 'pg';
import { z } from 'zod';
import { healthLifeEvents, healthRecordCloseSchema, healthRecordCreateSchema, healthRecordUpdateSchema,
  type HealthRecordKind, type HealthRecordList, type HealthRecordStatus, type HealthRecordView } from '../../../packages/contracts/src/index.js';
import { iso } from './d3-common.js';
import { idempotent, requireIdempotencyKey } from './notifications.js';
import { invisible, schoolTransaction, uuid, type Identity } from './security.js';
import { mapSqlState } from './db-errors.js';

type Operation = 'create' | 'update' | 'close';
const events: Record<Operation, typeof healthLifeEvents[number]> = {
  create: healthLifeEvents[0], update: healthLifeEvents[1], close: healthLifeEvents[2],
};
const listQuery = z.object({
  limit: z.string().regex(/^(?:[1-9]|[1-4][0-9]|50)$/).default('20').transform(Number),
  cursor: uuid.optional(),
  studentId: uuid.optional(),
}).strict();

interface RecordRow {
  id: string; school_id: string; student_id: string; kind: HealthRecordKind; summary: string; detail: string | null;
  owner_id: string; status: HealthRecordStatus; version: number; created_at: Date;
}
interface ContextRow { student_id: string; student_name: string; class_id: string; class_name: string; owner_name: string }

const transaction = <T>(school: string, identity: Identity,
  work: (client: PoolClient, capability: 'teacher' | 'guardian' | 'health_worker') => Promise<T>): Promise<T> =>
  schoolTransaction(school, identity, work).catch(mapSqlState);
async function command(client: PoolClient, school: string, op: Operation, target: string | null, expected: number | null,
  input: unknown, requestId: string): Promise<{ id: string }> {
  const result = await client.query<{ id: string }>('SELECT core.health_life_command($1,$2,$3,$4,$5::jsonb,$6,$7) AS id',
    [school, op, target, expected, JSON.stringify(input), requestId, events[op]]);
  return { id: result.rows[0]!.id };
}
async function recordView(client: PoolClient, school: string, id: string, identity: Identity): Promise<HealthRecordView> {
  const row = await client.query<RecordRow>('SELECT * FROM core.health_life_records WHERE school_id=$1 AND id=$2', [school, id]);
  const record = row.rows[0];
  if (!record) throw invisible();
  const context = await client.query<ContextRow>('SELECT * FROM core.health_life_context($1,$2)', [school, id]);
  const ctx = context.rows[0];
  // 最后一次读取仍走行策略，拼视图期间权限可能已经过期
  const check = await client.query('SELECT id FROM core.health_life_records WHERE school_id=$1 AND id=$2', [school, id]);
  if (!ctx || !check.rowCount) throw invisible();
  return {
    id: record.id, schoolId: record.school_id, studentId: record.student_id, studentName: ctx.student_name,
    classId: ctx.class_id, className: ctx.class_name, kind: record.kind, summary: record.summary, detail: record.detail,
    ownerId: record.owner_id, ownerName: ctx.owner_name, status: record.status, version: record.version,
    createdAt: iso(record.created_at)!, canEdit: record.status === 'active' && record.owner_id === identity.userId,
  };
}

export async function listHealthRecords(school: string, identity: Identity, raw: unknown): Promise<HealthRecordList> {
  const query = listQuery.parse(raw);
  return transaction(school, identity, async client => {
    if (query.cursor) await recordView(client, school, query.cursor, identity);
    // 作者、班主任和监护人的范围由 SELECT 策略在分页前过滤
    const rows = await client.query<{ id: string }>(`SELECT id FROM core.health_life_records WHERE school_id=$1
      AND ($2::uuid IS NULL OR student_id=$2) AND ($3::uuid IS NULL OR id>$3) ORDER BY id LIMIT $4`,
      [school, query.studentId ?? null, query.cursor ?? null, query.limit + 1]);
    const page = rows.rows.slice(0, query.limit);
    const items: HealthRecordView[] = [];
    for (const item of page) items.push(await recordView(client, school, item.id, identity));
    return { items, nextCursor: rows.rows.length > query.limit ? page[page.length - 1]!.id : null };
  });
}
export async function getHealthRecord(school: string, id: string, identity: Identity): Promise<HealthRecordView> {
  uuid.parse(id);
  return transaction(school, identity, client => recordView(client, school, id, identity));
}
export async function createHealthRecord(school: string, identity: Identity, raw: unknown, key: string | undefined,
  requestId: string): Promise<HealthRecordView> {
  return transaction(school, identity, async (client, capability) => {
    if (capability !== 'teacher' && capability !== 'health_worker') throw invisible();
    // 先判学校和角色再校验请求体，越权的人拿不到任何区别
    const input = healthRecordCreateSchema.parse(raw);
    requireIdempotencyKey(key);
    const result = await idempotent(client, school, identity, 'POST /health-records', key, input,
      () => command(client, school, 'create', null, null, input, requestId));
    return recordView(client, school, result.id, identity);
  });
}
export async function updateHealthRecord(school: string, id: string, identity: Identity, raw: unknown,
  key: string | undefined, requestId: string): Promise<HealthRecordView> {
  uuid.parse(id);
  return transaction(school, identity, async (client, capability) => {
    if (capability !== 'teacher' && capability !== 'health_worker') throw invisible();
    const input = healthRecordUpdateSchema.parse(raw);
    requireIdempotencyKey(key);
    // 重放前先重新鉴权
    await recordView(client, school, id, identity);
    const result = await idempotent(client, school, identity, `POST /health-records/${id}/update`, key, input,
      () => command(client, school, 'update', id, input.expectedVersion, input, requestId));
    return recordView(client, school, result.id, identity);
  });
}
export async function closeHealthRecord(school: string, id: string, identity: Identity, raw: unknown,
  key: string | undefined, requestId: string): Promise<HealthRecordView> {
  uuid.parse(id);
  return transaction(school, identity, async (client, capability) => {
    if (capability !== 'teacher' && capability !== 'health_worker') throw invisible();
    const input = healthRecordCloseSchema.parse(raw);
    requireIdempotencyKey(key);
    await recordView(client, school, id, identity);
    const result = await idempotent(client, school, identity, `POST /health-records/${id}/close`, key, input,
      () => command(client, school, 'close', id, input.expectedVersion, input, requestId));
    return recordView(client, school, result.id, identity);
  });
}