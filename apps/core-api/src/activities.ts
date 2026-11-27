import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { activityEvents, activityPolicy, type ActivityCancelResult, type ActivityKind, type ActivityList,
  type ActivitySignup, type ActivitySignupResult, type ActivityView } from '../../../packages/contracts/src/index.js';
import { boundedText, timestamp } from './d3-common.js';
import { expectedSchema, idempotent, record, requireIdempotencyKey } from './notifications.js';
import { invisible, schoolTransaction, uuid, version, type Identity } from './security.js';
import { mapSqlState } from './db-errors.js';

// 时间戳必须带时区
const activityTimestamp = timestamp.refine(value => /(?:Z|[+-](?:[01]\d|2[0-3]):?[0-5]\d)$/.test(value));
const kinds = ['club', 'labor', 'sports', 'arts', 'study_tour', 'after_school'] as const;
export const activitySchema = z.object({ classId: uuid, title: boundedText(activityPolicy.maxTitleLength),
  kind: z.enum(kinds), description: boundedText(activityPolicy.maxDescriptionLength, 0),
  capacity: z.number().int().min(1).max(activityPolicy.maxCapacity),
  signupFrom: activityTimestamp, signupUntil: activityTimestamp }).strict()
  .refine(input => Date.parse(input.signupUntil) > Date.parse(input.signupFrom));
export const activitySignupSchema = z.object({ expectedVersion: version, studentId: uuid }).strict();
export const activityTransferSchema = z.object({ expectedVersion: version, teacherId: uuid }).strict();
export const activityListQuery = z.object({ limit: z.string().regex(/^(?:[1-9]|[1-4][0-9]|50)(?![\s\S])/).default('20').transform(Number),
  cursor: uuid.optional(), classId: uuid.optional() }).strict();

interface ActivityRow {
  id: string; school_id: string; class_id: string; class_name: string; title: string; kind: ActivityKind;
  description: string; capacity: number; signup_from: Date; signup_until: Date; owner_id: string; owner_name: string;
  state: ActivityView['state']; version: number; created_at: Date; confirmed_count: number; waitlisted_count: number;
}
interface SignupRow {
  id: string; activity_id: string; student_id: string; student_name: string; guardian_id: string;
  guardian_name: string; state: ActivitySignup['state']; position: number; version: number; created_at: Date;
}
type Operation = 'signup' | 'cancel' | 'close' | 'cancel_activity' | 'transfer';
// 只有报名和转让发 outbox
const events: Record<Operation, string | null> = {
  signup: null, cancel: activityEvents[3], close: null, cancel_activity: null, transfer: activityEvents[4],
};

const transaction = <T>(school: string, identity: Identity,
  work: (client: PoolClient, role: 'teacher' | 'guardian') => Promise<T>): Promise<T> =>
  schoolTransaction(school, identity, work).catch(mapSqlState);
async function command(client: PoolClient, school: string, op: Operation, target: string, expected: number | null,
  input: unknown, requestId: string): Promise<{ id: string; promoted: { id: string; position: number } | null }> {
  const result = await client.query<{ result: { promoted: { id: string; position: number } | null } }>(
    'SELECT core.activity_command($1,$2,$3,$4,$5::jsonb,$6,$7) AS result',
    [school, op, target, expected, JSON.stringify(input), requestId, events[op]]);
  return { id: target, promoted: result.rows[0]!.result.promoted };
}
async function activityRow(client: PoolClient, school: string, id: string): Promise<ActivityRow> {
  const result = await client.query<ActivityRow>('SELECT * FROM core.activity_context($1,$2)', [school, id]);
  if (!result.rows[0]) throw invisible();
  return result.rows[0];
}
function signupView(row: SignupRow): ActivitySignup {
  return { id: row.id, activityId: row.activity_id, studentId: row.student_id, studentName: row.student_name,
    guardianId: row.guardian_id, guardianName: row.guardian_name, state: row.state, position: row.position,
    version: row.version, createdAt: row.created_at.toISOString() };
}
async function activityView(client: PoolClient, school: string, id: string, identity: Identity, role: 'teacher' | 'guardian'): Promise<ActivityView> {
  const a = await activityRow(client, school, id);
  const rows = await client.query<SignupRow>('SELECT * FROM core.activity_signups_context($1,$2)', [school, a.id]);
  return { id: a.id, schoolId: a.school_id, classId: a.class_id, className: a.class_name, title: a.title, kind: a.kind,
    description: a.description, capacity: a.capacity, signupFrom: a.signup_from.toISOString(),
    signupUntil: a.signup_until.toISOString(), ownerId: a.owner_id, ownerName: a.owner_name, state: a.state,
    version: a.version, createdAt: a.created_at.toISOString(), confirmedCount: a.confirmed_count,
    waitlistedCount: a.waitlisted_count, signups: rows.rows.map(signupView),
    canManage: role === 'teacher' && a.owner_id === identity.userId && a.state !== 'cancelled',
    canSignup: role === 'guardian' && a.state === 'open' };
}

