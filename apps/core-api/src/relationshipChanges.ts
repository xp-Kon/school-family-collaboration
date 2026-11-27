import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { relationshipChangeApi, relationshipChangePolicy, type AffectedClassScope, type PreviewScopeCount,
  type RelationshipChangeList, type RelationshipChangePreview, type RelationshipChangeView,
  type RelationshipChangeType, type WorkItemList, type WorkItemView } from '../../../packages/contracts/src/index.js';
import { boundedText, iso, pagination, timestamp } from './d3-common.js';
import { expectedSchema, idempotent, record, requireIdempotencyKey } from './notifications.js';
import { conflict, invalid, invisible, schoolTransaction, uuid, version, type Identity } from './security.js';
import { assertWorkItemLinks, runWorkItemLinksCommand, workItemLinksData } from './workItemLinks.js';
import { mapSqlState } from './db-errors.js';

const changeTimestamp = timestamp.refine(value => /(?:Z|[+-](?:[01]\d|2[0-3]):?[0-5]\d)$/.test(value));
const changeTypes = ['class_transfer', 'substitute_end', 'guardianship_change', 'teacher_departure'] as const;
const workItemKinds = ['general', 'attendance', 'leave', 'appointment', 'support', 'notice', 'relationship', 'privacy', 'aid', 'other'] as const;
const workItemVisibilities = ['class_staff', 'owner_only'] as const;
const participantIdsSchema = z.array(uuid).max(10).refine(ids => new Set(ids).size === ids.length, '参与人不能重复');
export const relationshipChangeSchema = z.object({
  changeType: z.enum(changeTypes),
  expectedVersion: version,
  effectiveAt: changeTimestamp,
  basis: boundedText(relationshipChangePolicy.maxBasisLength),
  subjectMemberId: uuid.optional(),
  studentId: uuid.optional(),
  sourceClassId: uuid.optional(),
  targetClassId: uuid.optional(),
  handoverMemberId: uuid.optional(),
}).strict().superRefine((input, ctx) => {
  const { changeType, subjectMemberId, studentId, sourceClassId, targetClassId, handoverMemberId } = input;
  const fail = (message: string) => ctx.addIssue({ code: 'custom', message });
  if (changeType === 'class_transfer') {
    if (subjectMemberId !== undefined || !studentId || sourceClassId !== undefined || !targetClassId || handoverMemberId !== undefined) fail('转班变更只能指定学生与转入班级');
  } else if (changeType === 'substitute_end') {
    if (!subjectMemberId || !sourceClassId || studentId !== undefined || targetClassId !== undefined || handoverMemberId !== undefined) fail('代课结束变更只能指定教师与班级');
  } else if (changeType === 'guardianship_change') {
    if (!subjectMemberId || !studentId || sourceClassId !== undefined || targetClassId !== undefined || handoverMemberId !== undefined) fail('监护关系变化只能指定监护人与学生');
  } else if (!subjectMemberId || studentId !== undefined || sourceClassId !== undefined || targetClassId !== undefined || handoverMemberId !== undefined) {
    fail('离职变更只能指定教师本人');
  }
});
export const handoverAssignSchema = z.object({ expectedVersion: version, memberId: uuid }).strict();
// 交接说明 btrim 后 1..500，先拦住
export const handoverCompleteSchema = z.object({ expectedVersion: version, note: boundedText(500) }).strict();
export const workItemSchema = z.object({ title: boundedText(relationshipChangePolicy.maxTitleLength), classId: uuid,
  nextAction: boundedText(relationshipChangePolicy.maxNextActionLength), dueAt: changeTimestamp.optional(),
  studentId: uuid.optional(), kind: z.enum(workItemKinds).optional(), visibility: z.enum(workItemVisibilities).optional(),
  ruleVersion: boundedText(60).optional(), evidenceRef: boundedText(500).optional(),
  participantIds: participantIdsSchema.optional(),
  noticeId: uuid.nullable().optional(), leaveRequestId: uuid.nullable().optional(),
  appointmentId: uuid.nullable().optional(), supportPlanId: uuid.nullable().optional() }).strict();
