import { z } from 'zod';

/** 邀请用一次性令牌，监护人凭令牌接受后还需教师复核才建立监护关系 */
export type GuardianInvitationState = 'pending' | 'accepted' | 'expired' | 'revoked';

export interface GuardianInvitationView {
  id: string;
  schoolId: string;
  studentId: string;
  studentName: string;
  invitedGuardianAccountId: string | null;
  state: GuardianInvitationState;
  expiresAt: string;
  acceptedAt: string | null;
  reviewedByName: string | null;
  reviewedAt: string | null;
  reviewApproved: boolean | null;
  reviewNote: string | null;
  linkVerified: boolean | null;
  createdAt: string;
  version: number;
  token?: string;
}

export interface GuardianInvitationList {
  items: GuardianInvitationView[];
  nextCursor: string | null;
}

export const guardianInvitationCreateSchema = z.object({
  studentId: z.string().uuid(),
  guardianAccountKey: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/).optional(),
}).strict();

export const guardianInvitationAcceptSchema = z.object({
  token: z.string().regex(/^[A-Za-z0-9._:-]{32,128}$/),
}).strict();

export const guardianInvitationReviewSchema = z.object({
  expectedVersion: z.number().int().min(1).max(2147483646),
  approve: z.boolean(),
  note: z.string().trim().min(1).max(500).optional(),
}).strict();

export const guardianInvitationPolicy = {
  version: 'synthetic-guardian-invitations-v1',
  synthetic: true,
  tokenTtlDays: 7,
  maxNoteLength: 500,
  states: [
    { state: 'pending', label: '待接受' },
    { state: 'accepted', label: '已接受，待核验' },
    { state: 'expired', label: '已过期' },
    { state: 'revoked', label: '已驳回' },
  ],
  notice: '邀请由任课教师发起，接受后仍需教师核验，核验通过前不产生已核验的亲子关系。',
} as const;

export const guardianInvitationEvents = [
  'guardian.invitation_created', 'guardian.invitation_accepted', 'guardian.invitation_reviewed',
] as const;

export const guardianInvitationDisputeEvents = [
  'guardian.invitation_disputed', 'guardian.invitation_dispute_resolved',
] as const;

export const guardianInvitationsApi = {
  create: 'POST /v1/schools/:schoolId/guardian-invitations',
  accept: 'POST /v1/schools/:schoolId/guardian-invitations/accept',
  review: 'POST /v1/schools/:schoolId/guardian-invitations/:id/review',
  list: 'GET /v1/schools/:schoolId/guardian-invitations',
  disputes: 'GET /v1/schools/:schoolId/guardian-invitations/disputes',
  raiseDispute: 'POST /v1/schools/:schoolId/guardian-invitations/:id/dispute',
} as const;
