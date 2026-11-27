import type { PoolClient } from 'pg';
import { adminGradeAssignmentSchema, adminMemberActionSchema, capabilityOf, guardianInvitationDisputeResolveSchema,
  type AdminGradeScopeView, type AdminOverview, type Capability, type GuardianInvitationDisputeList,
  type GuardianInvitationDisputeState, type GuardianInvitationDisputeView, type Role, type Stage,
  type StudentSelfView } from '../../../packages/contracts/src/index.js';
import { iso } from './d3-common.js';
import { idempotent, requireIdempotencyKey } from './notifications.js';
import { adminTransaction, conflict, invalid, invisible, schoolTransaction, uuid, type Identity } from './security.js';

interface DisputeRow {
  id: string; invitation_id: string; student_name: string; raised_by: string; raised_by_name: string;
  reason: string; state: GuardianInvitationDisputeState; reviewed_by: string | null; reviewed_by_name: string | null;
  reviewed_at: Date | null; decision_note: string | null; created_at: Date; version: number;
}

function sqlFailure(error: unknown): never {
  const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : '';
  if (code === '42501') throw invisible();
  if (['23505', '23P01', 'P0001', '40001', '40P01'].includes(code)) throw conflict();
  if (code.startsWith('22') || ['23502', '23503', '23514'].includes(code)) throw invalid();
  throw error;
}

async function adminRun<T>(school: string, identity: Identity, work: (client: PoolClient) => Promise<T>): Promise<T> {
  try { return await adminTransaction(school, identity, work); } catch (error) { return sqlFailure(error); }
}

async function memberRun<T>(school: string, identity: Identity,
  work: (client: PoolClient, capability: Capability) => Promise<T>): Promise<T> {
  try { return await schoolTransaction(school, identity, work); } catch (error) { return sqlFailure(error); }
}

export function disputeView(school: string, row: DisputeRow): GuardianInvitationDisputeView {
  return { id: row.id, schoolId: school, invitationId: row.invitation_id, studentName: row.student_name,
    raisedByName: row.raised_by_name, reason: row.reason, state: row.state, decisionNote: row.decision_note,
    reviewedByName: row.reviewed_by_name, reviewedAt: iso(row.reviewed_at),
    createdAt: row.created_at.toISOString(), version: row.version };
}

export async function invitationDispute(client: PoolClient, school: string, id: string): Promise<GuardianInvitationDisputeView> {
  const rows = await client.query<DisputeRow>('SELECT * FROM core.guardian_invitation_dispute_context($1,$2)', [school, id]);
  if (!rows.rows[0]) throw invisible();
  return disputeView(school, rows.rows[0]);
}

export async function adminOverview(school: string, identity: Identity): Promise<AdminOverview> {
  return adminRun(school, identity, async client => {
    const classes = await client.query<{ id: string; name: string; stage: Stage; grade: number }>(
      'SELECT id,name,stage,grade FROM core.classes WHERE school_id=$1 ORDER BY id', [school]);
    const members = await client.query<{ user_id: string; display_name: string; role: Role; active: boolean;
      revoked_at: Date | null; version: number }>(
      'SELECT user_id,display_name,role,active,revoked_at,version FROM core.memberships WHERE school_id=$1 ORDER BY display_name,user_id',
      [school]);
    const scopes = await client.query<{ id: string; user_id: string; stage: Stage; grade: number; active: boolean }>(
      'SELECT id,user_id,stage,grade,active FROM core.grade_assignments WHERE school_id=$1 ORDER BY stage,grade,id', [school]);
    const byUser = new Map<string, AdminGradeScopeView[]>();
    for (const scope of scopes.rows) {
      const list = byUser.get(scope.user_id) ?? [];
      list.push({ id: scope.id, stage: scope.stage, grade: scope.grade, active: scope.active });
      byUser.set(scope.user_id, list);
    }
    return {
      classes: classes.rows.map(row => ({ id: row.id, name: row.name, stage: row.stage, grade: row.grade })),
      members: members.rows.map(row => ({ userId: row.user_id, displayName: row.display_name, role: row.role,
        capability: capabilityOf(row.role), active: row.active, revokedAt: iso(row.revoked_at), version: row.version,
        gradeScopes: byUser.get(row.user_id) ?? [] })),
    };
  });
}

