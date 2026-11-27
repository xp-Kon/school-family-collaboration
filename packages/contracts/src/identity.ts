import { z } from 'zod';
import type { Capability, Role, Stage } from './index.js';

export type GuardianInvitationDisputeState = 'open' | 'approved' | 'rejected';

export interface GuardianInvitationDisputeView {
  id: string;
  schoolId: string;
  invitationId: string;
  studentName: string;
  raisedByName: string;
  reason: string;
  state: GuardianInvitationDisputeState;
  decisionNote: string | null;
  reviewedByName: string | null;
  reviewedAt: string | null;
  createdAt: string;
  version: number;
}

export interface GuardianInvitationDisputeList {
  items: GuardianInvitationDisputeView[];
}

export const guardianInvitationDisputeRaiseSchema = z.object({
  reason: z.string().trim().min(1).max(1000),
}).strict();

export const guardianInvitationDisputeResolveSchema = z.object({
  expectedVersion: z.number().int().min(1).max(2147483646),
  approve: z.boolean(),
  note: z.string().trim().min(1).max(500).optional(),
}).strict();

export const guardianInvitationDisputePolicy = {
  states: [
    { state: 'open', label: '待学校管理员复核' },
    { state: 'approved', label: '复核通过' },
    { state: 'rejected', label: '复核未通过' },
  ],
  oneDisputePerInvitation: true,
  notice: '教师核验未通过后，受邀家长可提出一次争议，由学校管理员复核；复核通过会恢复并核验该监护关系。',
} as const;

export interface AdminGradeScopeView {
  id: string;
  stage: Stage;
  grade: number;
  active: boolean;
}

export interface AdminMemberView {
  userId: string;
  displayName: string;
  role: Role;
  capability: Capability;
  active: boolean;
  revokedAt: string | null;
  version: number;
  gradeScopes: AdminGradeScopeView[];
}

export interface AdminOverview {
  classes: { id: string; name: string; stage: Stage; grade: number }[];
  members: AdminMemberView[];
}

export const adminMemberActionSchema = z.object({
  expectedVersion: z.number().int().min(1).max(2147483646),
  reason: z.string().trim().min(1).max(500),
}).strict();

export const adminGradeAssignmentSchema = z.object({
  stage: z.enum(['primary', 'junior', 'senior']),
  grade: z.number().int().min(1).max(6),
}).strict().refine(value => value.stage === 'primary' ? value.grade <= 6 : value.grade <= 3, {
  message: '学段与年级不匹配',
});

export interface StudentSelfView {
  student: { id: string; name: string; classId: string; className: string; stage: Stage; grade: number };
  guardians: { displayName: string; verified: boolean; active: boolean }[];
}

export const identityAdminEvents = [
  'identity.member_deactivated', 'identity.member_reactivated',
  'identity.grade_assigned', 'identity.grade_unassigned',
] as const;

export const identityAdminApi = {
  overview: 'GET /v1/schools/:schoolId/admin/overview',
  deactivate: 'POST /v1/schools/:schoolId/admin/members/:userId/deactivate',
  reactivate: 'POST /v1/schools/:schoolId/admin/members/:userId/reactivate',
  assignGrade: 'POST /v1/schools/:schoolId/admin/members/:userId/grade-assignments',
  removeGrade: 'POST /v1/schools/:schoolId/admin/members/:userId/grade-assignments/remove',
  disputes: 'GET /v1/schools/:schoolId/guardian-invitations/disputes',
  resolveDispute: 'POST /v1/schools/:schoolId/admin/guardian-invitation-disputes/:id/resolve',
  studentSelf: 'GET /v1/schools/:schoolId/student-self',
} as const;

export const identityPolicy = {
  version: 'synthetic-identity-v1',
  synthetic: true,
  accountDeactivation: '学校管理员只能停用本校成员资格；账号在没有任何其他学校有效成员资格时一并停用并清除会话。停用不删除业务历史。',
  gradeScope: '年级负责人按学段与年级获得该年级班级及学生的教师级权限，跨年级与跨校不可见。',
  invitationDispute: '受邀家长在教师核验未通过后可提出一次争议，由学校管理员复核；复核通过会恢复并核验关系。',
  dualIdentity: '同一账号可以同时具备教师与监护人资格：有核验监护关系的教师可切换到家长视角，有任教关系的家长可切换到教师视角；切换只影响当前界面与请求身份，不改变原有权限、不复制数据。',
  crossSchoolTransfer: '不做跨校自动转学或数据搬迁。转学由新学校重新建立学籍与监护关系，原学校按保留要求保存历史与审计。',
  attachments: '本轮不引入附件存储；后续启用对象存储时使用校隔离前缀、短时签名链接与大小/类型限制。',
  deletionRetention: '停用与删除申请不直接抹除已发生的业务与审计记录；按隐私台账保留依据逐项处理。',
  ai: '不接入外部模型或供应商；现有制度问答保持确定性检索，不自动作出处分、资助或定性决定。',
} as const;