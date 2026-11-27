import type { PoolClient } from 'pg';
import { z } from 'zod';
import { collaborationEvents, collaborationPolicy, type AppointmentList, type AppointmentSlotList, type AppointmentSlotView,
  type AppointmentView, type CollaborationAction, type CollaborationEntry } from '../../../packages/contracts/src/index.js';
import { boundedText, iso, pagination, timestamp } from './d3-common.js';
import { expectedSchema, idempotent } from './notifications.js';
import { invisible, schoolTransaction, uuid, version, type Identity } from './security.js';
import { mapSqlState } from './db-errors.js';

const collaborationTimestamp = timestamp.refine(value => /(?:Z|[+-](?:[01]\d|2[0-3]):?[0-5]\d)$/.test(value));
export const appointmentSlotSchema = z.object({ classId: uuid, startsAt: collaborationTimestamp, endsAt: collaborationTimestamp,
  capacity: z.number().int().min(1).max(collaborationPolicy.maxCapacity) }).strict().refine(input => {
  const duration = Date.parse(input.endsAt) - Date.parse(input.startsAt);
  return duration > 0 && duration <= collaborationPolicy.maxSlotHours * 3600000;
});
export const appointmentSchema = z.object({ slotId: uuid, expectedVersion: version, studentId: uuid,
  topic: boundedText(collaborationPolicy.maxTopicLength), channel: z.enum(['in_person', 'phone']) }).strict();
export const collaborationEntrySchema = z.discriminatedUnion('kind', [
  z.object({ expectedVersion: version, kind: z.literal('fact'), text: boundedText(2000), source: boundedText(500), occurredAt: collaborationTimestamp }).strict(),
  z.object({ expectedVersion: version, kind: z.literal('disagreement'), text: boundedText(2000) }).strict(),
]);
export const collaborationActionSchema = z.object({ expectedVersion: version, description: boundedText(2000), ownerId: uuid,
  dueAt: collaborationTimestamp, successCriterion: boundedText(500), supersedesId: uuid.optional() }).strict();
export const collaborationResponseSchema = z.object({ expectedVersion: version, decision: z.enum(['accept', 'decline']), note: boundedText(2000, 0) }).strict();
export const collaborationReviewSchema = z.object({ expectedVersion: version, outcome: z.enum(['improved', 'not_improved', 'insufficient', 'adjust']), text: boundedText(2000) }).strict();
export const collaborationAppealSchema = z.object({ expectedVersion: version, text: boundedText(2000) }).strict();

interface SlotRow {
  id: string; school_id: string; class_id: string; class_name: string; host_id: string; host_name: string;
  starts_at: Date; ends_at: Date; capacity: number; status: AppointmentSlotView['status']; version: number;
}
interface AppointmentRow {
  id: string; school_id: string; slot_id: string; student_id: string; guardian_id: string; topic: string;
  channel: AppointmentView['channel']; status: AppointmentView['status']; version: number; created_at: Date;
  class_id: string; class_name: string; host_id: string; host_name: string; guardian_name: string;
  student_name: string; starts_at: Date; ends_at: Date;
}
interface EntryRow {
  id: string; kind: CollaborationEntry['kind']; text: string; source: string | null; occurred_at: Date | null;
  outcome: CollaborationEntry['outcome']; author_id: string; created_at: Date; version: number;
}
interface ActionRow {
  id: string; description: string; owner_id: string; due_at: Date; success_criterion: string; status: CollaborationAction['status'];
  response_note: string | null; responded_at: Date | null; supersedes_id: string | null; proposed_by: string; created_at: Date;
}
type Operation = 'create_slot' | 'cancel_slot' | 'book' | 'cancel' | 'entry' | 'action' | 'respond' | 'review' | 'appeal';
const events: Record<Operation, typeof collaborationEvents[number]> = {
  create_slot: collaborationEvents[0], cancel_slot: collaborationEvents[1], book: collaborationEvents[2], cancel: collaborationEvents[3],
  entry: collaborationEvents[4], action: collaborationEvents[5], respond: collaborationEvents[6], review: collaborationEvents[7], appeal: collaborationEvents[8],
};