async function memberAction(school: string, userId: string, identity: Identity, raw: unknown, key: string | undefined,
  requestId: string, op: 'deactivate' | 'reactivate'): Promise<{ version: number }> {
  uuid.parse(userId);
  const input = adminMemberActionSchema.parse(raw);
  requireIdempotencyKey(key);
  return adminRun(school, identity, async client => idempotent<{ id?: string; version: number }>(client, school, identity,
    `POST /admin/members/${userId}/${op}`, key, input, async () => {
      const rows = await client.query<{ version: number }>(
        'SELECT core.member_admin_command($1,$2,$3,$4,$5::jsonb,$6,$7) AS version',
        [school, op, userId, input.expectedVersion, JSON.stringify({ reason: input.reason }), requestId,
          op === 'deactivate' ? 'identity.member_deactivated' : 'identity.member_reactivated']);
      return { version: rows.rows[0]!.version };
    }));
}

export async function deactivateMember(school: string, userId: string, identity: Identity, raw: unknown,
  key: string | undefined, requestId: string): Promise<{ version: number }> {
  return memberAction(school, userId, identity, raw, key, requestId, 'deactivate');
}

export async function reactivateMember(school: string, userId: string, identity: Identity, raw: unknown,
  key: string | undefined, requestId: string): Promise<{ version: number }> {
  return memberAction(school, userId, identity, raw, key, requestId, 'reactivate');
}

async function gradeAction(school: string, userId: string, identity: Identity, raw: unknown, key: string | undefined,
  requestId: string, op: 'assign' | 'remove'): Promise<{ id: string; active: boolean }> {
  uuid.parse(userId);
  const input = adminGradeAssignmentSchema.parse(raw);
  requireIdempotencyKey(key);
  return adminRun(school, identity, async client => idempotent(client, school, identity,
    `POST /admin/members/${userId}/grade-assignments${op === 'remove' ? '/remove' : ''}`, key, input, async () => {
      const rows = await client.query<{ id: string }>(
        'SELECT core.grade_assignment_command($1,$2,$3,$4,$5,$6,$7) AS id',
        [school, op, userId, input.stage, input.grade, requestId,
          op === 'assign' ? 'identity.grade_assigned' : 'identity.grade_unassigned']);
      return { id: rows.rows[0]!.id, active: op === 'assign' };
    }));
}

export async function assignGrade(school: string, userId: string, identity: Identity, raw: unknown,
  key: string | undefined, requestId: string): Promise<{ id: string; active: boolean }> {
  return gradeAction(school, userId, identity, raw, key, requestId, 'assign');
}

export async function removeGrade(school: string, userId: string, identity: Identity, raw: unknown,
  key: string | undefined, requestId: string): Promise<{ id: string; active: boolean }> {
  return gradeAction(school, userId, identity, raw, key, requestId, 'remove');
}

export async function listInvitationDisputes(school: string, identity: Identity): Promise<GuardianInvitationDisputeList> {
  return memberRun(school, identity, async client => {
    const rows = await client.query<DisputeRow>('SELECT * FROM core.guardian_invitation_dispute_context($1,NULL)', [school]);
    return { items: rows.rows.map(row => disputeView(school, row)) };
  });
}

export async function resolveInvitationDispute(school: string, id: string, identity: Identity, raw: unknown,
  key: string | undefined, requestId: string): Promise<GuardianInvitationDisputeView> {
  uuid.parse(id);
  const input = guardianInvitationDisputeResolveSchema.parse(raw);
  requireIdempotencyKey(key);
  return adminRun(school, identity, async client => {
    const result = await idempotent(client, school, identity, `POST /admin/guardian-invitation-disputes/${id}/resolve`,
      key, input, async () => {
        const rows = await client.query<{ id: string }>(
          'SELECT core.guardian_invitation_dispute_command($1,$2,$3,$4,$5::jsonb,$6,$7) AS id',
          [school, 'resolve', id, input.expectedVersion,
            JSON.stringify({ approve: input.approve, note: input.note ?? null }), requestId,
            'guardian.invitation_dispute_resolved']);
        return { id: rows.rows[0]!.id };
      });
    return invitationDispute(client, school, result.id!);
  });
}

export async function studentSelf(school: string, identity: Identity): Promise<StudentSelfView> {
  return memberRun(school, identity, async (client, capability) => {
    if (capability !== 'student') throw invisible();
    const rows = await client.query<{ student_id: string; student_name: string; class_id: string; class_name: string;
      stage: Stage; grade: number; guardians: StudentSelfView['guardians'] }>(
      'SELECT * FROM core.student_self_context($1)', [school]);
    const row = rows.rows[0];
    if (!row) throw invisible();
    return { student: { id: row.student_id, name: row.student_name, classId: row.class_id, className: row.class_name,
      stage: row.stage, grade: row.grade }, guardians: row.guardians };
  });
}