export type Role = 'teacher' | 'guardian' | 'student' | 'school_admin' | 'grade_lead' | 'health_worker' | 'parent_committee';
/** 页面与接口使用的可操作能力，由角色映射而来 */
export type Capability = 'teacher' | 'guardian' | 'health_worker' | 'student';
export type Stage = 'primary' | 'junior' | 'senior';
export type NoticeKind = 'information' | 'receipt' | 'action';
export type ResponseType = 'read' | 'received' | 'participation';
export type ResponseChannel = 'online' | 'phone' | 'paper';

export const roleLabels: Record<Role, string> = {
  teacher: '教师', guardian: '监护人', student: '学生', school_admin: '学校管理员',
  grade_lead: '年级负责人', health_worker: '校医与心理', parent_committee: '家委会',
};
export const stageLabels: Record<Stage, string> = { primary: '小学', junior: '初中', senior: '高中' };
const gradeNumbers = ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十', '十一', '十二'];
export const gradeLabel = (grade: number): string => `${gradeNumbers[grade - 1] ?? grade}年级`;
export const stageGradeLabel = (stage: Stage, grade: number): string => `${stageLabels[stage]}${gradeLabel(grade)}`;
export function capabilityOf(role: Role): Capability {
  if (role === 'teacher' || role === 'school_admin' || role === 'grade_lead') return 'teacher';
  if (role === 'guardian' || role === 'parent_committee') return 'guardian';
  if (role === 'health_worker') return 'health_worker';
  return 'student';
}

export interface GradeScope {
  id: string;
  stage: Stage;
  grade: number;
}

export interface Membership {
  schoolId: string;
  schoolName: string;
  role: Role;
  capability: Capability;
  capabilities: Capability[];
  classIds: string[];
  gradeScopes: GradeScope[];
}

export interface Session {
  user: { id: string; displayName: string };
  csrfToken: string;
  memberships: Membership[];
}

export interface DemoActor {
  key: string;
  displayName: string;
  role: Role;
  schoolName: string;
  schoolId: string;
}

export interface SchoolContext {
  classes: { id: string; name: string; stage: Stage; grade: number }[];
  students: { id: string; name: string; classId: string; className: string }[];
  relationships: {
    id: string;
    guardianName: string;
    studentId: string;
    studentName: string;
    version: number;
    active: boolean;
  }[];
  /** 列表被服务端上限截断时标记 */
  truncated?: { students: boolean; relationships: boolean };
}

export interface NotificationInput {
  title: string;
  body: string;
  kind: NoticeKind;
  classId: string;
  dueAt: string | null;
  reviewerId?: string | null;
}

export type NoticeReviewStatus = 'none' | 'pending' | 'approved' | 'rejected';

export interface NoticeReviewPolicy {
  version: string;
  synthetic: true;
  states: { status: NoticeReviewStatus; label: string }[];
  notice: string;
}

export const noticeReviewPolicy: NoticeReviewPolicy = {
  version: 'synthetic-notice-review-v1',
  synthetic: true,
  states: [
    { status: 'none', label: '未提交审核' },
    { status: 'pending', label: '待审核' },
    { status: 'approved', label: '审核通过' },
    { status: 'rejected', label: '审核驳回' },
  ],
  notice: '审核人须为同一班级的现任教师或学校管理员，且不能是通知作者本人；分配审核人后，草稿需经审核通过才能发布。审核只针对首次发布，不替代重大内容修改流程。',
};

export const noticeReviewEvents = [
  'notification.reviewer_assigned', 'notification.review_submitted',
  'notification.review_approved', 'notification.review_rejected',
] as const;

export const noticeReviewApi = {
  assign: 'POST /v1/schools/:schoolId/notifications/:id/reviewer',
  submit: 'POST /v1/schools/:schoolId/notifications/:id/review-submit',
  decide: 'POST /v1/schools/:schoolId/notifications/:id/review-decision',
} as const;

export interface Receipt {
  studentId: string;
  studentName: string;
  guardianId: string;
  guardianName: string;
  delivery: 'queued' | 'accepted' | 'suppressed';
  readAt: string | null;
  receivedAt: string | null;
  participation: 'yes' | 'no' | null;
  channel: ResponseChannel | null;
}

