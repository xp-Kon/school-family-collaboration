export const protectedActorKeys = ['student-a', 'student-b', 'protector-a', 'protector-a2', 'protector-reader-a', 'protector-b'] as const;
export type ProtectedActorKey = typeof protectedActorKeys[number];
export type ProtectedRole = 'student' | 'protector';
export interface ProtectedSession {
  actor: { id: string; displayName: string; role: ProtectedRole };
  schoolId: string;
  schoolName: string;
  studentId: string | null;
  csrfToken: string;
  canReceive: boolean;
  canManageAccess: boolean;
}
export interface ProtectedActorOption { key: ProtectedActorKey; displayName: string; role: ProtectedRole; schoolName: string }
export interface ProtectedPolicy {
  version: 'synthetic-protection-v1';
  synthetic: true;
  confidentialityNotice: string;
  availabilityNotice: string;
  emergencyGuidance: string;
  staff: { id: string; displayName: string; canReceive: boolean }[];
  involvedPeople: { id: string; displayName: string }[];
}
// 面向使用者的文案；帮助页面不能出现测试措辞
export const protectedPolicyCopy = {
  confidentialityNotice: '这是保密求助，不是完全匿名，也不保证绝对保密。仅获个案授权的保护人员可查看正文；被涉及人员被排除。身份仅在保护响应必要时经记录理由查看。请勿填写真实姓名、联系方式或其他可识别信息。',
  availabilityNotice: '本服务非全天值守，不保证有人即时处理。等待接收不代表已处理；人员不可用或授权到期会显示无法值守。',
  emergencyGuidance: '如有即时危险，不要等待平台回复；请立即联系当地紧急服务或可信任的现场成年人。',
} as const;
export type ProtectedCaseStatus = 'waiting' | 'received' | 'in_progress' | 'review_pending' | 'closed' | 'appealed';
export type ProtectedNextAction = 'await_staff' | 'review_statement' | 'follow_up' | 'review_outcome' | 'consider_appeal' | 'closed';
export type ProtectedEntryKind = 'statement' | 'observation' | 'protection_action' | 'referral' | 'receipt' | 'review' | 'decision' | 'response' | 'appeal';
export interface ProtectedCaseInput {
  statement: string;
  involvedActorIds: string[];
  noticeVersion: 'synthetic-protection-v1';
  acknowledged: true;
}
export interface ProtectedEntry {
  id: string;
  kind: ProtectedEntryKind;
  text: string;
  createdAt: string;
  authorId: string;
}
export interface ProtectedAccessGrant {
  id: string;
  actorId: string;
  displayName: string;
  permission: 'read' | 'write';
  purpose: 'case_support';
  expiresAt: string;
  revokedAt: string | null;
  version: number;
}
export interface ProtectedCaseView {
  id: string;
  schoolId: string;
  version: number;
  status: ProtectedCaseStatus;
  nextAction: ProtectedNextAction;
  statement: string;
  submittedAt: string;
  updatedAt: string;
  receivedAt: string | null;
  owner: { id: string; displayName: string } | null;
  staffing: 'waiting' | 'assigned' | 'unavailable';
  entries: ProtectedEntry[];
  historyTruncated: boolean;
  canWrite: boolean;
  canManageAccess: boolean;
  canReadIdentity: boolean;
  accessGrants: ProtectedAccessGrant[];
}
export interface ProtectedCaseList { items: ProtectedCaseView[]; nextCursor: string | null }
export interface ProtectedQueue { items: { id: string; version: number; submittedAt: string; staffing: 'waiting' | 'unavailable' }[]; nextCursor: string | null }
export interface ProtectedEntryInput {
  expectedVersion: number;
  kind: Exclude<ProtectedEntryKind, 'statement' | 'appeal'>;
  text: string;
}
export interface ProtectedStatementInput { expectedVersion: number; text: string }
export interface ProtectedTransitionInput { expectedVersion: number; status: 'in_progress' | 'review_pending' | 'closed' }
export interface ProtectedGrantInput { expectedVersion: number; granteeId: string; permission: 'read' | 'write'; expiresAt: string }
export interface ProtectedIdentityInput { expectedVersion: number; purpose: 'safeguarding_response'; reason: string }
export interface ProtectedIdentityView { studentId: string; displayName: string }
export interface ProtectedTransferInput { expectedVersion: number; staffId: string }
export interface ProtectedTransferResult { id: string; version: number; status: 'transferred' }