async function transaction<T>(school: string, identity: Identity,
  work: (client: PoolClient, role: 'teacher' | 'guardian') => Promise<T>): Promise<T> {
  return schoolTransaction(school, identity, work).catch(mapSqlState);
}
async function command(client: PoolClient, school: string, op: Operation, target: string | null, expected: number | null,
  input: unknown, requestId: string): Promise<{ id: string }> {
  const result = await client.query<{ id: string }>('SELECT core.collaboration_command($1,$2,$3,$4,$5::jsonb,$6,$7) AS id',
    [school, op, target, expected, JSON.stringify(input), requestId, events[op]]);
  return { id: result.rows[0]!.id };
}
async function slotRow(client: PoolClient, school: string, id: string): Promise<SlotRow> {
  const result = await client.query<SlotRow>(`SELECT sl.*,c.name AS class_name,h.display_name AS host_name
    FROM core.appointment_slots sl JOIN core.classes c ON c.school_id=sl.school_id AND c.id=sl.class_id
    JOIN core.memberships h ON h.school_id=sl.school_id AND h.user_id=sl.host_id WHERE sl.school_id=$1 AND sl.id=$2`, [school, id]);
  if (!result.rows[0]) throw invisible();
  return result.rows[0];
}
async function slotView(client: PoolClient, school: string, id: string, identity: Identity): Promise<AppointmentSlotView> {
  const sl = await slotRow(client, school, id);
  const check = await client.query('SELECT id FROM core.appointment_slots WHERE school_id=$1 AND id=$2', [school, id]);
  if (!check.rowCount) throw invisible();
  return { id: sl.id, schoolId: sl.school_id, classId: sl.class_id, className: sl.class_name, hostId: sl.host_id, hostName: sl.host_name,
    startsAt: sl.starts_at.toISOString(), endsAt: sl.ends_at.toISOString(), capacity: sl.capacity, status: sl.status,
    version: sl.version, canCancel: sl.status === 'open' && sl.host_id === identity.userId };
}
async function appointmentRow(client: PoolClient, school: string, id: string): Promise<AppointmentRow> {
  const result = await client.query<AppointmentRow>(`SELECT a.*,ctx.* FROM core.appointments a
    CROSS JOIN LATERAL core.collaboration_appointment_context(a.school_id,a.id) ctx WHERE a.school_id=$1 AND a.id=$2`, [school, id]);
  if (!result.rows[0]) throw invisible();
  return result.rows[0];
}
async function appointmentView(client: PoolClient, school: string, id: string, identity: Identity): Promise<AppointmentView> {
  const a = await appointmentRow(client, school, id);
  const entryRows = await client.query<EntryRow>(`SELECT * FROM core.collaboration_entries WHERE school_id=$1 AND appointment_id=$2
    ORDER BY version,id LIMIT $3`, [school, id, collaborationPolicy.maxEntries + 1]);
  const actionRows = await client.query<ActionRow>(`SELECT * FROM core.collaboration_actions WHERE school_id=$1 AND appointment_id=$2
    ORDER BY created_at,id LIMIT $3`, [school, id, collaborationPolicy.maxActions + 1]);
  const entries: CollaborationEntry[] = entryRows.rows.slice(0, collaborationPolicy.maxEntries).map(e => ({ id: e.id, kind: e.kind, text: e.text,
    source: e.source, occurredAt: iso(e.occurred_at), outcome: e.outcome, authorId: e.author_id, createdAt: e.created_at.toISOString(), version: e.version }));
  const actions: CollaborationAction[] = actionRows.rows.slice(0, collaborationPolicy.maxActions).map(action => ({ id: action.id, description: action.description,
    ownerId: action.owner_id, dueAt: action.due_at.toISOString(), successCriterion: action.success_criterion, status: action.status,
    responseNote: action.response_note, respondedAt: iso(action.responded_at), supersedesId: action.supersedes_id,
    proposedBy: action.proposed_by, createdAt: action.created_at.toISOString() }));
  const replaced = new Set(actions.flatMap(action => action.supersedesId ? [action.supersedesId] : []));
  const currentActions = actions.filter(action => !replaced.has(action.id));
  const pending = currentActions.filter(action => action.status === 'proposed');
  const confirmed = a.status === 'confirmed';
  const historyTruncated = entryRows.rows.length > collaborationPolicy.maxEntries || actionRows.rows.length > collaborationPolicy.maxActions;
  const ready = !historyTruncated && entries.some(e => e.kind === 'fact') && currentActions.length > 0 && pending.length === 0;
  const adjustment = [...entries].reverse().find(e => e.kind === 'appeal' || (e.kind === 'review' && e.outcome === 'adjust'));
  const needsAdjustment = adjustment !== undefined && !actions.some(action => Date.parse(action.createdAt) > Date.parse(adjustment.createdAt));
  let nextAction: AppointmentView['nextAction'] = 'meet_and_record';
  if (a.status === 'cancelled') nextAction = 'cancelled';
  else if (a.status === 'completed') nextAction = 'closed';
  else if (pending.some(action => action.ownerId === identity.userId)) nextAction = 'confirm_own_action';
  else if (needsAdjustment) nextAction = 'adjust_plan';
  else if (ready) nextAction = 'review_actions';
  const current = await client.query('SELECT id FROM core.appointments WHERE school_id=$1 AND id=$2', [school, id]);
  if (!current.rowCount) throw invisible();
  return { id: a.id, schoolId: a.school_id, slotId: a.slot_id, studentId: a.student_id, studentName: a.student_name,
    classId: a.class_id, className: a.class_name, hostId: a.host_id, hostName: a.host_name, guardianId: a.guardian_id, guardianName: a.guardian_name,
    startsAt: a.starts_at.toISOString(), endsAt: a.ends_at.toISOString(), topic: a.topic, channel: a.channel, status: a.status, version: a.version,
    nextAction, canCancel: confirmed, canWrite: confirmed, canReview: confirmed && a.host_id === identity.userId && ready && entries.length < collaborationPolicy.maxEntries,
    canAppeal: a.status === 'completed' && a.guardian_id === identity.userId && entries.length < collaborationPolicy.maxEntries,
    actions, entries, historyTruncated, createdAt: a.created_at.toISOString() };
}