export interface NotificationView extends NotificationInput {
  id: string;
  schoolId: string;
  className: string;
  authorName: string;
  status: 'draft' | 'published' | 'withdrawn';
  hidden: boolean;
  reviewerId: string | null;
  reviewerName: string | null;
  reviewStatus: NoticeReviewStatus;
  reviewNote: string | null;
  reviewedByName: string | null;
  reviewedAt: string | null;
  canSubmitReview: boolean;
  canDecideReview: boolean;
  version: number;
  contentVersion: number;
  createdAt: string;
  updatedAt: string;
  recipients: Receipt[];
}

export interface NotificationList {
  items: NotificationView[];
  nextCursor: string | null;
}

export interface RecipientPreview {
  students: number;
  recipients: number;
  simulatedMessages: number;
}

export interface ResponseInput {
  expectedVersion: number;
  contentVersion: number;
  studentId: string;
  type: ResponseType;
  value?: 'yes' | 'no';
  channel: ResponseChannel;
  guardianId?: string;
}

export interface ApiError {
  code: string;
  message: string;
  requestId: string;
}

export type LeaveStatus = 'draft' | 'pending' | 'approved' | 'rejected' | 'withdrawn';
export type LeaveCategory = 'personal' | 'health' | 'other';
export type DeliveryStatus = 'not_requested' | 'queued' | 'accepted' | 'failed' | 'unknown' | 'suppressed';

export interface LeavePolicy {
  version: string;
  synthetic: true;
  timezone: 'Asia/Shanghai';
  termStartsAt: string;
  termEndsAt: string;
  standardMaxHours: number;
  extendedMaxHours: number;
  approvers: { userId: string; displayName: string; tier: 'standard' | 'extended' }[];
  explanation: string;
}

export interface LeaveInput {
  studentId: string;
  startsAt: string;
  endsAt: string;
  category: LeaveCategory;
  reason: string;
}

export interface LeaveView {
  id: string;
  schoolId: string;
  studentId: string;
  studentName: string;
  classId: string;
  className: string;
  applicantId: string;
  startsAt: string;
  endsAt: string;
  category: LeaveCategory | null;
  reason: string | null;
  status: LeaveStatus;
  version: number;
  policyVersion: string;
  reviewTier: 'standard' | 'extended';
  submittedAt: string | null;
  decidedAt: string | null;
  decidedBy: string | null;
  decisionNote: string | null;
  createdAt: string;
  updatedAt: string;
  canDecide: boolean;
  canWithdraw: boolean;
  delivery: { status: DeliveryStatus; attempts: number; lastError: 'simulated_failure' | 'simulated_timeout' | null };
}

export interface LeaveList {
  items: LeaveView[];
  nextCursor: string | null;
}

export interface LeaveDecisionInput {
  expectedVersion: number;
  action: 'approve' | 'reject';
  note: string;
}

export type AttendanceKind = 'arrived' | 'departed' | 'absent' | 'late' | 'missing_record';
export type AttendanceSlot = 'morning' | 'afternoon';

export interface AttendanceInput {
  studentId: string;
  slot: AttendanceSlot;
  kind: AttendanceKind;
  occurredAt: string;
  source: string;
  note: string;
}

export interface AttendanceEventInput {
  expectedVersion: number;
  kind: AttendanceKind;
  occurredAt: string;
  source: string;
  note: string;
}

export interface AttendanceCorrectionInput {
  attendanceId: string;
  expectedVersion: number;
  kind: AttendanceKind;
  reason: string;
  evidence: string;
}

export interface AttendanceRevision {
  id: string;
  version: number;
  action: 'record' | 'event' | 'correction';
  kind: AttendanceKind;
  occurredAt: string;
  recordedAt: string;
  recordedBy: string;
  source: string;
  note: string;
  reason: string | null;
  evidence: string | null;
}

export type AttendanceFollowupStatus = 'draft' | 'closed' | 'invalidated';

export interface AttendanceFollowupCloseInput {
  expectedVersion: number;
}

