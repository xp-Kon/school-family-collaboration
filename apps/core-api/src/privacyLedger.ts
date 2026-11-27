import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { consentRecordCreateSchema, processingActivityCreateSchema, retentionPolicyCreateSchema,
  type ConsentRecordList, type ConsentRecordView, type ProcessingActivityList, type ProcessingActivityStatus,
  type ProcessingActivityView, type RetentionPolicyList, type RetentionPolicyView,
  type RetentionPolicyVersionView } from '../../../packages/contracts/src/index.js';
import { iso, pagination } from './d3-common.js';
import { expectedSchema, idempotent, requireIdempotencyKey } from './notifications.js';
import { invisible, schoolTransaction, uuid, version, type Identity } from './security.js';
import { mapSqlState } from './db-errors.js';

interface ActivityRow {
  id: string; code: string; purpose: string; lawful_basis: string; data_categories: string[];
  notice_version: string; scope: string; owner_id: string; owner_name: string;
  status: ProcessingActivityStatus; created_at: Date; version: number;
}
interface ConsentRow {
  id: string; guardian_id: string; processing_code: string; purpose: string; notice_version: string;
  granted_at: Date; withdrawn_at: Date | null; version: number;
}
interface RetentionRow {
  id: string; data_category: string; retention_days: number; basis: string; notes: string | null;
  version: number; created_at: Date;
}

async function transaction<T>(school: string, identity: Identity,
  work: (client: PoolClient, role: 'teacher' | 'guardian') => Promise<T>): Promise<T> {
  return schoolTransaction(school, identity, work).catch(error => mapSqlState(error, ['55000']));
}

async function activityRow(client: PoolClient, school: string, id: string): Promise<ActivityRow | undefined> {
  const result = await client.query<ActivityRow>('SELECT * FROM core.processing_activity_context($1,$2)', [school, id]);
  return result.rows[0];
}
async function activityIds(client: PoolClient, school: string, cursor: string | null, limit: number): Promise<string[]> {
  const result = await client.query<{ id: string }>(`SELECT id FROM core.processing_activities WHERE school_id=$1
    AND ($2::uuid IS NULL OR id>$2::uuid) ORDER BY id LIMIT $3`, [school, cursor, limit]);
  return result.rows.map(row => row.id);
}
function activityView(school: string, row: ActivityRow, role: 'teacher' | 'guardian'): ProcessingActivityView {
  return {
    id: row.id, schoolId: school, code: row.code, purpose: row.purpose, lawfulBasis: row.lawful_basis,
    dataCategories: row.data_categories, noticeVersion: row.notice_version, scope: row.scope,
    ownerId: row.owner_id, ownerName: row.owner_name, status: row.status,
    createdAt: row.created_at.toISOString(), version: row.version,
    canRetire: role === 'teacher' && row.status === 'active',
  };
}
async function activityCommand(client: PoolClient, school: string, op: 'create' | 'retire', target: string,
  expected: number, data: Record<string, unknown>, requestId: string): Promise<{ id: string }> {
  const result = await client.query<{ id: string }>('SELECT core.ledger_activity_command($1,$2,$3,$4,$5::jsonb,$6,$7) AS id',
    [school, op, target, expected, JSON.stringify(data), requestId, 'ledger.activity_recorded']);
  return { id: result.rows[0]!.id };
}

export async function listActivities(school: string, identity: Identity, raw: unknown): Promise<ProcessingActivityList> {
  const paging = pagination.parse(raw);
  return transaction(school, identity, async (client, role) => {
    if (role !== 'teacher') throw invisible();
    const ids = await activityIds(client, school, paging.cursor ?? null, paging.limit + 1);
    const page = ids.slice(0, paging.limit);
    const items: ProcessingActivityView[] = [];
    for (const id of page) {
      const row = await activityRow(client, school, id);
      if (row) items.push(activityView(school, row, role));
    }
    return { items, nextCursor: ids.length > paging.limit ? page[page.length - 1]! : null };
  });
}