export async function getCollaborationPolicy(school: string, identity: Identity): Promise<typeof collaborationPolicy> {
  return transaction(school, identity, async () => collaborationPolicy);
}
export async function listAppointmentSlots(school: string, identity: Identity, raw: unknown): Promise<AppointmentSlotList> {
  const paging = pagination.parse(raw);
  return transaction(school, identity, async client => {
    if (paging.cursor) await slotRow(client, school, paging.cursor);
    const rows = await client.query<{ id: string }>(`SELECT id FROM core.appointment_slots WHERE school_id=$1
      AND ($2::uuid IS NULL OR id>$2::uuid) ORDER BY id LIMIT $3`, [school, paging.cursor ?? null, paging.limit + 1]);
    const page = rows.rows.slice(0, paging.limit);
    const items: AppointmentSlotView[] = [];
    for (const item of page) items.push(await slotView(client, school, item.id, identity));
    return { items, nextCursor: rows.rows.length > paging.limit ? page[page.length - 1]!.id : null };
  });
}
export async function getAppointmentSlot(school: string, id: string, identity: Identity): Promise<AppointmentSlotView> {
  uuid.parse(id);
  return transaction(school, identity, client => slotView(client, school, id, identity));
}
export async function createAppointmentSlot(school: string, identity: Identity, raw: unknown, key: string | undefined, requestId: string): Promise<AppointmentSlotView> {
  const input = appointmentSlotSchema.parse(raw);
  return transaction(school, identity, async (client, role) => {
    if (role !== 'teacher') throw invisible();
    const eligible = await client.query('SELECT 1 WHERE core.teaches($1,$2)', [school, input.classId]);
    if (!eligible.rowCount) throw invisible();
    const result = await idempotent(client, school, identity, 'POST /appointment-slots', key, input,
      () => command(client, school, 'create_slot', null, null, input, requestId));
    return slotView(client, school, result.id!, identity);
  });
}
export async function cancelAppointmentSlot(school: string, id: string, identity: Identity, raw: unknown, key: string | undefined, requestId: string): Promise<AppointmentSlotView> {
  uuid.parse(id);
  const input = expectedSchema.parse(raw);
  return transaction(school, identity, async client => {
    const slot = await slotRow(client, school, id);
    if (slot.host_id !== identity.userId) throw invisible();
    const result = await idempotent(client, school, identity, `POST /appointment-slots/${id}/cancel`, key, input,
      () => command(client, school, 'cancel_slot', id, input.expectedVersion, input, requestId));
    return slotView(client, school, result.id!, identity);
  });
}
export async function listAppointments(school: string, identity: Identity, raw: unknown): Promise<AppointmentList> {
  const paging = pagination.parse(raw);
  return transaction(school, identity, async client => {
    if (paging.cursor) await appointmentRow(client, school, paging.cursor);
    const rows = await client.query<{ id: string }>(`SELECT id FROM core.appointments WHERE school_id=$1
      AND ($2::uuid IS NULL OR id>$2::uuid) ORDER BY id LIMIT $3`, [school, paging.cursor ?? null, paging.limit + 1]);
    const page = rows.rows.slice(0, paging.limit);
    const items: AppointmentView[] = [];
    for (const item of page) items.push(await appointmentView(client, school, item.id, identity));
    return { items, nextCursor: rows.rows.length > paging.limit ? page[page.length - 1]!.id : null };
  });
}
export async function getAppointment(school: string, id: string, identity: Identity): Promise<AppointmentView> {
  uuid.parse(id);
  return transaction(school, identity, client => appointmentView(client, school, id, identity));
}
export async function createAppointment(school: string, identity: Identity, raw: unknown, key: string | undefined, requestId: string): Promise<AppointmentView> {
  const input = appointmentSchema.parse(raw);
  return transaction(school, identity, async (client, role) => {
    if (role !== 'guardian') throw invisible();
    const slot = await slotRow(client, school, input.slotId);
    const eligible = await client.query(`SELECT 1 FROM core.students WHERE school_id=$1 AND id=$2 AND class_id=$3
      AND active AND core.linked(school_id,id,core.actor())`, [school, input.studentId, slot.class_id]);
    if (!eligible.rowCount) throw invisible();
    const result = await idempotent(client, school, identity, 'POST /appointments', key, input,
      () => command(client, school, 'book', input.slotId, input.expectedVersion, input, requestId));
    return appointmentView(client, school, result.id!, identity);
  });
}

