import { z } from 'zod';
import { richTextValue } from './richText.js';

// 观察与解释分开存，不打综合人格分；学校职责不得转给家庭；未确认的行动不算承诺
const uuid = z.string().uuid();
const version = z.number().int().min(1).max(2147483646);
const boundedText = (max: number, min = 1) => z.string().trim().min(min).max(max).refine(value => !value.includes('\u0000'));

export type SupportActionSource = 'school_duty' | 'family_voluntary' | 'student_initiated';
export type SupportActionStatus = 'proposed' | 'accepted' | 'declined';
export type SupportVerification = 'unverified' | 'verified';
export type SupportOutcome = 'no_improvement' | 'insufficient_information' | 'needs_adjustment' | 'effective_completed';
export type SupportPlanStatus = 'active' | 'closed';
export type SupportNextStep = 'confirm_own_action' | 'awaiting_responses' | 'continue_plan' | 'closed';

export interface SupportPlanInput {
  studentId: string;
  goal: string;
  studentParticipation: string;
  followsPlanId?: string;
}

export interface SupportActionInput {
  expectedVersion: number;
  source: SupportActionSource;
  description: string;
  ownerId: string;
  reviewAt: string;
  successCriterion: string;
  studentVoice?: string;
}

export interface SupportResponseInput {
  expectedVersion: number;
  decision: 'accept' | 'decline';
  note: string;
}

export interface SupportObservationInput {
  expectedVersion: number;
  text: string;
  source: string;
  occurredAt: string;
  verification: SupportVerification;
}

export interface SupportInterpretationInput {
  expectedVersion: number;
  text: string;
  basis: string;
  uncertainty: string;
  basisObservationIds?: string[];
}

export interface SupportReviewInput {
  expectedVersion: number;
  outcome: SupportOutcome;
  text: string;
}

export interface SupportActionView {
  id: string;
  source: SupportActionSource;
  description: string;
  ownerId: string;
  ownerName: string;
  ownerRole: 'teacher' | 'guardian';
  reviewAt: string;
  successCriterion: string;
  studentVoice: string | null;
  status: SupportActionStatus;
  responseNote: string | null;
  respondedAt: string | null;
  proposedBy: string;
  proposedByName: string;
  createdAt: string;
  canRespond: boolean;
}

export interface SupportObservationView {
  id: string;
  text: string;
  source: string;
  occurredAt: string;
  recordedAt: string;
  verification: SupportVerification;
  recordedBy: string;
  recordedByName: string;
  createdAt: string;
}

export interface SupportInterpretationView {
  id: string;
  text: string;
  authorId: string;
  authorName: string;
  basis: string;
  basisObservationIds: string[];
  uncertainty: string;
  createdAt: string;
}

export interface SupportReviewView {
  id: string;
  outcome: SupportOutcome;
  text: string;
  reviewerId: string;
  reviewerName: string;
  createdAt: string;
}