export const protectedSeedIds = {
  studentActorA: '60000000-0000-4000-8000-000000000001',
  studentActorB: '60000000-0000-4000-8000-000000000002',
  protectorA: '60000000-0000-4000-8000-000000000003',
  protectorA2: '60000000-0000-4000-8000-000000000004',
  readerA: '60000000-0000-4000-8000-000000000005',
  protectorB: '60000000-0000-4000-8000-000000000006',
  teacherA: '40000000-0000-4000-8000-000000000001',
  guardianA: '40000000-0000-4000-8000-000000000002',
} as const;

export const protectedContract = {
  prefix: '/protected/v1',
  cookie: { name: 'stsf_protected_session', path: '/protected/v1' },
  database: { name: 'stsf_protected', runtimeRole: 'stsf_protected_app', schema: 'protection' },
  policyVersion: 'synthetic-protection-v1',
  maxStatementLength: 4000,
  maxEntryLength: 2000,
  maxIdentityReasonLength: 300,
  maxGrantHours: 24,
  routes: [
    'GET /demo/actors -> {actors:ProtectedActorOption[]}',
    'POST /demo/login {actorKey:ProtectedActorKey} -> ProtectedSession',
    'GET /session -> ProtectedSession',
    'POST /logout {} -> {ok:true}',
    'GET /schools/:schoolId/policy -> ProtectedPolicy',
    'GET /schools/:schoolId/cases?limit=20&cursor=... -> ProtectedCaseList',
    'POST /schools/:schoolId/cases ProtectedCaseInput -> ProtectedCaseView',
    'GET /schools/:schoolId/cases/:id -> ProtectedCaseView',
    'GET /schools/:schoolId/intake-queue?limit=20&cursor=... -> ProtectedQueue',
    'POST /schools/:schoolId/cases/:id/claim {expectedVersion} -> ProtectedCaseView',
    'POST /schools/:schoolId/cases/:id/statements ProtectedStatementInput -> ProtectedCaseView',
    'POST /schools/:schoolId/cases/:id/entries ProtectedEntryInput -> ProtectedCaseView',
    'POST /schools/:schoolId/cases/:id/transitions ProtectedTransitionInput -> ProtectedCaseView',
    'POST /schools/:schoolId/cases/:id/appeals ProtectedStatementInput -> ProtectedCaseView',
    'POST /schools/:schoolId/cases/:id/access-grants ProtectedGrantInput -> ProtectedCaseView',
    'POST /schools/:schoolId/cases/:id/access-grants/:grantId/revoke {expectedVersion} -> ProtectedCaseView',
    'POST /schools/:schoolId/cases/:id/identity-access ProtectedIdentityInput -> ProtectedIdentityView',
    'POST /schools/:schoolId/cases/:id/handover ProtectedTransferInput -> ProtectedTransferResult',
  ],
  boundaries: [
    'Synthetic D4 protection slice only, not the complete D4 stage or P0 acceptance.',
    'No real identities, real staffing promise, AI, attachments, external notification or Core projection.',
    'Private database, credentials, process, session and audit; Core/Worker receive no protected credentials.',
    'Student sees own statement, additional statements, explicit responses and appeals, never staff investigation entries or grants.',
    'Queue is metadata-only for current designated receivers, excludes involved actors; receiving explicitly creates an expiring case-purpose grant.',
    'All involved actors are explicitly denied case, queue, identity, grant and handover access even when otherwise authorized.',
    'Staff require active membership, current case-purpose grant and no conflict; purposes derive from actions, not arbitrary request strings.',
    'Grant expiry/revocation, actor deactivation and handover are rechecked before reads, writes and idempotency replay.',
    'Private read audit failure rejects the read; business write, private audit and outbox are one transaction. No free text in audit/outbox/logs.',
    'Every POST except demo login requires exact Origin, session CSRF and Idempotency-Key; login still requires exact Origin.',
    'Idempotency stores references, not plaintext responses; version conflicts are explicit, no automatic conflict retry.',
    'Entries are append-only, newest 50 returned with historyTruncated; statement/observation/decision remain distinct.',
    'Lifecycle received -> in_progress -> review_pending -> closed; closed needs review plus student response, and referral needs recorded receipt.',
    'Student appeal reopens closed case as appealed; assigned staff may explicitly resume in_progress.',
    'No eligible receiver or expired/inactive owner means visible waiting/unavailable, never handled; emergency guidance bypasses platform workflow.',
    'Protected identities are a separate synthetic registry, not a production identity synchronization implementation.',
  ],
} as const;
