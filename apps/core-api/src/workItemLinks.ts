import type { PoolClient } from 'pg';
import { z } from 'zod';
import type { WorkItemLinks, WorkItemParticipant } from '../../../packages/contracts/src/index.js';
import { idempotent, requireIdempotencyKey } from './notifications.js';
import { invisible, schoolTransaction, uuid, version, type Identity } from './security.js';
import { mapSqlState } from './db-errors.js';

export interface WorkItemLinkOption { id: string; title: string }
export interface WorkItemLinkOptions {
  notices: WorkItemLinkOption[];
  leaveRequests: WorkItemLinkOption[];
  appointments: WorkItemLinkOption[];
  supportPlans: WorkItemLinkOption[];
}
export interface WorkItemLinksData {
  participants: WorkItemParticipant[];
  links: WorkItemLinks;
}
export interface WorkItemLinksView extends WorkItemLinksData { version: number }

const linkId = uuid.nullable();
const participantIds = z.array(uuid).max(10).refine(ids => new Set(ids).size === ids.length, '参与人不能重复');
export const workItemLinksUpdateSchema = z.object({
  expectedVersion: version,
  participantIds,
  noticeId: linkId,
  leaveRequestId: linkId,
  appointmentId: linkId,
  supportPlanId: linkId,
}).strict();
const linkOptionsSchema = z.object({ classId: uuid }).strict();
const linkContextSchema = z.object({
  participants: z.array(z.object({ memberId: uuid, displayName: z.string() })),
  notice_id: uuid.nullable(),
  leave_request_id: uuid.nullable(),
  appointment_id: uuid.nullable(),
  support_plan_id: uuid.nullable(),
});

async function withTenant<T>(school: string, identity: Identity,
  work: (client: PoolClient, role: 'teacher' | 'guardian') => Promise<T>): Promise<T> {
  try {
    return await schoolTransaction(school, identity, work);
  } catch (error) {
    return mapSqlState(error);
  }
}

export async function getWorkItemLinkOptions(school: string, identity: Identity, raw: unknown): Promise<WorkItemLinkOptions> {
  const input = linkOptionsSchema.parse(raw);
  return withTenant(school, identity, async (client, role) => {
    if (role !== 'teacher') throw invisible();
    const taught = await client.query('SELECT 1 WHERE core.teaches($1,$2)', [school, input.classId]);
    if (!taught.rowCount) throw invisible();
    const notices = await client.query<WorkItemLinkOption>(`SELECT id,title FROM core.notifications
      WHERE school_id=$1 AND class_id=$2 ORDER BY updated_at DESC,id LIMIT 50`, [school, input.classId]);
    const leaveRequests = await client.query<WorkItemLinkOption>(`SELECT l.id,
      st.name || ' · 请假 ' || to_char(l.starts_at AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD HH24:MI')
        || ' 至 ' || to_char(l.ends_at AT TIME ZONE 'Asia/Shanghai','MM-DD HH24:MI') AS title
      FROM core.leave_requests l
      JOIN core.students st ON st.school_id=l.school_id AND st.id=l.student_id
      WHERE l.school_id=$1 AND l.class_id=$2 AND l.status<>'draft'
      ORDER BY l.starts_at DESC,l.id LIMIT 50`, [school, input.classId]);
    const appointments = await client.query<WorkItemLinkOption>(`SELECT a.id,
      st.name || ' · ' || left(a.topic,80) AS title
      FROM core.appointments a
      JOIN core.appointment_slots sl ON sl.school_id=a.school_id AND sl.id=a.slot_id
      JOIN core.students st ON st.school_id=a.school_id AND st.id=a.student_id
      WHERE a.school_id=$1 AND sl.class_id=$2 AND a.status<>'cancelled'
      ORDER BY sl.starts_at DESC,a.id LIMIT 50`, [school, input.classId]);
    const supportPlans = await client.query<WorkItemLinkOption>(`SELECT sp.id,
      st.name || ' · ' || left(sp.goal,80) AS title
      FROM core.support_plans sp
      JOIN core.students st ON st.school_id=sp.school_id AND st.id=sp.student_id
      WHERE sp.school_id=$1 AND st.class_id=$2 AND st.active AND sp.status='active'
      ORDER BY sp.updated_at DESC,sp.id LIMIT 50`, [school, input.classId]);
    return { notices: notices.rows, leaveRequests: leaveRequests.rows,
      appointments: appointments.rows, supportPlans: supportPlans.rows };
  });
}

