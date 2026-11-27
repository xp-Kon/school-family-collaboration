import type { PoolClient } from 'pg';
import { supportActionSchema, supportEvents, supportInterpretationSchema, supportObservationSchema, supportPlanCreateSchema,
  supportPolicy, supportResponseSchema, supportReviewSchema, type SupportActionSource, type SupportActionStatus,
  type SupportActionView, type SupportInterpretationView, type SupportObservationView, type SupportOutcome,
  type SupportPlanList, type SupportPlanView, type SupportReviewView, type SupportVerification } from '../../../packages/contracts/src/index.js';
import { pagination } from './d3-common.js';
import { idempotent, requireIdempotencyKey } from './notifications.js';
import { invisible, schoolTransaction, uuid, type Identity } from './security.js';
import { mapSqlState } from './db-errors.js';

type Operation = 'create_plan' | 'action' | 'respond' | 'observe' | 'interpret' | 'review';
const events: Record<Operation, typeof supportEvents[number]> = {
  create_plan: supportEvents[0], action: supportEvents[1], respond: supportEvents[2],
  observe: supportEvents[3], interpret: supportEvents[4], review: supportEvents[5],
};

interface PlanRow {
  id: string; school_id: string; student_id: string; owner_id: string; goal: string; student_participation: string;
  status: SupportPlanView['status']; follows_plan_id: string | null; version: number; created_at: Date; updated_at: Date;
}
interface ContextRow { student_id: string; student_name: string; class_id: string; class_name: string; owner_name: string }
interface ActionRow {
  id: string; source: SupportActionSource; description: string; owner_id: string; owner_role: 'teacher' | 'guardian';
  owner_name: string; review_at: Date; success_criterion: string; student_voice: string | null; status: SupportActionStatus;
  response_note: string | null; responded_at: Date | null; proposed_by: string; proposed_by_name: string; created_at: Date;
}
interface ObservationRow {
  id: string; text: string; source: string; occurred_at: Date; recorded_at: Date; verification: SupportVerification;
  recorded_by: string; recorded_by_name: string; created_at: Date;
}
interface InterpretationRow {
  id: string; text: string; author_id: string; author_name: string; basis: string; basis_observation_ids: string[] | null;
  uncertainty: string; created_at: Date;
}
interface ReviewRow { id: string; outcome: SupportOutcome; text: string; reviewer_id: string; reviewer_name: string; created_at: Date }