export async function createActivity(school: string, identity: Identity, raw: unknown,
  key: string | undefined, requestId: string): Promise<ProcessingActivityView> {
  const input = processingActivityCreateSchema.parse(raw);
  return transaction(school, identity, async (client, role) => {
    if (role !== 'teacher') throw invisible();
    requireIdempotencyKey(key);
    const id = randomUUID();
    const result = await idempotent(client, school, identity, 'POST /processing-activities', key, input,
      () => activityCommand(client, school, 'create', id, 0, {
        code: input.code, purpose: input.purpose, lawful_basis: input.lawfulBasis,
        data_categories: input.dataCategories, notice_version: input.noticeVersion, scope: input.scope,
        ...(input.ownerId === undefined ? {} : { owner_id: input.ownerId }),
      }, requestId));
    const row = await activityRow(client, school, result.id);
    if (!row) throw invisible();
    return activityView(school, row, role);
  });
}

export async function retireActivity(school: string, id: string, identity: Identity, raw: unknown,
  key: string | undefined, requestId: string): Promise<ProcessingActivityView> {
  uuid.parse(id);
  return transaction(school, identity, async (client, role) => {
    if (role !== 'teacher') throw invisible();
    const input = expectedSchema.parse(raw);
    requireIdempotencyKey(key);
    const result = await idempotent(client, school, identity, `POST /processing-activities/${id}/retire`, key, input,
      () => activityCommand(client, school, 'retire', id, version.parse(input.expectedVersion), input, requestId));
    const row = await activityRow(client, school, result.id);
    if (!row) throw invisible();
    return activityView(school, row, role);
  });
}

// 业务回执不算同意
async function consentRow(client: PoolClient, school: string, id: string): Promise<ConsentRow> {
  const result = await client.query<ConsentRow>(`SELECT id,guardian_id,processing_code,purpose,notice_version,
    granted_at,withdrawn_at,version FROM core.consent_records WHERE school_id=$1 AND id=$2`, [school, id]);
  if (!result.rows[0]) throw invisible();
  return result.rows[0];
}
function consentView(school: string, row: ConsentRow): ConsentRecordView {
  return {
    id: row.id, schoolId: school, guardianId: row.guardian_id, processingCode: row.processing_code,
    purpose: row.purpose, noticeVersion: row.notice_version, grantedAt: row.granted_at.toISOString(),
    withdrawnAt: iso(row.withdrawn_at), version: row.version,
  };
}

export async function listConsents(school: string, identity: Identity, raw: unknown): Promise<ConsentRecordList> {
  const paging = pagination.parse(raw);
  return transaction(school, identity, async (client, role) => {
    if (role !== 'guardian') throw invisible();
    const ids = await client.query<{ id: string }>(`SELECT id FROM core.consent_records WHERE school_id=$1
      AND ($2::uuid IS NULL OR id>$2::uuid) ORDER BY id LIMIT $3`, [school, paging.cursor ?? null, paging.limit + 1]);
    const page = ids.rows.slice(0, paging.limit);
    const items: ConsentRecordView[] = [];
    for (const { id } of page) items.push(consentView(school, await consentRow(client, school, id)));
    return { items, nextCursor: ids.rows.length > paging.limit ? page[page.length - 1]!.id : null };
  });
}

export async function createConsent(school: string, identity: Identity, raw: unknown,
  key: string | undefined, requestId: string): Promise<ConsentRecordView> {
  const input = consentRecordCreateSchema.parse(raw);
  return transaction(school, identity, async (client, role) => {
    if (role !== 'guardian') throw invisible();
    requireIdempotencyKey(key);
    const result = await idempotent(client, school, identity, 'POST /consent-records', key, input, async () => {
      const id = randomUUID();
      await client.query(`INSERT INTO core.consent_records(school_id,id,guardian_id,processing_code,purpose,notice_version,granted_at)
        VALUES ($1,$2,$3,$4,$5,$6,coalesce($7::timestamptz,clock_timestamp()))`,
        [school, id, identity.userId, input.processingCode, input.purpose, input.noticeVersion,
          input.grantedAt ? new Date(input.grantedAt) : null]);
      await client.query(`INSERT INTO core.audit_events(school_id,id,actor_id,action,aggregate_id,aggregate_version,request_id)
        VALUES ($1,$2,$3,'ledger.consent_granted',$4,1,$5)`,
        [school, randomUUID(), identity.userId, id, requestId]);
      await client.query(`INSERT INTO core.outbox(school_id,id,actor_id,event_type,aggregate_id,aggregate_version,payload)
        VALUES ($1,$2,$3,'ledger.consent_granted',$4,1,'{}'::jsonb)`,
        [school, randomUUID(), identity.userId, id]);
      return { id };
    });
    return consentView(school, await consentRow(client, school, result.id));
  });
}