export const workItemUpdateSchema = z.object({ expectedVersion: version,
  title: boundedText(relationshipChangePolicy.maxTitleLength).optional(),
  nextAction: boundedText(relationshipChangePolicy.maxNextActionLength).optional(),
  dueAt: changeTimestamp.nullable().optional(),
  kind: z.enum(workItemKinds).optional(), visibility: z.enum(workItemVisibilities).optional(),
  ruleVersion: boundedText(60).optional(), evidenceRef: boundedText(500).nullable().optional(),
  participantIds: participantIdsSchema.optional(),
  noticeId: uuid.nullable().optional(), leaveRequestId: uuid.nullable().optional(),
  appointmentId: uuid.nullable().optional(), supportPlanId: uuid.nullable().optional() }).strict().superRefine((input, ctx) => {
  if (input.title === undefined && input.nextAction === undefined && input.dueAt === undefined
    && input.kind === undefined && input.visibility === undefined && input.ruleVersion === undefined
    && input.evidenceRef === undefined && input.participantIds === undefined
    && input.noticeId === undefined && input.leaveRequestId === undefined
    && input.appointmentId === undefined && input.supportPlanId === undefined) {
    ctx.addIssue({ code: 'custom', message: '至少需要修改标题、下一步、到期时间、类型、可见范围、规则版本、证据引用、参与人或业务关联中的一项' });
  }
});
export const workItemCloseSchema = z.object({ expectedVersion: version }).strict();
const previewSchema = z.object({ changeType: z.enum(changeTypes), subjectMemberId: uuid.optional(),
  studentId: uuid.optional(), sourceClassId: uuid.optional(), targetClassId: uuid.optional() }).strict()
  .superRefine((input, ctx) => {
    const fail = (message: string) => ctx.addIssue({ code: 'custom', message });
    if (input.changeType === 'class_transfer') {
      if (input.subjectMemberId !== undefined || !input.studentId) fail('转班预览需要指定学生');
    } else if (input.changeType === 'guardianship_change') {
      if (!input.subjectMemberId || !input.studentId) fail('监护关系变化预览需要指定监护人与学生');
    } else if (input.changeType === 'substitute_end') {
      if (!input.subjectMemberId || !input.sourceClassId) fail('代课结束预览需要指定教师与班级');
    } else if (!input.subjectMemberId) fail('离职预览需要指定教师');
  });
const previewResultSchema = z.object({
  changeType: z.enum(changeTypes),
  subjectMemberId: uuid.nullable(),
  studentId: uuid.nullable(),
  studentName: z.string().nullable(),
  affectedClasses: z.array(z.object({ classId: uuid, className: z.string(), publishedNotices: z.number().int().min(0),
    openWorkItems: z.number().int().min(0) })),
  participationScope: z.array(z.object({ label: z.string(), count: z.number().int().min(0) })),
  targetVersion: version,
}).strict();
const maxPreviewItems = 50;

interface ChangeRow {
  change_type: RelationshipChangeType; status: RelationshipChangeView['status']; handover_status: RelationshipChangeView['handoverStatus'];
  subject_member_id: string | null; subject_member_name: string | null; student_id: string | null; student_name: string | null;
  source_class_id: string | null; source_class_name: string | null; target_class_id: string | null; target_class_name: string | null;
  basis: string; effective_at: Date; handover_member_id: string | null; handover_member_name: string | null;
  handover_completed_at: Date | null; handover_note: string | null; transferred_items: number;
  created_by: string; created_by_name: string; created_at: Date; applied_at: Date | null; version: number;
}
interface WorkItemRow {
  title: string; owner_id: string; owner_name: string; student_id: string | null; student_name: string | null;
  class_id: string; class_name: string; state: WorkItemView['state']; next_action: string; due_at: Date | null;
  kind: WorkItemView['kind']; visibility: WorkItemView['visibility']; rule_version: string; evidence_ref: string | null;
  version: number; created_by: string; created_at: Date;
}
type Operation = 'create' | 'apply' | 'cancel' | 'assign_handover' | 'complete_handover';
const events: Record<Operation, string> = {
  create: 'relationship.change_created', apply: 'relationship.change_applied', cancel: 'relationship.change_cancelled',
  assign_handover: 'relationship.handover_assigned', complete_handover: 'relationship.handover_completed',
};