async function transaction<T>(school: string, identity: Identity,
  work: (client: PoolClient, role: 'teacher' | 'guardian') => Promise<T>): Promise<T> {
  return schoolTransaction(school, identity, work).catch(mapSqlState);
}
async function command(client: PoolClient, school: string, op: Operation, target: string | null, expected: number | null,
  input: unknown, requestId: string): Promise<{ id: string }> {
  const result = await client.query<{ id: string }>('SELECT core.support_command($1,$2,$3,$4,$5::jsonb,$6,$7) AS id',
    [school, op, target, expected, JSON.stringify(input), requestId, events[op]]);
  return { id: result.rows[0]!.id };
}
async function planRow(client: PoolClient, school: string, id: string): Promise<PlanRow> {
  const result = await client.query<PlanRow>('SELECT * FROM core.support_plans WHERE school_id=$1 AND id=$2', [school, id]);
  if (!result.rows[0]) throw invisible();
  return result.rows[0];
}
async function planView(client: PoolClient, school: string, id: string, identity: Identity): Promise<SupportPlanView> {
  const p = await planRow(client, school, id);
  const context = await client.query<ContextRow>('SELECT * FROM core.support_plan_context($1,$2)', [school, id]);
  const ctx = context.rows[0];
  const check = await client.query('SELECT id FROM core.support_plans WHERE school_id=$1 AND id=$2', [school, id]);
  if (!ctx || !check.rowCount) throw invisible();
  const actionRows = await client.query<ActionRow>(`SELECT a.*,om.display_name AS owner_name,om.role AS owner_role,
    pm.display_name AS proposed_by_name FROM core.support_actions a
    JOIN core.memberships om ON om.school_id=a.school_id AND om.user_id=a.owner_id
    JOIN core.memberships pm ON pm.school_id=a.school_id AND pm.user_id=a.proposed_by
    WHERE a.school_id=$1 AND a.plan_id=$2 ORDER BY a.created_at,a.id LIMIT $3`,
    [school, id, supportPolicy.maxActions + 1]);
  const observationRows = await client.query<ObservationRow>(`SELECT o.*,m.display_name AS recorded_by_name
    FROM core.support_observations o JOIN core.memberships m ON m.school_id=o.school_id AND m.user_id=o.recorded_by
    WHERE o.school_id=$1 AND o.plan_id=$2 ORDER BY o.created_at,o.id LIMIT $3`,
    [school, id, supportPolicy.maxObservations + 1]);
  const interpretationRows = await client.query<InterpretationRow>(`SELECT i.*,m.display_name AS author_name
    FROM core.support_interpretations i JOIN core.memberships m ON m.school_id=i.school_id AND m.user_id=i.author_id
    WHERE i.school_id=$1 AND i.plan_id=$2 ORDER BY i.created_at,i.id LIMIT $3`,
    [school, id, supportPolicy.maxInterpretations + 1]);
  const reviewRows = await client.query<ReviewRow>(`SELECT r.*,m.display_name AS reviewer_name
    FROM core.support_reviews r JOIN core.memberships m ON m.school_id=r.school_id AND m.user_id=r.reviewer_id
    WHERE r.school_id=$1 AND r.plan_id=$2 ORDER BY r.created_at,r.id LIMIT $3`,
    [school, id, supportPolicy.maxReviews + 1]);
  const guardianRows = await client.query<{ guardian_id: string; display_name: string }>(`SELECT DISTINCT l.guardian_id,m.display_name
    FROM core.guardian_links l JOIN core.memberships m ON m.school_id=l.school_id AND m.user_id=l.guardian_id
    WHERE l.school_id=$1 AND l.student_id=$2 AND core.linked(l.school_id,l.student_id,l.guardian_id)
    ORDER BY l.guardian_id`, [school, p.student_id]);
  const historyTruncated = actionRows.rows.length > supportPolicy.maxActions || observationRows.rows.length > supportPolicy.maxObservations
    || interpretationRows.rows.length > supportPolicy.maxInterpretations || reviewRows.rows.length > supportPolicy.maxReviews;
  const actions: SupportActionView[] = actionRows.rows.slice(0, supportPolicy.maxActions).map(action => ({
    id: action.id, source: action.source, description: action.description, ownerId: action.owner_id, ownerName: action.owner_name,
    ownerRole: action.owner_role, reviewAt: action.review_at.toISOString(), successCriterion: action.success_criterion,
    studentVoice: action.student_voice, status: action.status, responseNote: action.response_note, respondedAt: action.responded_at?.toISOString() ?? null,
    proposedBy: action.proposed_by, proposedByName: action.proposed_by_name, createdAt: action.created_at.toISOString(),
    canRespond: action.status === 'proposed' && action.owner_id === identity.userId,
  }));
  const observations: SupportObservationView[] = observationRows.rows.slice(0, supportPolicy.maxObservations).map(o => ({
    id: o.id, text: o.text, source: o.source, occurredAt: o.occurred_at.toISOString(), recordedAt: o.recorded_at.toISOString(),
    verification: o.verification, recordedBy: o.recorded_by, recordedByName: o.recorded_by_name, createdAt: o.created_at.toISOString(),
  }));
  const interpretations: SupportInterpretationView[] = interpretationRows.rows.slice(0, supportPolicy.maxInterpretations).map(i => ({
    id: i.id, text: i.text, authorId: i.author_id, authorName: i.author_name, basis: i.basis,
    basisObservationIds: i.basis_observation_ids ?? [], uncertainty: i.uncertainty, createdAt: i.created_at.toISOString(),
  }));
  const reviews: SupportReviewView[] = reviewRows.rows.slice(0, supportPolicy.maxReviews).map(r => ({
    id: r.id, outcome: r.outcome, text: r.text, reviewerId: r.reviewer_id, reviewerName: r.reviewer_name, createdAt: r.created_at.toISOString(),
  }));
  const pending = actions.filter(action => action.status === 'proposed');
  const active = p.status === 'active';
  let nextStep: SupportPlanView['nextStep'] = 'continue_plan';
  if (!active) nextStep = 'closed';
  else if (pending.some(action => action.ownerId === identity.userId)) nextStep = 'confirm_own_action';
  else if (pending.length > 0) nextStep = 'awaiting_responses';
  return { id: p.id, schoolId: p.school_id, studentId: p.student_id, studentName: ctx.student_name, classId: ctx.class_id,
    className: ctx.class_name, ownerId: p.owner_id, ownerName: ctx.owner_name, goal: p.goal,
    studentParticipation: p.student_participation, status: p.status, followsPlanId: p.follows_plan_id, version: p.version,
    createdAt: p.created_at.toISOString(), updatedAt: p.updated_at.toISOString(), nextStep,
    canPropose: active, canReview: active && p.owner_id === identity.userId,
    guardians: guardianRows.rows.map(row => ({ id: row.guardian_id, name: row.display_name })),
    actions, observations, interpretations, reviews, historyTruncated };
}
function summary(plan: SupportPlanView): SupportPlanList['items'][number] {
  return { id: plan.id, schoolId: plan.schoolId, studentId: plan.studentId, studentName: plan.studentName,
    classId: plan.classId, className: plan.className, ownerId: plan.ownerId, ownerName: plan.ownerName, goal: plan.goal,
    studentParticipation: plan.studentParticipation, status: plan.status, followsPlanId: plan.followsPlanId,
    version: plan.version, createdAt: plan.createdAt, updatedAt: plan.updatedAt };
}

