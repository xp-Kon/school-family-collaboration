import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import type { LeaveList, LeavePolicy, LeaveView } from '../../../packages/contracts/src/index.js';
import { ApiFailure, conflict, invisible, schoolTransaction, uuid, version, type Identity } from './security.js';
import { expectedSchema, idempotent, record } from './notifications.js';
import { boundedText, iso, pagination, studentAccess, timestamp } from './d3-common.js';

const POLICY = 'synthetic-leave-v1';
const leaveSchema = z.object({ studentId: uuid, startsAt: timestamp, endsAt: timestamp,
  category: z.enum(['personal', 'health', 'other']), reason: boundedText(2000) }).strict();
const decisionSchema = z.object({ expectedVersion: version, action: z.enum(['approve', 'reject']), note: boundedText(500) }).strict();
interface PolicyRow { version: string; term_starts_at: Date; term_ends_at: Date; standard_max_hours: number; extended_max_hours: number }
interface LeaveRow {
  id: string; school_id: string; student_id: string; class_id: string; applicant_id: string;
  starts_at: Date; ends_at: Date; status: LeaveView['status']; version: number; policy_version: string;
  review_tier: LeaveView['reviewTier']; submitted_at: Date | null; decided_at: Date | null; decided_by: string | null;
  decision_note: string | null; created_at: Date; updated_at: Date;
}
async function policyRow(client: PoolClient, school: string, policyVersion: string): Promise<PolicyRow> {
  const result = await client.query<PolicyRow>('SELECT * FROM core.leave_policies WHERE school_id=$1 AND version=$2', [school, policyVersion]);
  if (!result.rows[0]) throw invisible();
  return result.rows[0];
}
function checkInterval(policy: PolicyRow, startsAt: Date, endsAt: Date): 'standard' | 'extended' {
  const hours = (endsAt.getTime() - startsAt.getTime()) / 3600000;
  if (hours <= 0 || startsAt < policy.term_starts_at || endsAt > policy.term_ends_at || hours > policy.extended_max_hours) {
    throw new ApiFailure('LEAVE_POLICY_RANGE', '请假时间超出可审批学期或审批范围，请人工联系任教教师；开始时间须早于结束时间', 400);
  }
  return hours > policy.standard_max_hours ? 'extended' : 'standard';
}
async function leaveRow(client: PoolClient, school: string, id: string): Promise<LeaveRow> {
  const result = await client.query<LeaveRow>('SELECT * FROM core.leave_requests WHERE school_id=$1 AND id=$2', [school, id]);
  if (!result.rows[0]) throw invisible();
  return result.rows[0];
}
async function leaveView(client: PoolClient, school: string, id: string): Promise<LeaveView> {
  const r = await leaveRow(client, school, id);
  const names = await client.query(`SELECT s.name AS student_name,core.leave_class_name($1,$3) AS class_name FROM core.students s
    WHERE s.school_id=$1 AND s.id=$2`, [school, r.student_id, id]);
  if (!names.rows[0]) throw invisible();
  const privateResult = await client.query('SELECT category,reason FROM core.leave_private_details WHERE school_id=$1 AND request_id=$2', [school, id]);
  const permissions = await client.query('SELECT core.can_review_leave($1,$2) AS review,core.owns_leave($1,$2) AS applicant', [school, id]);
  const delivery = await client.query('SELECT status,attempts,last_error FROM core.leave_deliveries WHERE school_id=$1 AND request_id=$2 AND request_version=$3', [school, id, r.version]);
  const d = delivery.rows[0];
  return { id, schoolId: school, studentId: r.student_id, studentName: names.rows[0].student_name,
    classId: r.class_id, className: names.rows[0].class_name, applicantId: r.applicant_id,
    startsAt: r.starts_at.toISOString(), endsAt: r.ends_at.toISOString(), category: privateResult.rows[0]?.category ?? null,
    reason: privateResult.rows[0]?.reason ?? null, status: r.status, version: r.version, policyVersion: r.policy_version,
    reviewTier: r.review_tier, submittedAt: iso(r.submitted_at), decidedAt: iso(r.decided_at), decidedBy: r.decided_by,
    decisionNote: r.decision_note, createdAt: r.created_at.toISOString(), updatedAt: r.updated_at.toISOString(),
    canDecide: r.status === 'pending' && permissions.rows[0].review,
    canWithdraw: ['draft', 'pending', 'approved'].includes(r.status) && permissions.rows[0].applicant,
    delivery: d ? { status: d.status, attempts: d.attempts, lastError: d.last_error } : { status: 'not_requested', attempts: 0, lastError: null } };
}
export async function getLeavePolicy(school: string, identity: Identity): Promise<LeavePolicy> {
  return schoolTransaction(school, identity, async client => {
    const p = await policyRow(client, school, POLICY);
    const reviewers = await client.query(`SELECT DISTINCT p.user_id,m.display_name,p.tier FROM core.leave_policy_reviewers p
      JOIN core.memberships m ON m.school_id=p.school_id AND m.user_id=p.user_id
      WHERE p.school_id=$1 AND p.policy_version=$2 ORDER BY p.user_id`, [school, p.version]);
    return { version: p.version, synthetic: true, timezone: 'Asia/Shanghai', termStartsAt: p.term_starts_at.toISOString(),
      termEndsAt: p.term_ends_at.toISOString(), standardMaxHours: p.standard_max_hours, extendedMaxHours: p.extended_max_hours,
      approvers: reviewers.rows.map(r => ({ userId: r.user_id, displayName: r.display_name, tier: r.tier })),
      explanation: '72 小时内由本班标准或扩展审批人处理，超过 72 小时须由扩展审批人处理；超过 720 小时或跨学期请人工联系。' };
  });
}
export async function listLeaves(school: string, identity: Identity, raw: unknown): Promise<LeaveList> {
  const paging = pagination.parse(raw);
  return schoolTransaction(school, identity, async client => {
    if (paging.cursor) await leaveRow(client, school, paging.cursor);
    const result = await client.query<{ id: string }>(`SELECT id FROM core.leave_requests WHERE school_id=$1
      AND ($2::uuid IS NULL OR id>$2) ORDER BY id LIMIT $3`, [school, paging.cursor ?? null, paging.limit + 1]);
    const page = result.rows.slice(0, paging.limit);
    const items: LeaveView[] = [];
    for (const r of page) items.push(await leaveView(client, school, r.id));
    return { items, nextCursor: result.rows.length > paging.limit ? page[page.length - 1]!.id : null };
  });
}
export async function getLeave(school: string, id: string, identity: Identity): Promise<LeaveView> {
  uuid.parse(id);
  return schoolTransaction(school, identity, client => leaveView(client, school, id));
}
async function appendHistory(client: PoolClient, school: string, identity: Identity, id: string, v: number,
  action: 'created' | 'submitted' | 'approved' | 'rejected' | 'withdrawn', requestId: string): Promise<void> {
  await client.query('INSERT INTO core.leave_history(school_id,request_id,version,action,actor_id) VALUES ($1,$2,$3,$4,$5)', [school, id, v, action, identity.userId]);
  if (action !== 'created') await client.query('INSERT INTO core.leave_deliveries(school_id,request_id,request_version) VALUES ($1,$2,$3)', [school, id, v]);
  await record(client, school, identity, `leave.${action}`, id, v, requestId);
}
export async function createLeave(school: string, identity: Identity, raw: unknown, key: string | undefined, requestId: string): Promise<LeaveView> {
  const input = leaveSchema.parse(raw);
  return schoolTransaction(school, identity, async (client, role) => {
    if (role !== 'guardian') throw invisible();
    const student = await studentAccess(client, school, input.studentId, false);
    const p = await policyRow(client, school, POLICY);
    const tier = checkInterval(p, new Date(input.startsAt), new Date(input.endsAt));
    const result = await idempotent(client, school, identity, 'POST /leave-requests', key, input, async () => {
      const id = randomUUID();
      await client.query(`INSERT INTO core.leave_requests(school_id,id,student_id,class_id,applicant_id,starts_at,ends_at,policy_version,review_tier)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [school, id, input.studentId, student.class_id, identity.userId, input.startsAt, input.endsAt, p.version, tier]);
      await client.query('INSERT INTO core.leave_private_details(school_id,request_id,category,reason) VALUES ($1,$2,$3,$4)', [school, id, input.category, input.reason]);
      await appendHistory(client, school, identity, id, 1, 'created', requestId);
      return { id };
    });
    return leaveView(client, school, result.id!);
  });
}
export async function transitionLeave(school: string, id: string, identity: Identity, action: 'submit' | 'decisions' | 'withdraw', raw: unknown, key: string | undefined, requestId: string): Promise<LeaveView> {
  uuid.parse(id);
  const input = action === 'decisions' ? decisionSchema.parse(raw) : expectedSchema.parse(raw);
  return schoolTransaction(school, identity, async (client, role) => {
    const r = await leaveRow(client, school, id);
    if (action === 'decisions') {
      if (role !== 'teacher') throw invisible();
      const student = await studentAccess(client, school, r.student_id, true);
      if (student.class_id !== r.class_id) throw invisible();
      const permission = await client.query('SELECT core.can_review_leave($1,$2) AS allowed', [school, id]);
      if (!permission.rows[0].allowed) throw new ApiFailure('REVIEW_AUTHORITY', '当前审阅权限不足，请由具备延长审批权限的教师处理', 403);
    } else {
      if (role !== 'guardian' || identity.userId !== r.applicant_id) throw invisible();
      const student = await studentAccess(client, school, r.student_id, false);
      if (action === 'submit' && student.class_id !== r.class_id) throw invisible();
    }
    await idempotent(client, school, identity, `POST /leave-requests/${id}/${action}`, key, input, async () => {
      if (r.version !== input.expectedVersion) throw conflict();
      let history: 'submitted' | 'approved' | 'rejected' | 'withdrawn';
      if (action === 'submit') {
        if (r.status !== 'draft') throw conflict();
        checkInterval(await policyRow(client, school, r.policy_version), r.starts_at, r.ends_at);
        const overlap = await client.query('SELECT core.leave_overlaps($1,$2) AS overlap', [school, id]);
        if (overlap.rows[0].overlap) throw new ApiFailure('LEAVE_OVERLAP', '该学生已有时间重叠的待审批或已批准申请，请人工核实', 409);
        await client.query(`UPDATE core.leave_requests SET status='pending',submitted_at=clock_timestamp(),version=version+1,updated_at=clock_timestamp() WHERE school_id=$1 AND id=$2`, [school, id]);
        history = 'submitted';
      } else if (action === 'decisions') {
        if (r.status !== 'pending') throw conflict();
        const decision = decisionSchema.parse(input);
        history = decision.action === 'approve' ? 'approved' : 'rejected';
        await client.query(`UPDATE core.leave_requests SET status=$3,decided_at=clock_timestamp(),decided_by=$4,decision_note=$5,
          version=version+1,updated_at=clock_timestamp() WHERE school_id=$1 AND id=$2`, [school, id, history, identity.userId, decision.note]);
      } else {
        if (!['draft', 'pending', 'approved'].includes(r.status)) throw conflict();
        history = 'withdrawn';
        await client.query(`UPDATE core.leave_requests SET status='withdrawn',version=version+1,updated_at=clock_timestamp() WHERE school_id=$1 AND id=$2`, [school, id]);
      }
      await appendHistory(client, school, identity, id, r.version + 1, history, requestId);
      return { id };
    });
    return leaveView(client, school, id);
  });
}
