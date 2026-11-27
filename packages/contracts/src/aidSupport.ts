import { z } from 'zod';

// 材料只登记已声明/缺失，不收附件；家庭情况只对申请人和处理教师可见
const uuid = z.string().uuid();
const version = z.number().int().min(1).max(2147483646);
const boundedText = (max: number, min = 1) => z.string().trim().min(min).max(max).refine(value => !value.includes('\u0000'));

export const aidCategories = ['meal', 'transport', 'materials', 'activity_fee', 'other'] as const;
export type AidCategory = typeof aidCategories[number];
export type AidStatus = 'submitted' | 'reviewing' | 'needs_supplement' | 'approved' | 'declined' | 'appealed';
export type AidChecklistState = 'declared' | 'missing';

export interface AidChecklistItem {
  item: string;
  state: AidChecklistState;
  note: string | null;
}

/** 列表只带元数据，不含家庭详情 */
export interface AidApplicationSummary {
  id: string;
  schoolId: string;
  studentId: string;
  studentName: string;
  applicantId: string;
  applicantName: string;
  category: AidCategory;
  summary: string;
  status: AidStatus;
  hasDetails: boolean;
  handledByName: string | null;
  handledAt: string | null;
  outcomeReason: string | null;
  remedyChannel: string | null;
  createdAt: string;
  version: number;
  canProcess: boolean;
}

/** 其他教师只拿到 null，不返回详情与备注 */
export interface AidApplicationView extends Omit<AidApplicationSummary, 'hasDetails'> {
  details: string | null;
  detailsVisible: boolean;
  checklist: AidChecklistItem[];
  reviewNote: string | null;
  supplementNote: string | null;
  /** 处理教师结案后写入，此后记录不再变更 */
  appealResolvedAt: string | null;
}

export interface AidApplicationList {
  items: AidApplicationSummary[];
  nextCursor: string | null;
}

export interface AidSubmitInput {
  studentId: string;
  category: AidCategory;
  summary: string;
  details?: string;
  checklist: { item: string; state: AidChecklistState; note?: string }[];
}

export const aidChecklistItemSchema = z.object({
  item: boundedText(120),
  state: z.enum(['declared', 'missing']),
  note: boundedText(200).optional(),
}).strict();

export const aidSubmitSchema = z.object({
  studentId: uuid,
  category: z.enum(aidCategories),
  summary: boundedText(300),
  details: boundedText(1000).optional(),
  checklist: z.array(aidChecklistItemSchema).min(1).max(10),
}).strict().superRefine((input, ctx) => {
  const items = input.checklist.map(item => item.item);
  if (new Set(items).size !== items.length) ctx.addIssue({ code: 'custom', message: '材料项不得重复' });
});

export const aidReviewSchema = z.object({ expectedVersion: version, note: boundedText(1000).optional() }).strict();
export const aidSupplementSchema = z.object({ expectedVersion: version, note: boundedText(1000) }).strict();
export const aidDecisionSchema = z.object({
  expectedVersion: version,
  action: z.enum(['approve', 'decline']),
  reason: boundedText(1000),
  remedy: boundedText(200).optional(),
}).strict().superRefine((input, ctx) => {
  if (input.action === 'decline' && input.remedy === undefined) ctx.addIssue({ code: 'custom', message: '拒绝必须附救济渠道' });
  if (input.action === 'approve' && input.remedy !== undefined) ctx.addIssue({ code: 'custom', message: '通过决定不携带救济渠道' });
});
export const aidAppealSchema = z.object({ expectedVersion: version, reason: boundedText(1000) }).strict();
/** 补正就地覆盖，仍受同样的长度上限约束 */
export const aidSupplementResponseSchema = z.object({
  expectedVersion: version,
  summary: boundedText(300),
  details: boundedText(1000).optional(),
  checklist: z.array(aidChecklistItemSchema).min(1).max(10),
}).strict().superRefine((input, ctx) => {
  const items = input.checklist.map(item => item.item);
  if (new Set(items).size !== items.length) ctx.addIssue({ code: 'custom', message: '材料项不得重复' });
});
/** 结案规则与首次决定一致 */
export const aidAppealResolutionSchema = z.object({
  expectedVersion: version,
  action: z.enum(['approve', 'decline']),
  reason: boundedText(1000),
  remedy: boundedText(200).optional(),
}).strict().superRefine((input, ctx) => {
  if (input.action === 'decline' && input.remedy === undefined) ctx.addIssue({ code: 'custom', message: '驳回申诉必须附救济渠道' });
  if (input.action === 'approve' && input.remedy !== undefined) ctx.addIssue({ code: 'custom', message: '通过决定不携带救济渠道' });
});