const transaction = <T>(school: string, identity: Identity,
  work: (client: PoolClient, role: 'teacher' | 'guardian') => Promise<T>): Promise<T> =>
  schoolTransaction(school, identity, work).catch(mapSqlState);
async function command(client: PoolClient, school: string, op: Operation, target: string | null, expected: number | null,
  data: unknown, requestId: string): Promise<{ id: string }> {
  const result = await client.query<{ id: string }>('SELECT core.relationship_command($1,$2,$3,$4,$5::jsonb,$6,$7) AS id',
    [school, op, target, expected, JSON.stringify(data), requestId, events[op]]);
  return { id: result.rows[0]!.id };
}
async function changeRow(client: PoolClient, school: string, id: string): Promise<ChangeRow> {
  const result = await client.query<ChangeRow>('SELECT * FROM core.relationship_change_context($1,$2)', [school, id]);
  if (!result.rows[0]) throw invisible();
  return result.rows[0];
}
// 视图拼完再读一次 RLS，权限中途变化就直接隐藏
async function changeStillVisible(client: PoolClient, school: string, id: string): Promise<void> {
  const check = await client.query('SELECT id FROM core.relationship_changes WHERE school_id=$1 AND id=$2', [school, id]);
  if (!check.rowCount) throw invisible();
}
async function changeView(client: PoolClient, school: string, id: string, identity: Identity): Promise<RelationshipChangeView> {
  const row = await changeRow(client, school, id);
  const pending = row.status === 'pending';
  const notSubject = row.subject_member_id !== identity.userId;
  const handoverOpen = row.handover_status === 'none' || row.handover_status === 'blocked';
  const view: RelationshipChangeView = {
    id, schoolId: school, changeType: row.change_type, status: row.status, handoverStatus: row.handover_status,
    subjectMemberId: row.subject_member_id, subjectMemberName: row.subject_member_name,
    studentId: row.student_id, studentName: row.student_name,
    sourceClassId: row.source_class_id, sourceClassName: row.source_class_name,
    targetClassId: row.target_class_id, targetClassName: row.target_class_name,
    basis: row.basis, effectiveAt: row.effective_at.toISOString(),
    handoverMemberId: row.handover_member_id, handoverMemberName: row.handover_member_name,
    handoverCompletedAt: iso(row.handover_completed_at), handoverNote: row.handover_note,
    transferredItems: row.transferred_items, createdBy: row.created_by, createdByName: row.created_by_name,
    createdAt: row.created_at.toISOString(), appliedAt: iso(row.applied_at), version: row.version,
    canApply: pending && notSubject,
    canCancel: pending && row.created_by === identity.userId,
    canAssignHandover: row.subject_member_id !== null && (pending || (row.status === 'effective' && handoverOpen)) && notSubject,
    canCompleteHandover: row.status === 'effective' && row.handover_status === 'assigned' && row.handover_member_id === identity.userId,
  };
  await changeStillVisible(client, school, id);
  return view;
}
async function workItemRow(client: PoolClient, school: string, id: string): Promise<WorkItemRow> {
  const result = await client.query<WorkItemRow>('SELECT * FROM core.work_item_context($1,$2)', [school, id]);
  if (!result.rows[0]) throw invisible();
  return result.rows[0];
}
async function workItemView(client: PoolClient, school: string, id: string, identity: Identity): Promise<WorkItemView> {
  const row = await workItemRow(client, school, id);
  const check = await client.query('SELECT id FROM core.work_items WHERE school_id=$1 AND id=$2', [school, id]);
  if (!check.rowCount) throw invisible();
  const teacher = await client.query("SELECT 1 WHERE core.valid_member($1,$2,'teacher')", [school, identity.userId]);
  const canManage = !!teacher.rowCount && (row.owner_id === identity.userId || row.created_by === identity.userId);
  const linked = await workItemLinksData(client, school, id);
  return { id, schoolId: school, title: row.title, ownerId: row.owner_id, ownerName: row.owner_name,
    studentId: row.student_id, studentName: row.student_name, classId: row.class_id, className: row.class_name,
    state: row.state, nextAction: row.next_action, dueAt: iso(row.due_at),
    kind: row.kind, visibility: row.visibility, ruleVersion: row.rule_version, evidenceRef: row.evidence_ref,
    participants: linked.participants, links: linked.links,
    version: row.version, createdBy: row.created_by, createdAt: row.created_at.toISOString(), canManage };
}

