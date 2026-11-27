import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import {
  aidAppealResolutionSchema, aidAppealSchema, aidDecisionSchema, aidReviewSchema, aidSubmitSchema,
  aidSupplementResponseSchema, aidSupplementSchema,
  type AidApplicationList, type AidApplicationSummary, type AidApplicationView, type AidCategory, type AidChecklistItem,
  type AidEvent, type AidStatus,
} from '../../../packages/contracts/src/index.js';
import { iso, pagination } from './d3-common.js';
import { idempotent, record, requireIdempotencyKey } from './notifications.js';
import { invisible, schoolTransaction, uuid, type Identity } from './security.js';
import { mapSqlState } from './db-errors.js';

type Operation = 'start_review' | 'require_supplement' | 'decide' | 'appeal' | 'submit_supplement' | 'resolve_appeal';
const events: Record<Operation, AidEvent> = {
  start_review: 'aid.review_started',
  require_supplement: 'aid.supplement_required',
  decide: 'aid.decided',
  appeal: 'aid.appealed',
  submit_supplement: 'aid.supplement_submitted',
  resolve_appeal: 'aid.appeal_resolved',
};
// 幂等键按动作拆路径
const paths: Record<Operation, string> = {
  start_review: 'review', require_supplement: 'supplement', decide: 'decide', appeal: 'appeal',
  submit_supplement: 'supplement-response', resolve_appeal: 'appeal-resolution',
};
// 申请人自己发起的两个动作，其余都归教师处理
function applicantOp(op: Operation): boolean {
  return op === 'appeal' || op === 'submit_supplement';
}

// can_process 由上下文函数算好
interface ContextRow {
  id: string; student_id: string; student_name: string | null; applicant_id: string; applicant_name: string;
  category: AidCategory; summary: string; details: string | null; checklist: unknown; status: AidStatus;
  review_note: string | null; outcome_reason: string | null; remedy_channel: string | null; supplement_note: string | null;
  handled_by: string | null; handled_by_name: string | null; handled_at: Date | null; appeal_resolved_at: Date | null;
  version: number; created_at: Date; details_visible: boolean; can_process: boolean;
}

async function transaction<T>(school: string, identity: Identity,
  work: (client: PoolClient, role: 'teacher' | 'guardian') => Promise<T>): Promise<T> {
  return schoolTransaction(school, identity, work).catch(mapSqlState);
}
async function command(client: PoolClient, school: string, op: Operation, target: string, expected: number,
  input: unknown, requestId: string): Promise<{ id: string }> {
  const result = await client.query<{ id: string }>('SELECT core.aid_command($1,$2,$3,$4,$5::jsonb,$6,$7) AS id',
    [school, op, target, expected, JSON.stringify(input), requestId, events[op]]);
  return { id: result.rows[0]!.id };
}
async function contextRow(client: PoolClient, school: string, id: string): Promise<ContextRow | undefined> {
  const result = await client.query<ContextRow>('SELECT * FROM core.aid_application_context($1,$2)', [school, id]);
  return result.rows[0];
}
// checklist 是 jsonb
function checklistOf(value: unknown): AidChecklistItem[] {
  if (!Array.isArray(value)) return [];
  return value.map(entry => {
    const item = entry as { item: string; state: AidChecklistItem['state']; note?: string };
    return { item: item.item, state: item.state, note: item.note ?? null };
  });
}
function buildView(school: string, row: ContextRow, identity: Identity): AidApplicationView {
  // 家庭情况只给申请人和经办人
  const privileged = row.applicant_id === identity.userId || row.handled_by === identity.userId;
  return {
    id: row.id, schoolId: school, studentId: row.student_id, studentName: row.student_name ?? '',
    applicantId: row.applicant_id, applicantName: row.applicant_name, category: row.category,
    summary: row.summary, status: row.status, details: privileged ? row.details : null,
    detailsVisible: row.details_visible, checklist: checklistOf(row.checklist),
    reviewNote: privileged ? row.review_note : null, supplementNote: privileged ? row.supplement_note : null,
    outcomeReason: row.outcome_reason, remedyChannel: row.remedy_channel,
    handledByName: row.handled_by_name, handledAt: iso(row.handled_at), appealResolvedAt: iso(row.appeal_resolved_at),
    createdAt: row.created_at.toISOString(), version: row.version, canProcess: row.can_process,
  };
}
function buildSummary(school: string, row: ContextRow): AidApplicationSummary {
  return {
    id: row.id, schoolId: school, studentId: row.student_id, studentName: row.student_name ?? '',
    applicantId: row.applicant_id, applicantName: row.applicant_name, category: row.category,
    summary: row.summary, status: row.status, hasDetails: row.details_visible,
    handledByName: row.handled_by_name, handledAt: iso(row.handled_at),
    outcomeReason: row.outcome_reason, remedyChannel: row.remedy_channel,
    createdAt: row.created_at.toISOString(), version: row.version, canProcess: row.can_process,
  };
}