export async function withdrawConsent(school: string, id: string, identity: Identity, raw: unknown,
  key: string | undefined, requestId: string): Promise<ConsentRecordView> {
  uuid.parse(id);
  return transaction(school, identity, async (client, role) => {
    if (role !== 'guardian') throw invisible();
    const input = expectedSchema.parse(raw);
    requireIdempotencyKey(key);
    const result = await idempotent(client, school, identity, `POST /consent-records/${id}/withdraw`, key, input,
      async () => {
        const withdrawn = await client.query<{ id: string }>('SELECT core.consent_withdraw_command($1,$2,$3,$4,$5) AS id',
          [school, id, version.parse(input.expectedVersion), requestId, 'ledger.consent_withdrawn']);
        return { id: withdrawn.rows[0]!.id };
      });
    return consentView(school, await consentRow(client, school, result.id));
  });
}

async function retentionRows(client: PoolClient, school: string, category?: string): Promise<RetentionRow[]> {
  const result = await client.query<RetentionRow>(`SELECT id,data_category,retention_days,basis,notes,version,created_at
    FROM core.retention_policies WHERE school_id=$1 AND ($2::text IS NULL OR data_category=$2)
    ORDER BY data_category,version`, [school, category ?? null]);
  return result.rows;
}
function retentionView(school: string, rows: RetentionRow[]): RetentionPolicyView {
  const current = rows[rows.length - 1]!;
  const history: RetentionPolicyVersionView[] = rows.slice(0, -1).map(row => ({
    id: row.id, retentionDays: row.retention_days, basis: row.basis, notes: row.notes,
    version: row.version, createdAt: row.created_at.toISOString(),
  }));
  return {
    id: current.id, schoolId: school, dataCategory: current.data_category, retentionDays: current.retention_days,
    basis: current.basis, notes: current.notes, version: current.version,
    createdAt: current.created_at.toISOString(), history,
  };
}

export async function listRetentionPolicies(school: string, identity: Identity): Promise<RetentionPolicyList> {
  return transaction(school, identity, async client => {
    const rows = await retentionRows(client, school);
    const grouped = new Map<string, RetentionRow[]>();
    for (const row of rows) grouped.set(row.data_category, [...(grouped.get(row.data_category) ?? []), row]);
    return { items: [...grouped.values()].map(group => retentionView(school, group)) };
  });
}

export async function defineRetentionPolicy(school: string, identity: Identity, raw: unknown,
  key: string | undefined, requestId: string): Promise<RetentionPolicyView> {
  const input = retentionPolicyCreateSchema.parse(raw);
  return transaction(school, identity, async (client, role) => {
    if (role !== 'teacher') throw invisible();
    requireIdempotencyKey(key);
    const result = await idempotent(client, school, identity, 'POST /retention-policies', key, input, async () => {
      const id = randomUUID();
      const inserted = await client.query<{ id: string }>('SELECT core.retention_policy_command($1,$2,$3::jsonb,$4,$5) AS id',
        [school, id, JSON.stringify({ data_category: input.dataCategory, retention_days: input.retentionDays,
          basis: input.basis, ...(input.notes === undefined ? {} : { notes: input.notes }) }), requestId, 'ledger.retention_defined']);
      return { id: inserted.rows[0]!.id };
    });
    const rows = await retentionRows(client, school, input.dataCategory);
    if (!rows.some(row => row.id === result.id)) throw invisible();
    return retentionView(school, rows);
  });
}