export async function getSupportPolicy(school: string, identity: Identity): Promise<typeof supportPolicy> {
  return transaction(school, identity, async () => supportPolicy);
}
export async function listSupportPlans(school: string, identity: Identity, raw: unknown): Promise<SupportPlanList> {
  const paging = pagination.parse(raw);
  return transaction(school, identity, async client => {
    if (paging.cursor) await planRow(client, school, paging.cursor);
    const rows = await client.query<{ id: string }>(`SELECT id FROM core.support_plans WHERE school_id=$1
      AND ($2::uuid IS NULL OR id>$2::uuid) ORDER BY id LIMIT $3`, [school, paging.cursor ?? null, paging.limit + 1]);
    const page = rows.rows.slice(0, paging.limit);
    const items: SupportPlanList['items'] = [];
    for (const item of page) items.push(summary(await planView(client, school, item.id, identity)));
    return { items, nextCursor: rows.rows.length > paging.limit ? page[page.length - 1]!.id : null };
  });
}
export async function getSupportPlan(school: string, id: string, identity: Identity): Promise<SupportPlanView> {
  uuid.parse(id);
  return transaction(school, identity, client => planView(client, school, id, identity));
}
export async function createSupportPlan(school: string, identity: Identity, raw: unknown, key: string | undefined, requestId: string): Promise<SupportPlanView> {
  return transaction(school, identity, async (client, role) => {
    if (role !== 'teacher') throw invisible();
    const input = supportPlanCreateSchema.parse(raw);
    requireIdempotencyKey(key);
    const eligible = await client.query(`SELECT 1 FROM core.students WHERE school_id=$1 AND id=$2 AND active
      AND core.teaches(school_id,class_id)`, [school, input.studentId]);
    if (!eligible.rowCount) throw invisible();
    const result = await idempotent(client, school, identity, 'POST /support-plans', key, input,
      () => command(client, school, 'create_plan', null, null, input, requestId));
    return planView(client, school, result.id!, identity);
  });
}

export type SupportTransition = 'actions' | 'respond' | 'observations' | 'interpretations' | 'reviews';
export async function transitionSupportPlan(school: string, id: string, identity: Identity, operation: SupportTransition,
  raw: unknown, key: string | undefined, requestId: string, actionId?: string): Promise<SupportPlanView> {
  uuid.parse(id);
  const schema = { actions: supportActionSchema, respond: supportResponseSchema, observations: supportObservationSchema,
    interpretations: supportInterpretationSchema, reviews: supportReviewSchema }[operation];
  const op: Operation = operation === 'actions' ? 'action' : operation === 'observations' ? 'observe'
    : operation === 'interpretations' ? 'interpret' : operation === 'reviews' ? 'review' : operation;
  const path = operation === 'respond' ? `actions/${actionId}/respond` : operation;
  return transaction(school, identity, async client => {
    const input = schema.parse(raw);
    if (operation === 'respond') uuid.parse(actionId);
    requireIdempotencyKey(key);
    const plan = await planRow(client, school, id);
    if (operation === 'reviews' && plan.owner_id !== identity.userId) throw invisible();
    if (operation === 'respond') {
      const action = await client.query<{ owner_id: string }>(`SELECT owner_id FROM core.support_actions
        WHERE school_id=$1 AND plan_id=$2 AND id=$3`, [school, id, actionId]);
      if (!action.rows[0] || action.rows[0].owner_id !== identity.userId) throw invisible();
    }
    const result = await idempotent(client, school, identity, `POST /support-plans/${id}/${path}`, key, input,
      () => command(client, school, op, id, input.expectedVersion, operation === 'respond' ? { ...input, actionId } : input, requestId));
    return planView(client, school, result.id!, identity);
  });
}