export interface AttendanceView {
  id: string;
  schoolId: string;
  studentId: string;
  studentName: string;
  classId: string;
  className: string;
  attendanceDate: string;
  slot: AttendanceSlot;
  kind: AttendanceKind;
  verification: 'pending' | 'verified';
  version: number;
  occurredAt: string;
  recordedAt: string;
  source: string;
  note: string;
  matchedLeaveId: string | null;
  workItem: { id: string; status: 'open' | 'resolved'; ownerId: string; ownerName: string; nextAction: string; version: number } | null;
  followup: { id: string; status: AttendanceFollowupStatus; attendanceVersion: number; version: number } | null;
  history: AttendanceRevision[];
  historyTruncated: boolean;
}

export interface AttendanceList {
  items: AttendanceView[];
  nextCursor: string | null;
}

export interface AttendanceSummary {
  classId: string;
  attendanceDate: string;
  timezone: 'Asia/Shanghai';
  counts: Record<AttendanceKind, number>;
  pending: number;
  total: number;
  calculatedAt: string;
}

export * from './protected.js';
export * from './controlledExports.js';
export * from './controlledImports.js';
export * from './collaboration.js';
export * from './relationshipChange.js';
export * from './privacyRights.js';
export * from './supportPlans.js';
export * from './contentReports.js';

export const demoActorKeys = ['teacher-a', 'guardian-a', 'guardian-a2', 'teacher-b', 'guardian-b', 'teacher-a2',
  'admin-a', 'admin-b', 'grade-lead-a', 'health-a', 'committee-a', 'student-a'] as const;
export const seedIds = {
  schoolA: '10000000-0000-4000-8000-000000000001',
  schoolB: '10000000-0000-4000-8000-000000000002',
  classA: '20000000-0000-4000-8000-000000000001',
  classAOther: '20000000-0000-4000-8000-000000000002',
  classB: '20000000-0000-4000-8000-000000000003',
  studentA: '30000000-0000-4000-8000-000000000001',
  studentA2: '30000000-0000-4000-8000-000000000002',
  studentAOther: '30000000-0000-4000-8000-000000000003',
  studentB: '30000000-0000-4000-8000-000000000004',
  studentAJunior: '30000000-0000-4000-8000-000000000005',
} as const;
export const demoActorProfiles: Record<(typeof demoActorKeys)[number], { schoolId: string; role: Role }> = {
  'teacher-a': { schoolId: seedIds.schoolA, role: 'teacher' },
  'guardian-a': { schoolId: seedIds.schoolA, role: 'guardian' },
  'guardian-a2': { schoolId: seedIds.schoolA, role: 'guardian' },
  'teacher-b': { schoolId: seedIds.schoolB, role: 'teacher' },
  'guardian-b': { schoolId: seedIds.schoolB, role: 'guardian' },
  'teacher-a2': { schoolId: seedIds.schoolA, role: 'teacher' },
  'admin-a': { schoolId: seedIds.schoolA, role: 'school_admin' },
  'admin-b': { schoolId: seedIds.schoolB, role: 'school_admin' },
  'grade-lead-a': { schoolId: seedIds.schoolA, role: 'grade_lead' },
  'health-a': { schoolId: seedIds.schoolA, role: 'health_worker' },
  'committee-a': { schoolId: seedIds.schoolA, role: 'parent_committee' },
  'student-a': { schoolId: seedIds.schoolA, role: 'student' },
};
export * from './guardianInvitations.js';
export * from './homework.js';
export * from './activities.js';
export * from './healthLife.js';
export * from './growthRecords.js';
export * from './richTextDocument.js';
export * from './richText.js';
export * from './homeworkGoals.js';
export * from './homeworkScores.js';
export * from './workload.js';
export * from './attachments.js';
export * from './notificationPreferences.js';
export * from './aidSupport.js';
export * from './governance.js';
export * from './assistant.js';
export * from './privacyLedger.js';
export * from './academic.js';
export * from './myToday.js';
export * from './noticeDiscussion.js';
export * from './schoolRoster.js';
export * from './identity.js';
export * from './studentWorkspace.js';
export * from './contentProtection.js';
export * from './retentionExecution.js';
export * from './integrations.js';
export * from './workloadInsights.js';
export * from './version.js';