export async function getRelationshipChangePolicy(school: string, identity: Identity) {
  return transaction(school, identity, async (client, role) => {
    if (role !== 'teacher') throw invisible();
    const directory = await client.query<{ directory: unknown }>('SELECT core.relationship_change_directory($1) AS directory', [school]);
    const parsed = z.object({ classes: z.array(z.object({ id: uuid, name: z.string() })),
      teachers: z.array(z.object({ id: uuid, name: z.string() })) }).strict().parse(directory.rows[0]!.directory);
    const links = await client.query<{ guardian_id: string; guardian_name: string; student_id: string; student_name: string }>(`
      SELECT l.guardian_id,m.display_name AS guardian_name,l.student_id,st.name AS student_name
      FROM core.guardian_links l
      JOIN core.memberships m ON m.school_id=l.school_id AND m.user_id=l.guardian_id
      JOIN core.students st ON st.school_id=l.school_id AND st.id=l.student_id
      WHERE l.school_id=$1 AND core.linked(l.school_id,l.student_id,l.guardian_id) ORDER BY l.guardian_id,l.student_id`, [school]);
    return { ...relationshipChangePolicy,
      members: parsed.teachers.map(row => ({ id: row.id, displayName: row.name })),
      classes: parsed.classes,
      guardianships: links.rows.map(row => ({ guardianId: row.guardian_id, guardianName: row.guardian_name,
        studentId: row.student_id, studentName: row.student_name })) };
  });
}
export async function previewRelationshipChange(school: string, identity: Identity, raw: unknown): Promise<RelationshipChangePreview> {
  return transaction(school, identity, async (client, role) => {
    if (role !== 'teacher') throw invisible();
    const input = previewSchema.parse(raw);
    if (input.subjectMemberId === identity.userId) throw invalid();
    const result = await client.query<{ preview: unknown }>('SELECT core.relationship_change_preview($1,$2,$3,$4,$5,$6) AS preview',
      [school, input.changeType, input.subjectMemberId ?? null, input.studentId ?? null,
        input.sourceClassId ?? null, input.targetClassId ?? null]);
    const parsed = previewResultSchema.parse(result.rows[0]!.preview);
    const items = input.subjectMemberId
      ? await client.query<{ id: string; title: string; next_action: string; due_at: Date | null }>(`SELECT id,title,next_action,due_at
        FROM core.work_items WHERE school_id=$1 AND owner_id=$2 AND state='open' ORDER BY id LIMIT $3`,
        [school, input.subjectMemberId, maxPreviewItems + 1])
      : { rows: [] as { id: string; title: string; next_action: string; due_at: Date | null }[] };
    return { changeType: parsed.changeType, subjectMemberId: parsed.subjectMemberId, studentId: parsed.studentId,
      studentName: parsed.studentName, affectedClasses: parsed.affectedClasses as AffectedClassScope[],
      participationScope: parsed.participationScope as PreviewScopeCount[], targetVersion: parsed.targetVersion,
      subjectOpenWorkItems: items.rows.slice(0, maxPreviewItems).map(row => ({ id: row.id, title: row.title,
        nextAction: row.next_action, dueAt: iso(row.due_at) })),
      restrictedContentIncluded: false, note: '预览仅显示班级名称、未关闭事项标题与数量统计；通知正文、案件正文与家庭材料不包含在内。' };
  });
}
export async function listRelationshipChanges(school: string, identity: Identity, raw: unknown): Promise<RelationshipChangeList> {
  const paging = pagination.parse(raw);
  return transaction(school, identity, async client => {
    if (paging.cursor) await changeRow(client, school, paging.cursor);
    const rows = await client.query<{ id: string }>(`SELECT id FROM core.relationship_changes WHERE school_id=$1
      AND ($2::uuid IS NULL OR id>$2::uuid) ORDER BY id LIMIT $3`, [school, paging.cursor ?? null, paging.limit + 1]);
    const page = rows.rows.slice(0, paging.limit);
    const items: RelationshipChangeView[] = [];
    for (const item of page) items.push(await changeView(client, school, item.id, identity));
    return { items, nextCursor: rows.rows.length > paging.limit ? page[page.length - 1]!.id : null };
  });
}
export async function getRelationshipChange(school: string, id: string, identity: Identity): Promise<RelationshipChangeView> {
  uuid.parse(id);
  return transaction(school, identity, client => changeView(client, school, id, identity));
}
export async function createRelationshipChange(school: string, identity: Identity, raw: unknown, key: string | undefined,
  requestId: string): Promise<RelationshipChangeView> {
  return transaction(school, identity, async (client, role) => {
    if (role !== 'teacher') throw invisible();
    const input = relationshipChangeSchema.parse(raw);
    requireIdempotencyKey(key);
    const result = await idempotent(client, school, identity, 'POST /relationship-changes', key, input,
      () => command(client, school, 'create', null, null, input, requestId));
    return changeView(client, school, result.id!, identity);
  });
}
async function transition(school: string, id: string, identity: Identity, op: Operation, schema: z.ZodTypeAny,
  raw: unknown, key: string | undefined, requestId: string, suffix: string,
  guard: (row: ChangeRow, userId: string) => void): Promise<RelationshipChangeView> {
  uuid.parse(id);
  return transaction(school, identity, async (client, role) => {
    if (role !== 'teacher') throw invisible();
    const input = schema.parse(raw) as Record<string, unknown>;
    requireIdempotencyKey(key);
    // 重放也先鉴权
    const row = await changeRow(client, school, id);
    guard(row, identity.userId);
    const result = await idempotent(client, school, identity, `POST /relationship-changes/${id}/${suffix}`, key, input,
      () => command(client, school, op, id, version.parse(input.expectedVersion), input, requestId));
    return changeView(client, school, result.id!, identity);
  });
}
export function applyRelationshipChange(school: string, id: string, identity: Identity, raw: unknown,
  key: string | undefined, requestId: string): Promise<RelationshipChangeView> {
  return transition(school, id, identity, 'apply', expectedSchema, raw, key, requestId, 'apply',
    (row, userId) => { if (row.subject_member_id === userId) throw invisible(); });
}
export function cancelRelationshipChange(school: string, id: string, identity: Identity, raw: unknown,
  key: string | undefined, requestId: string): Promise<RelationshipChangeView> {
  return transition(school, id, identity, 'cancel', expectedSchema, raw, key, requestId, 'cancel',
    (row, userId) => { if (row.created_by !== userId) throw invisible(); });
}
export function assignHandover(school: string, id: string, identity: Identity, raw: unknown,
  key: string | undefined, requestId: string): Promise<RelationshipChangeView> {
  return transition(school, id, identity, 'assign_handover', handoverAssignSchema, raw, key, requestId, 'handover-assign',
    (row, userId) => { if (row.subject_member_id === null || row.subject_member_id === userId) throw invisible(); });
}
export function completeHandover(school: string, id: string, identity: Identity, raw: unknown,
  key: string | undefined, requestId: string): Promise<RelationshipChangeView> {
  return transition(school, id, identity, 'complete_handover', handoverCompleteSchema, raw, key, requestId, 'handover-complete',
    (row, userId) => { if (row.handover_member_id !== userId) throw invisible(); });
}
export async function listWorkItems(school: string, identity: Identity, raw: unknown): Promise<WorkItemList> {
  const paging = pagination.parse(raw);
  return transaction(school, identity, async client => {
    if (paging.cursor) await workItemRow(client, school, paging.cursor);
    const rows = await client.query<{ id: string }>(`SELECT id FROM core.work_items WHERE school_id=$1
      AND ($2::uuid IS NULL OR id>$2::uuid) ORDER BY id LIMIT $3`, [school, paging.cursor ?? null, paging.limit + 1]);
    const page = rows.rows.slice(0, paging.limit);
    const items: WorkItemView[] = [];
    for (const item of page) items.push(await workItemView(client, school, item.id, identity));
    return { items, nextCursor: rows.rows.length > paging.limit ? page[page.length - 1]!.id : null };
  });
}
export async function createWorkItem(school: string, identity: Identity, raw: unknown, key: string | undefined,
  requestId: string): Promise<WorkItemView> {
  return transaction(school, identity, async (client, role) => {
    if (role !== 'teacher') throw invisible();
    const input = workItemSchema.parse(raw);
    requireIdempotencyKey(key);
    const eligible = await client.query('SELECT 1 WHERE core.teaches($1,$2)', [school, input.classId]);
    if (!eligible.rowCount) throw invisible();
    if (input.studentId) {
      const student = await client.query('SELECT 1 FROM core.students WHERE school_id=$1 AND id=$2 AND active AND class_id=$3',
        [school, input.studentId, input.classId]);
      if (!student.rowCount) throw invisible();
    }
    await assertWorkItemLinks(client, school, input.classId, input.studentId ?? null, input);
    const result = await idempotent(client, school, identity, 'POST /work-items', key, input, async () => {
      const id = randomUUID();
      const columns = ['school_id', 'id', 'title', 'owner_id', 'student_id', 'class_id', 'next_action', 'due_at'];
      const values: unknown[] = [school, id, input.title, identity.userId, input.studentId ?? null,
        input.classId, input.nextAction, input.dueAt ?? null];
      if (input.kind !== undefined) { columns.push('kind'); values.push(input.kind); }
      if (input.visibility !== undefined) { columns.push('visibility'); values.push(input.visibility); }
      if (input.ruleVersion !== undefined) { columns.push('rule_version'); values.push(input.ruleVersion); }
      if (input.evidenceRef !== undefined) { columns.push('evidence_ref'); values.push(input.evidenceRef); }
      if (input.noticeId !== undefined) { columns.push('notice_id'); values.push(input.noticeId); }
      if (input.leaveRequestId !== undefined) { columns.push('leave_request_id'); values.push(input.leaveRequestId); }
      if (input.appointmentId !== undefined) { columns.push('appointment_id'); values.push(input.appointmentId); }
      if (input.supportPlanId !== undefined) { columns.push('support_plan_id'); values.push(input.supportPlanId); }
      columns.push('created_by'); values.push(identity.userId);
      await client.query(`INSERT INTO core.work_items(${columns.join(',')})
        VALUES (${values.map((_, index) => `$${index + 1}`).join(',')})`, values);
      await record(client, school, identity, 'work_item.created', id, 1, requestId);
      if (input.participantIds && input.participantIds.length) {
        await runWorkItemLinksCommand(client, school, id, 1, { participantIds: input.participantIds,
          noticeId: input.noticeId ?? null, leaveRequestId: input.leaveRequestId ?? null,
          appointmentId: input.appointmentId ?? null, supportPlanId: input.supportPlanId ?? null }, requestId);
      }
      return { id };
    });
    return workItemView(client, school, result.id!, identity);
  });
}