export interface AidReviewInput { expectedVersion: number; note?: string }
export interface AidSupplementInput { expectedVersion: number; note: string }
export interface AidDecisionInput { expectedVersion: number; action: 'approve' | 'decline'; reason: string; remedy?: string }
export interface AidAppealInput { expectedVersion: number; reason: string }
export interface AidSupplementResponseInput {
  expectedVersion: number;
  summary: string;
  details?: string;
  checklist: { item: string; state: AidChecklistState; note?: string }[];
}
export interface AidAppealResolutionInput { expectedVersion: number; action: 'approve' | 'decline'; reason: string; remedy?: string }

export const aidCategoryLabels: Record<AidCategory, string> = {
  meal: '餐费支持',
  transport: '交通支持',
  materials: '学习材料支持',
  activity_fee: '活动费用支持',
  other: '其他必要支持',
};

export const aidStatusLabels: Record<AidStatus, string> = {
  submitted: '已提交待处理',
  reviewing: '审核中',
  needs_supplement: '待补正材料',
  approved: '已通过',
  declined: '未通过',
  appealed: '已申诉',
};

export const aidSupportPolicy = {
  version: 'synthetic-aid-support-v1',
  synthetic: true,
  timezone: 'Asia/Shanghai',
  maxSummaryLength: 300,
  maxDetailsLength: 1000,
  maxChecklistItems: 10,
  maxItemLength: 120,
  maxItemNoteLength: 200,
  maxNoteLength: 1000,
  maxReasonLength: 1000,
  maxRemedyLength: 200,
  categories: [
    { category: 'meal', label: '餐费支持' },
    { category: 'transport', label: '交通支持' },
    { category: 'materials', label: '学习材料支持' },
    { category: 'activity_fee', label: '活动费用支持' },
    { category: 'other', label: '其他必要支持' },
  ],
  notice: '仅登记已声明或缺失的材料项，不收附件；家庭困难说明只对申请人与处理教师可见，不公示；拒绝须附理由与救济渠道，结果可申诉。',
} as const;

/** 事件载荷只带标识、状态和版本，不带家庭文本 */
export const aidEvents = [
  'aid.submitted', 'aid.review_started', 'aid.supplement_required', 'aid.supplement_submitted',
  'aid.decided', 'aid.appealed', 'aid.appeal_resolved',
] as const;
export type AidEvent = typeof aidEvents[number];

export const aidSupportApi = {
  applications: 'GET /v1/schools/:schoolId/aid-applications',
  application: 'GET /v1/schools/:schoolId/aid-applications/:id',
  submit: 'POST /v1/schools/:schoolId/aid-applications',
  review: 'POST /v1/schools/:schoolId/aid-applications/:id/review',
  supplement: 'POST /v1/schools/:schoolId/aid-applications/:id/supplement',
  supplementResponse: 'POST /v1/schools/:schoolId/aid-applications/:id/supplement-response',
  decide: 'POST /v1/schools/:schoolId/aid-applications/:id/decide',
  appeal: 'POST /v1/schools/:schoolId/aid-applications/:id/appeal',
  appealResolution: 'POST /v1/schools/:schoolId/aid-applications/:id/appeal-resolution',
} as const;