export interface SupportPlanSummary {
  id: string;
  schoolId: string;
  studentId: string;
  studentName: string;
  classId: string;
  className: string;
  ownerId: string;
  ownerName: string;
  goal: string;
  studentParticipation: string;
  status: SupportPlanStatus;
  followsPlanId: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface SupportPlanView extends SupportPlanSummary {
  nextStep: SupportNextStep;
  canPropose: boolean;
  canReview: boolean;
  /** 按当前授权算出的监护人参与人 */
  guardians: { id: string; name: string }[];
  actions: SupportActionView[];
  observations: SupportObservationView[];
  interpretations: SupportInterpretationView[];
  reviews: SupportReviewView[];
  historyTruncated: boolean;
}

export interface SupportPlanList {
  items: SupportPlanSummary[];
  nextCursor: string | null;
}

export const supportTimestamp = z.string().datetime({ offset: true }).refine(value =>
  Number.isFinite(Date.parse(value)) && /(?:Z|[+-](?:[01]\d|2[0-3]):?[0-5]\d)$/.test(value));

export const supportPlanCreateSchema = z.object({
  studentId: uuid,
  goal: richTextValue(500),
  studentParticipation: richTextValue(1000),
  followsPlanId: uuid.optional(),
}).strict();

export const supportActionSchema = z.object({
  expectedVersion: version,
  source: z.enum(['school_duty', 'family_voluntary', 'student_initiated']),
  description: richTextValue(1000),
  ownerId: uuid,
  reviewAt: supportTimestamp,
  successCriterion: boundedText(500),
  studentVoice: boundedText(1000).optional(),
}).strict().superRefine((input, ctx) => {
  if ((input.source === 'student_initiated') !== (input.studentVoice !== undefined)) {
    ctx.addIssue({ code: 'custom', message: '学生自发行动必须记录学生本人的适龄表达；其他来源不得代替学生陈述' });
  }
});

export const supportResponseSchema = z.object({
  expectedVersion: version,
  decision: z.enum(['accept', 'decline']),
  note: boundedText(1000, 0),
}).strict();

export const supportObservationSchema = z.object({
  expectedVersion: version,
  text: richTextValue(1000),
  source: boundedText(500),
  occurredAt: supportTimestamp,
  verification: z.enum(['unverified', 'verified']).default('unverified'),
}).strict();

export const supportInterpretationSchema = z.object({
  expectedVersion: version,
  text: richTextValue(1000),
  basis: boundedText(1000),
  uncertainty: boundedText(500),
  basisObservationIds: z.array(uuid).max(10).optional(),
}).strict();

export const supportReviewSchema = z.object({
  expectedVersion: version,
  outcome: z.enum(['no_improvement', 'insufficient_information', 'needs_adjustment', 'effective_completed']),
  text: richTextValue(1000),
}).strict();

export const supportPolicy = {
  version: 'synthetic-support-v1',
  synthetic: true,
  timezone: 'Asia/Shanghai',
  sources: ['school_duty', 'family_voluntary', 'student_initiated'],
  sourceNames: { school_duty: '学校职责', family_voluntary: '家庭自愿', student_initiated: '学生自发' },
  outcomes: ['no_improvement', 'insufficient_information', 'needs_adjustment', 'effective_completed'],
  outcomeNames: { no_improvement: '未改善', insufficient_information: '信息不足', needs_adjustment: '需调整', effective_completed: '已完成有效' },
  planStatusNames: { active: '进行中', closed: '已关闭' },
  actionStatusNames: { proposed: '待负责人确认', accepted: '已确认承诺', declined: '已拒绝' },
  verificationNames: { unverified: '待核实', verified: '已核实' },
  maxActions: 50,
  maxObservations: 50,
  maxInterpretations: 50,
  maxReviews: 20,
  maxGoalLength: 500,
  maxTextLength: 1000,
  maxCriterionLength: 500,
  maxSourceLength: 500,
  notice: '所有时间按学校当地时间（北京时间）。学校职责不得标为家庭自愿；未确认的行动不是承诺，由负责人本人接受或拒绝；观察与解释分开记录，不建立人格分或风险标签。',
} as const;

export const supportEvents = [
  'support.plan_created', 'support.action_proposed', 'support.action_responded',
  'support.observation_added', 'support.interpretation_added', 'support.reviewed',
] as const;

export const supportApi = {
  policy: 'GET /v1/schools/:schoolId/support-policy',
  plans: 'GET|POST /v1/schools/:schoolId/support-plans',
  plan: 'GET /v1/schools/:schoolId/support-plans/:id',
  actions: 'POST /v1/schools/:schoolId/support-plans/:id/actions',
  respond: 'POST /v1/schools/:schoolId/support-plans/:id/actions/:actionId/respond',
  observations: 'POST /v1/schools/:schoolId/support-plans/:id/observations',
  interpretations: 'POST /v1/schools/:schoolId/support-plans/:id/interpretations',
  reviews: 'POST /v1/schools/:schoolId/support-plans/:id/reviews',
} as const;