export async function submitAidApplication(school: string, identity: Identity, payload: unknown,
  idempotencyKey: string | undefined, requestId: string): Promise<{ id: string }> {
  const input = aidSubmitSchema.parse(payload);
  return transaction(school, identity, async (client, role) => {
    if (role !== 'guardian') throw invisible();
    const eligible = await client.query('SELECT 1 WHERE core.linked($1,$2,$3)', [school, input.studentId, identity.userId]);
    if (!eligible.rowCount) throw invisible();
    return idempotent(client, school, identity, 'POST /aid-applications', idempotencyKey, input, async () => {
      const id = randomUUID();
      const checklist = input.checklist.map(item => ({
        item: item.item, state: item.state, ...(item.note !== undefined ? { note: item.note } : {}),
      }));
      await client.query(`INSERT INTO core.aid_applications(school_id,id,student_id,applicant_id,category,summary,details,checklist)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb)`,
      [school, id, input.studentId, identity.userId, input.category, input.summary, input.details ?? null,
        JSON.stringify(checklist)]);
      // 审计只带 id/状态/版本，不带家庭文本
      await record(client, school, identity, 'aid.submitted', id, 1, requestId, { id, status: 'submitted', version: 1 });
      return { id };
    });
  });
}
export async function listAidApplications(school: string, identity: Identity, payload: unknown): Promise<AidApplicationList> {
  const paging = pagination.parse(payload);
  return transaction(school, identity, async client => {
    const ids = await client.query<{ id: string }>(`SELECT id FROM core.aid_applications WHERE school_id=$1
      AND ($2::uuid IS NULL OR id>$2::uuid) ORDER BY id LIMIT $3`, [school, paging.cursor ?? null, paging.limit + 1]);
    const page = ids.rows.slice(0, paging.limit);
    const items: AidApplicationSummary[] = [];
    for (const entry of page) {
      const row = await contextRow(client, school, entry.id);
      if (row) items.push(buildSummary(school, row));
    }
    return { items, nextCursor: ids.rows.length > paging.limit ? page[page.length - 1]!.id : null };
  });
}
export async function getAidApplication(school: string, id: string, identity: Identity): Promise<AidApplicationView> {
  uuid.parse(id);
  return transaction(school, identity, async client => {
    const row = await contextRow(client, school, id);
    if (!row) throw invisible();
    return buildView(school, row, identity);
  });
}

function parseBody(op: Operation, payload: unknown) {
  switch (op) {
    case 'start_review': return aidReviewSchema.parse(payload);
    case 'require_supplement': return aidSupplementSchema.parse(payload);
    case 'decide': return aidDecisionSchema.parse(payload);
    case 'appeal': return aidAppealSchema.parse(payload);
    case 'submit_supplement': return aidSupplementResponseSchema.parse(payload);
    case 'resolve_appeal': return aidAppealResolutionSchema.parse(payload);
  }
}

async function transition(school: string, id: string, identity: Identity, op: Operation, payload: unknown,
  idempotencyKey: string | undefined, requestId: string): Promise<AidApplicationView> {
  uuid.parse(id);
  return transaction(school, identity, async (client, role) => {
    const mine = applicantOp(op);
    if (mine ? role !== 'guardian' : role !== 'teacher') throw invisible();
    const input = parseBody(op, payload);
    requireIdempotencyKey(idempotencyKey);
    // 重放也先鉴权
    const before = await contextRow(client, school, id);
    if (!before) throw invisible();
    if (mine && before.applicant_id !== identity.userId) throw invisible();
    const result = await idempotent(client, school, identity, `POST /aid-applications/${id}/${paths[op]}`, idempotencyKey, input,
      () => command(client, school, op, id, input.expectedVersion, input, requestId));
    const row = await contextRow(client, school, result.id);
    if (!row) throw invisible();
    return buildView(school, row, identity);
  });
}
export function startAidReview(school: string, id: string, identity: Identity, payload: unknown,
  idempotencyKey: string | undefined, requestId: string): Promise<AidApplicationView> {
  return transition(school, id, identity, 'start_review', payload, idempotencyKey, requestId);
}
export function requireAidSupplement(school: string, id: string, identity: Identity, payload: unknown,
  idempotencyKey: string | undefined, requestId: string): Promise<AidApplicationView> {
  return transition(school, id, identity, 'require_supplement', payload, idempotencyKey, requestId);
}
export function decideAidApplication(school: string, id: string, identity: Identity, payload: unknown,
  idempotencyKey: string | undefined, requestId: string): Promise<AidApplicationView> {
  return transition(school, id, identity, 'decide', payload, idempotencyKey, requestId);
}
export function appealAidApplication(school: string, id: string, identity: Identity, payload: unknown,
  idempotencyKey: string | undefined, requestId: string): Promise<AidApplicationView> {
  return transition(school, id, identity, 'appeal', payload, idempotencyKey, requestId);
}
export function respondAidSupplement(school: string, id: string, identity: Identity, payload: unknown,
  idempotencyKey: string | undefined, requestId: string): Promise<AidApplicationView> {
  return transition(school, id, identity, 'submit_supplement', payload, idempotencyKey, requestId);
}
export function resolveAidAppeal(school: string, id: string, identity: Identity, payload: unknown,
  idempotencyKey: string | undefined, requestId: string): Promise<AidApplicationView> {
  return transition(school, id, identity, 'resolve_appeal', payload, idempotencyKey, requestId);
}