export type AppointmentTransition = 'cancel' | 'entries' | 'actions' | 'respond' | 'review' | 'appeal';
export async function transitionAppointment(school: string, id: string, identity: Identity, operation: AppointmentTransition, raw: unknown,
  key: string | undefined, requestId: string, actionId?: string): Promise<AppointmentView> {
  uuid.parse(id);
  const schema = { cancel: expectedSchema, entries: collaborationEntrySchema, actions: collaborationActionSchema,
    respond: collaborationResponseSchema, review: collaborationReviewSchema, appeal: collaborationAppealSchema }[operation];
  const input = schema.parse(raw);
  if (operation === 'respond') uuid.parse(actionId);
  const op: Operation = operation === 'entries' ? 'entry' : operation === 'actions' ? 'action' : operation;
  const path = operation === 'respond' ? `actions/${actionId}/respond` : operation;
  return transaction(school, identity, async client => {
    const appointment = await appointmentRow(client, school, id);
    if ((operation === 'review' && appointment.host_id !== identity.userId)
      || (operation === 'appeal' && appointment.guardian_id !== identity.userId)) throw invisible();
    if (operation === 'respond') {
      const action = await client.query<{ owner_id: string }>(`SELECT owner_id FROM core.collaboration_actions
        WHERE school_id=$1 AND appointment_id=$2 AND id=$3`, [school, id, actionId]);
      if (!action.rows[0] || action.rows[0].owner_id !== identity.userId) throw invisible();
    }
    const result = await idempotent(client, school, identity, `POST /appointments/${id}/${path}`, key, input,
      () => command(client, school, op, id, input.expectedVersion, operation === 'respond' ? { ...input, actionId } : input, requestId));
    return appointmentView(client, school, result.id!, identity);
  });
}