// 重放前重读负责人范围
async function workItemWrite(school: string, id: string, identity: Identity, raw: unknown, key: string | undefined,
  requestId: string, suffix: string, action: string, schema: z.ZodTypeAny,
  apply: (client: PoolClient, input: Record<string, unknown>) => Promise<{ version: number; audited?: boolean }>): Promise<WorkItemView> {
  uuid.parse(id);
  return transaction(school, identity, async (client, role) => {
    if (role !== 'teacher') throw invisible();
    const input = schema.parse(raw) as Record<string, unknown>;
    requireIdempotencyKey(key);
    const row = await workItemRow(client, school, id);
    if (row.owner_id !== identity.userId && row.created_by !== identity.userId) throw invisible();
    const result = await idempotent(client, school, identity, `POST /work-items/${id}/${suffix}`, key, input, async () => {
      const applied = await apply(client, input);
      if (!applied.audited) await record(client, school, identity, action, id, applied.version, requestId);
      return { id, version: applied.version };
    });
    return workItemView(client, school, result.id!, identity);
  });
}
async function writeWorkItem(client: PoolClient, school: string, id: string, sets: string[], params: unknown[], bump = true): Promise<number> {
  const result = await client.query<{ version: number }>(`UPDATE core.work_items SET ${sets.join(',')}${bump ? ',version=version+1' : ''}
    WHERE school_id=$1 AND id=$2 AND version=$3 AND state='open' RETURNING version`, params);
  if (!result.rows[0]) {
    const stored = await client.query('SELECT id FROM core.work_items WHERE school_id=$1 AND id=$2', [school, id]);
    if (!stored.rowCount) throw invisible();
    throw conflict();
  }
  return result.rows[0].version;
}
export function updateWorkItem(school: string, id: string, identity: Identity, raw: unknown, key: string | undefined,
  requestId: string): Promise<WorkItemView> {
  return workItemWrite(school, id, identity, raw, key, requestId, 'update', 'work_item.updated', workItemUpdateSchema,
    async (client, input) => {
      const sets: string[] = [];
      const params: unknown[] = [school, id, input.expectedVersion as number];
      if (input.title !== undefined) { params.push(input.title); sets.push(`title=$${params.length}`); }
      if (input.nextAction !== undefined) { params.push(input.nextAction); sets.push(`next_action=$${params.length}`); }
      if (input.dueAt !== undefined) { params.push(input.dueAt); sets.push(`due_at=$${params.length}`); }
      if (input.kind !== undefined) { params.push(input.kind); sets.push(`kind=$${params.length}`); }
      if (input.visibility !== undefined) { params.push(input.visibility); sets.push(`visibility=$${params.length}`); }
      if (input.ruleVersion !== undefined) { params.push(input.ruleVersion); sets.push(`rule_version=$${params.length}`); }
      if (input.evidenceRef !== undefined) { params.push(input.evidenceRef); sets.push(`evidence_ref=$${params.length}`); }
      const linkKeys = ['participantIds', 'noticeId', 'leaveRequestId', 'appointmentId', 'supportPlanId'] as const;
      const links: Record<string, unknown> = {};
      for (const field of linkKeys) if (input[field] !== undefined) links[field] = input[field];
      const hasLinks = Object.keys(links).length > 0;
      let current = input.expectedVersion as number;
      if (sets.length) current = await writeWorkItem(client, school, id, sets, params, !hasLinks);
      if (!hasLinks) return { version: current };
      current = await runWorkItemLinksCommand(client, school, id, current, links, requestId);
      return { version: current, audited: true };
    });
}
export function closeWorkItem(school: string, id: string, identity: Identity, raw: unknown, key: string | undefined,
  requestId: string): Promise<WorkItemView> {
  return workItemWrite(school, id, identity, raw, key, requestId, 'close', 'work_item.closed', workItemCloseSchema,
    async (client, input) => ({ version: await writeWorkItem(client, school, id, ["state='closed'"], [school, id, input.expectedVersion as number]) }));
}
