import { z } from 'zod';

// 同意记录与业务回执分开：已读、签收、参加都不等于同意
export type ProcessingActivityStatus = 'active' | 'retired';

export interface ProcessingActivityView {
  id: string;
  schoolId: string;
  code: string;
  purpose: string;
  lawfulBasis: string;
  dataCategories: string[];
  noticeVersion: string;
  scope: string;
  ownerId: string;
  ownerName: string;
  status: ProcessingActivityStatus;
  createdAt: string;
  version: number;
  canRetire: boolean;
}

export interface ProcessingActivityList {
  items: ProcessingActivityView[];
  nextCursor: string | null;
}

export interface ProcessingActivityInput {
  code: string;
  purpose: string;
  lawfulBasis: string;
  dataCategories: string[];
  noticeVersion: string;
  scope: string;
  ownerId?: string;
}

export interface ConsentRecordView {
  id: string;
  schoolId: string;
  guardianId: string;
  processingCode: string;
  purpose: string;
  noticeVersion: string;
  grantedAt: string;
  withdrawnAt: string | null;
  version: number;
}

export interface ConsentRecordList {
  items: ConsentRecordView[];
  nextCursor: string | null;
}

export interface ConsentRecordInput {
  processingCode: string;
  purpose: string;
  noticeVersion: string;
  grantedAt?: string;
}

export interface RetentionPolicyVersionView {
  id: string;
  retentionDays: number;
  basis: string;
  notes: string | null;
  version: number;
  createdAt: string;
}

export interface RetentionPolicyView {
  id: string;
  schoolId: string;
  dataCategory: string;
  retentionDays: number;
  basis: string;
  notes: string | null;
  version: number;
  createdAt: string;
  /** 重复提交只追加新版本，不覆盖旧值，按时间从早到晚排列 */
  history: RetentionPolicyVersionView[];
}

export interface RetentionPolicyList {
  items: RetentionPolicyView[];
}

export interface RetentionPolicyInput {
  dataCategory: string;
  retentionDays: number;
  basis: string;
  notes?: string;
}

const uuid = z.string().uuid();
const boundedText = (max: number, min = 1) => z.string().trim().min(min).max(max).refine(value => !value.includes('\u0000'));

export const privacyLedgerPolicy = {
  version: 'synthetic-privacy-ledger-v1',
  synthetic: true,
  timezone: 'Asia/Shanghai',
  maxCodeLength: 60,
  maxPurposeLength: 500,
  maxLawfulBasisLength: 200,
  maxDataCategories: 12,
  maxDataCategoryLength: 60,
  maxNoticeVersionLength: 60,
  maxScopeLength: 300,
  maxConsentPurposeLength: 200,
  minRetentionDays: 30,
  maxRetentionDays: 3650,
  maxRetentionBasisLength: 300,
  maxNotesLength: 500,
  statuses: ['active', 'retired'],
  notice: '台账、同意记录与保留策略仅登记并展示：本模块不自动删除任何数据，也不声称数据已删除；不替代正式同意流程，业务回执（已读、签收、参加）不等于同意。撤回只记录撤回时间，不抹除同意历史。',
} as const;

export const processingActivityCreateSchema = z.object({
  code: boundedText(privacyLedgerPolicy.maxCodeLength),
  purpose: boundedText(privacyLedgerPolicy.maxPurposeLength),
  lawfulBasis: boundedText(privacyLedgerPolicy.maxLawfulBasisLength),
  dataCategories: z.array(boundedText(privacyLedgerPolicy.maxDataCategoryLength))
    .min(1).max(privacyLedgerPolicy.maxDataCategories),
  noticeVersion: boundedText(privacyLedgerPolicy.maxNoticeVersionLength),
  scope: boundedText(privacyLedgerPolicy.maxScopeLength),
  ownerId: uuid.optional(),
}).strict();

export const consentRecordCreateSchema = z.object({
  processingCode: boundedText(privacyLedgerPolicy.maxCodeLength),
  purpose: boundedText(privacyLedgerPolicy.maxConsentPurposeLength),
  noticeVersion: boundedText(privacyLedgerPolicy.maxNoticeVersionLength),
  grantedAt: z.string().datetime({ offset: true }).optional(),
}).strict();

export const retentionPolicyCreateSchema = z.object({
  dataCategory: boundedText(privacyLedgerPolicy.maxDataCategoryLength),
  retentionDays: z.number().int().min(privacyLedgerPolicy.minRetentionDays).max(privacyLedgerPolicy.maxRetentionDays),
  basis: boundedText(privacyLedgerPolicy.maxRetentionBasisLength),
  notes: boundedText(privacyLedgerPolicy.maxNotesLength).optional(),
}).strict();

export const privacyLedgerEvents = [
  'ledger.activity_recorded',
  'ledger.consent_granted',
  'ledger.consent_withdrawn',
  'ledger.retention_defined',
] as const;

export const privacyLedgerApi = {
  activities: 'GET|POST /v1/schools/:schoolId/processing-activities',
  retire: 'POST /v1/schools/:schoolId/processing-activities/:id/retire',
  consents: 'GET|POST /v1/schools/:schoolId/consent-records',
  withdraw: 'POST /v1/schools/:schoolId/consent-records/:id/withdraw',
  retentionPolicies: 'GET|POST /v1/schools/:schoolId/retention-policies',
} as const;