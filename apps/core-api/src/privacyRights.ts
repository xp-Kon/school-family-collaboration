import type { PoolClient } from 'pg';
import { z } from 'zod';
import { privacyRightsPolicy, type PrivacyItemKind, type PrivacyItemState,
  type PrivacyRequestList, type PrivacyRequestStatus, type PrivacyRequestView, type PrivacyRequestType } from '../../../packages/contracts/src/index.js';
import { boundedText, iso, pagination } from './d3-common.js';
import { expectedSchema, idempotent, requireIdempotencyKey } from './notifications.js';
import { invisible, schoolTransaction, uuid, version, type Identity } from './security.js';
import { mapSqlState } from './db-errors.js';

const itemKinds = ['online_data', 'derived_and_cache', 'ai_derived', 'backup_measures'] as const;
const reviewSchema = z.object({ expectedVersion: version, note: boundedText(privacyRightsPolicy.maxNoteLength).optional() }).strict();
const verificationSchema = z.object({ expectedVersion: version, note: boundedText(privacyRightsPolicy.maxNoteLength) }).strict();
const itemSchema = z.object({ expectedVersion: version, kind: z.enum(itemKinds), state: z.enum(['done', 'retained']),
  basis: boundedText(privacyRightsPolicy.maxBasisLength).optional() }).strict().superRefine((input, ctx) => {
  if (input.state === 'retained' && !input.basis) ctx.addIssue({ code: 'custom', message: '依法保留必须附依据' });
  if (input.state === 'done' && input.basis !== undefined) ctx.addIssue({ code: 'custom', message: '已完成项不得携带保留依据' });
});
const rejectSchema = z.object({ expectedVersion: version, reason: boundedText(privacyRightsPolicy.maxReasonLength),
  remedy: boundedText(privacyRightsPolicy.maxRemedyLength) }).strict();

interface RequestRow {
  id: string; actor_id: string; requester_name: string; student_id: string; student_name: string;
  type: PrivacyRequestType; status: PrivacyRequestStatus; details: string; handled_by_name: string | null;
  handled_at: Date | null; review_note: string | null; outcome_reason: string | null; remedy_channel: string | null;
  created_at: Date; version: number;
}
interface ItemRow { id: string; kind: PrivacyItemKind; state: PrivacyItemState; basis: string | null }

type Operation = 'start_review' | 'require_verification' | 'record_item' | 'fulfill' | 'reject';
const events: Record<Operation, string> = {
  start_review: 'privacy.review_started', require_verification: 'privacy.verification_required',
  record_item: 'privacy.item_recorded', fulfill: 'privacy.fulfilled', reject: 'privacy.rejected',
};

async function transaction<T>(school: string, identity: Identity,
  work: (client: PoolClient, role: 'teacher' | 'guardian') => Promise<T>): Promise<T> {
  return schoolTransaction(school, identity, work).catch(mapSqlState);
}
async function command(client: PoolClient, school: string, op: Operation, target: string, expected: number,
  data: unknown, requestId: string): Promise<{ id: string }> {
  const result = await client.query<{ id: string }>('SELECT core.privacy_command($1,$2,$3,$4,$5::jsonb,$6,$7) AS id',
    [school, op, target, expected, JSON.stringify(data), requestId, events[op]]);
  return { id: result.rows[0]!.id };
}
async function requestRow(client: PoolClient, school: string, id: string): Promise<RequestRow | undefined> {
  const result = await client.query<RequestRow>('SELECT * FROM core.privacy_request_context($1,$2)', [school, id]);
  return result.rows[0];
}
async function requestIds(client: PoolClient, school: string, cursor: string | null, limit: number): Promise<string[]> {
  const result = await client.query<{ id: string }>(`SELECT id FROM core.privacy_requests WHERE school_id=$1
    AND ($2::uuid IS NULL OR id>$2::uuid) ORDER BY id LIMIT $3`, [school, cursor, limit]);
  return result.rows.map(row => row.id);
}
async function itemRows(client: PoolClient, school: string, id: string): Promise<ItemRow[]> {
  const result = await client.query<ItemRow>('SELECT id,kind,state,basis FROM core.privacy_request_items WHERE school_id=$1 AND request_id=$2 ORDER BY kind', [school, id]);
  return result.rows;
}
function buildView(school: string, row: RequestRow, items: ItemRow[], identity: Identity, role: 'teacher' | 'guardian'): PrivacyRequestView {
  const handler = role === 'teacher';
  const open = row.status === 'received' || row.status === 'in_review' || row.status === 'needs_verification';
  return {
    id: row.id, schoolId: school, requesterId: row.actor_id, requesterName: row.requester_name,
    studentId: row.student_id, studentName: row.student_name, type: row.type, status: row.status,
    details: row.details, handledByName: row.handled_by_name, handledAt: iso(row.handled_at),
    reviewNote: handler ? row.review_note : null, outcomeReason: row.outcome_reason, remedyChannel: row.remedy_channel,
    createdAt: row.created_at.toISOString(), version: row.version,
    items: items.map(item => ({ id: item.id, kind: item.kind, state: item.state, basis: item.basis })),
    canProcess: handler && open,
  };
}