export async function workItemLinksData(client: PoolClient, school: string, id: string): Promise<WorkItemLinksData> {
  const result = await client.query<{ participants: unknown; notice_id: unknown; leave_request_id: unknown;
    appointment_id: unknown; support_plan_id: unknown }>(
    'SELECT participants,notice_id,leave_request_id,appointment_id,support_plan_id FROM core.work_item_links_context($1,$2)',
    [school, id]);
  if (!result.rows[0]) throw invisible();
  const row = linkContextSchema.parse(result.rows[0]);
  return { participants: row.participants,
    links: { noticeId: row.notice_id, leaveRequestId: row.leave_request_id,
      appointmentId: row.appointment_id, supportPlanId: row.support_plan_id } };
}

export async function workItemLinksVersion(client: PoolClient, school: string, id: string): Promise<number> {
  const result = await client.query<{ version: number }>('SELECT version FROM core.work_items WHERE school_id=$1 AND id=$2', [school, id]);
  if (!result.rows[0]) throw invisible();
  return result.rows[0].version;
}

export async function assertWorkItemLinks(client: PoolClient, school: string, classId: string, studentId: string | null,
  input: { noticeId?: string | null; leaveRequestId?: string | null; appointmentId?: string | null; supportPlanId?: string | null }): Promise<void> {
  if (input.noticeId) {
    const found = await client.query('SELECT 1 FROM core.notifications WHERE school_id=$1 AND id=$2 AND class_id=$3',
      [school, input.noticeId, classId]);
    if (!found.rowCount) throw invisible();
  }
  if (input.leaveRequestId) {
    const found = await client.query(`SELECT 1 FROM core.leave_requests WHERE school_id=$1 AND id=$2
      AND (class_id=$3 OR ($4::uuid IS NOT NULL AND student_id=$4::uuid))`, [school, input.leaveRequestId, classId, studentId]);
    if (!found.rowCount) throw invisible();
  }
  if (input.appointmentId) {
    const found = await client.query(`SELECT 1 FROM core.appointments a
      JOIN core.appointment_slots sl ON sl.school_id=a.school_id AND sl.id=a.slot_id
      WHERE a.school_id=$1 AND a.id=$2 AND (sl.class_id=$3 OR ($4::uuid IS NOT NULL AND a.student_id=$4::uuid))`,
      [school, input.appointmentId, classId, studentId]);
    if (!found.rowCount) throw invisible();
  }
  if (input.supportPlanId) {
    const found = await client.query(`SELECT 1 FROM core.support_plans sp
      JOIN core.students st ON st.school_id=sp.school_id AND st.id=sp.student_id
      WHERE sp.school_id=$1 AND sp.id=$2 AND st.active
        AND (st.class_id=$3 OR ($4::uuid IS NOT NULL AND sp.student_id=$4::uuid))`,
      [school, input.supportPlanId, classId, studentId]);
    if (!found.rowCount) throw invisible();
  }
}

export async function runWorkItemLinksCommand(client: PoolClient, school: string, id: string,
  expected: number, data: Record<string, unknown>, requestId: string): Promise<number> {
  const result = await client.query<{ version: number }>(
    'SELECT core.work_item_links_command($1,$2,$3,$4::jsonb,$5,$6) AS version',
    [school, id, expected, JSON.stringify(data), requestId, 'work_item.updated']);
  return result.rows[0]!.version;
}

export async function getWorkItemLinks(school: string, id: string, identity: Identity): Promise<WorkItemLinksData> {
  uuid.parse(id);
  return withTenant(school, identity, client => workItemLinksData(client, school, id));
}

export async function updateWorkItemLinks(school: string, id: string, identity: Identity, raw: unknown,
  key: string | undefined, requestId: string): Promise<WorkItemLinksView> {
  uuid.parse(id);
  return withTenant(school, identity, async (client, role) => {
    if (role !== 'teacher') throw invisible();
    const input = workItemLinksUpdateSchema.parse(raw);
    requireIdempotencyKey(key);
    await workItemLinksData(client, school, id);
    await idempotent(client, school, identity, `PUT /work-item-links/${id}`, key, input,
      () => runWorkItemLinksCommand(client, school, id, input.expectedVersion, input, requestId)
        .then(version => ({ id, version })));
    const current = await workItemLinksVersion(client, school, id);
    return { version: current, ...await workItemLinksData(client, school, id) };
  });
}