export async function listActivities(school: string, identity: Identity, body: unknown): Promise<ActivityList> {
  const query = activityListQuery.parse(body);
  return transaction(school, identity, async (client, role) => {
    if (query.classId) {
      const visible = await client.query('SELECT 1 WHERE core.visible_class($1,$2)', [school, query.classId]);
      if (!visible.rowCount) throw invisible();
    }
    if (query.cursor) await activityRow(client, school, query.cursor);
    const rows = await client.query<{ id: string }>(`SELECT id FROM core.activities WHERE school_id=$1
      AND ($2::uuid IS NULL OR id>$2::uuid) AND ($3::uuid IS NULL OR class_id=$3::uuid) ORDER BY id LIMIT $4`,
      [school, query.cursor ?? null, query.classId ?? null, query.limit + 1]);
    const page = rows.rows.slice(0, query.limit);
    const items: ActivityView[] = [];
    for (const item of page) items.push(await activityView(client, school, item.id, identity, role));
    return { items, nextCursor: rows.rows.length > query.limit ? page[page.length - 1]!.id : null };
  });
}
export async function getActivity(school: string, id: string, identity: Identity): Promise<ActivityView> {
  uuid.parse(id);
  return transaction(school, identity, (client, role) => activityView(client, school, id, identity, role));
}
export async function createActivity(school: string, identity: Identity, body: unknown, idemKey: string | undefined,
  requestId: string): Promise<ActivityView> {
  const input = activitySchema.parse(body);
  return transaction(school, identity, async (client, role) => {
    if (role !== 'teacher') throw invisible();
    // 只能给自己带的班开活动
    const eligible = await client.query('SELECT 1 WHERE core.teaches($1,$2)', [school, input.classId]);
    if (!eligible.rowCount) throw invisible();
    const created = await idempotent(client, school, identity, 'POST /activities', idemKey, input, async () => {
      const id = randomUUID();
      // 别用 RETURNING，SELECT 策略看不到新行
      await client.query(`INSERT INTO core.activities
        (school_id,id,class_id,title,kind,description,capacity,signup_from,signup_until,owner_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [school, id, input.classId, input.title, input.kind, input.description, input.capacity, input.signupFrom, input.signupUntil, identity.userId]);
      await record(client, school, identity, activityEvents[0], id, 1, requestId);
      return { id };
    });
    return activityView(client, school, created.id!, identity, role);
  });
}

async function signupCounts(client: PoolClient, school: string, id: string): Promise<{ confirmedCount: number; waitlistedCount: number; signups: ActivitySignup[] }> {
  const a = await activityRow(client, school, id);
  const rows = await client.query<SignupRow>('SELECT * FROM core.activity_signups_context($1,$2)', [school, id]);
  return { confirmedCount: a.confirmed_count, waitlistedCount: a.waitlisted_count, signups: rows.rows.map(signupView) };
}
export async function signupActivity(school: string, id: string, identity: Identity, body: unknown, idemKey: string | undefined,
  requestId: string): Promise<ActivitySignupResult> {
  uuid.parse(id);
  const input = activitySignupSchema.parse(body);
  return transaction(school, identity, async (client, role) => {
    if (role !== 'guardian') throw invisible();
    requireIdempotencyKey(idemKey);
    const activity = await activityRow(client, school, id);
    const eligible = await client.query(`SELECT 1 FROM core.students WHERE school_id=$1 AND id=$2 AND class_id=$3
      AND active AND core.linked(school_id,id,core.actor())`, [school, input.studentId, activity.class_id]);
    if (!eligible.rowCount) throw invisible();
    await idempotent(client, school, identity, `POST /activities/${id}/signup`, idemKey, input,
      () => command(client, school, 'signup', id, input.expectedVersion, input, requestId));
    const counts = await signupCounts(client, school, id);
    const signup = counts.signups.find(item => item.studentId === input.studentId);
    if (!signup) throw invisible();
    return { activityId: id, signup, confirmedCount: counts.confirmedCount, waitlistedCount: counts.waitlistedCount };
  });
}
export async function cancelActivitySignup(school: string, id: string, identity: Identity, body: unknown,
  idemKey: string | undefined, requestId: string): Promise<ActivityCancelResult> {
  uuid.parse(id);
  const input = activitySignupSchema.parse(body);
  return transaction(school, identity, async (client, role) => {
    if (role !== 'guardian') throw invisible();
    requireIdempotencyKey(idemKey);
    const activity = await activityRow(client, school, id);
    const eligible = await client.query(`SELECT 1 FROM core.students WHERE school_id=$1 AND id=$2 AND class_id=$3
      AND active AND core.linked(school_id,id,core.actor())`, [school, input.studentId, activity.class_id]);
    if (!eligible.rowCount) throw invisible();
    const own = await client.query<{ id: string; guardian_id: string; state: string; version: number }>(
      'SELECT id,guardian_id,state,version FROM core.activity_signups WHERE school_id=$1 AND activity_id=$2 AND student_id=$3',
      [school, id, input.studentId]);
    // 重放也先鉴权
    if (!own.rows[0] || own.rows[0].guardian_id !== identity.userId) throw invisible();
    const promoted = await idempotent(client, school, identity, `POST /activities/${id}/cancel-signup`, idemKey, input,
      () => command(client, school, 'cancel', id, input.expectedVersion, input, requestId));
    const counts = await signupCounts(client, school, id);
    const signup = counts.signups.find(item => item.studentId === input.studentId);
    if (!signup) throw invisible();
    const promotedRow = promoted.promoted;
    return { activityId: id, signup, confirmedCount: counts.confirmedCount, waitlistedCount: counts.waitlistedCount,
      promoted: promotedRow ? { id: promotedRow.id, position: promotedRow.position, state: 'confirmed' } : null };
  });
}

export type ActivityTransition = 'close' | 'cancel' | 'transfer';
export async function transitionActivity(school: string, id: string, identity: Identity, operation: ActivityTransition,
  body: unknown, idemKey: string | undefined, requestId: string): Promise<ActivityView> {
  uuid.parse(id);
  const input = operation === 'transfer' ? activityTransferSchema.parse(body) : expectedSchema.parse(body);
  return transaction(school, identity, async (client, role) => {
    if (role !== 'teacher') throw invisible();
    const activity = await activityRow(client, school, id);
    if (activity.owner_id !== identity.userId) throw invisible();
    requireIdempotencyKey(idemKey);
    const op: Operation = operation === 'cancel' ? 'cancel_activity' : operation;
    await idempotent(client, school, identity, `POST /activities/${id}/${operation}`, idemKey, input,
      () => command(client, school, op, id, (input as { expectedVersion: number }).expectedVersion, input, requestId));
    return activityView(client, school, id, identity, role);
  });
}