export async function listPrivacyRequests(school: string, identity: Identity, raw: unknown): Promise<PrivacyRequestList> {
  const paging = pagination.parse(raw);
  return transaction(school, identity, async (client, role) => {
    const ids = await requestIds(client, school, paging.cursor ?? null, paging.limit + 1);
    const page = ids.slice(0, paging.limit);
    const items: PrivacyRequestView[] = [];
    for (const id of page) {
      const row = await requestRow(client, school, id);
      if (row) items.push(buildView(school, row, await itemRows(client, school, row.id), identity, role));
    }
    return { items, nextCursor: ids.length > paging.limit ? page[page.length - 1]! : null };
  });
}
export async function getPrivacyRequest(school: string, id: string, identity: Identity): Promise<PrivacyRequestView> {
  uuid.parse(id);
  return transaction(school, identity, async (client, role) => {
    const row = await requestRow(client, school, id);
    if (!row) throw invisible();
    return buildView(school, row, await itemRows(client, school, row.id), identity, role);
  });
}
async function transition(school: string, id: string, identity: Identity, op: Operation, schema: z.ZodTypeAny,
  raw: unknown, key: string | undefined, requestId: string): Promise<PrivacyRequestView> {
  uuid.parse(id);
  return transaction(school, identity, async (client, role) => {
    if (role !== 'teacher') throw invisible();
    const input = schema.parse(raw) as Record<string, unknown>;
    requireIdempotencyKey(key);
    const result = await idempotent(client, school, identity, `POST /privacy-requests/${id}/${events[op]}`, key, input,
      () => command(client, school, op, id, version.parse(input.expectedVersion), input, requestId));
    const row = await requestRow(client, school, result.id);
    if (!row) throw invisible();
    return buildView(school, row, await itemRows(client, school, row.id), identity, role);
  });
}
export function startReview(school: string, id: string, identity: Identity, raw: unknown, key: string | undefined,
  requestId: string): Promise<PrivacyRequestView> {
  return transition(school, id, identity, 'start_review', reviewSchema, raw, key, requestId);
}
export function requireVerification(school: string, id: string, identity: Identity, raw: unknown, key: string | undefined,
  requestId: string): Promise<PrivacyRequestView> {
  return transition(school, id, identity, 'require_verification', verificationSchema, raw, key, requestId);
}
export function recordItem(school: string, id: string, identity: Identity, raw: unknown, key: string | undefined,
  requestId: string): Promise<PrivacyRequestView> {
  return transition(school, id, identity, 'record_item', itemSchema, raw, key, requestId);
}
export function fulfillRequest(school: string, id: string, identity: Identity, raw: unknown, key: string | undefined,
  requestId: string): Promise<PrivacyRequestView> {
  return transition(school, id, identity, 'fulfill', expectedSchema, raw, key, requestId);
}
export function rejectRequest(school: string, id: string, identity: Identity, raw: unknown, key: string | undefined,
  requestId: string): Promise<PrivacyRequestView> {
  return transition(school, id, identity, 'reject', rejectSchema, raw, key, requestId);
}
