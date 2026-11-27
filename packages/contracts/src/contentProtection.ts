import { z } from 'zod';

export type ContentProtectionState = 'pending' | 'overdue' | 'kept' | 'restored' | 'locked';

export interface ContentProtectionView {
  id: string;
  notificationId: string;
  noticeTitle: string;
  className: string;
  strikeCount: number;
  state: ContentProtectionState;
  dueAt: string;
  reviewedByName: string | null;
  reviewedAt: string | null;
  note: string | null;
  version: number;
  canReview: boolean;
}

export interface ContentProtectionList {
  items: ContentProtectionView[];
  policy: ContentProtectionPolicyView;
}

export interface ContentProtectionPolicyView {
  version: string;
  strikeLimit: number;
  reviewHours: number;
  forwardingSupported: boolean;
  notice: string;
}

export const contentProtectionDecisionSchema = z.object({
  expectedVersion: z.number().int().min(1).max(2147483646),
  decision: z.enum(['keep', 'restore']),
  note: z.string().trim().min(1).max(500),
}).strict();

export const contentProtectionPolicy = {
  version: 'synthetic-content-protection-v1',
  synthetic: true,
  strikeLimit: 3,
  reviewHours: 72,
  forwardingSupported: false,
  notice: '举报成立会隐藏通知并进入超时复核；同一通知达到 3 次成立后保持锁定，需人工保留复核。系统不提供转发入口，通知仅对当前接收人和任教教师可见。',
} as const;

export const contentProtectionEvents = [
  'content.protection_opened', 'content.protection_overdue', 'content.protection_kept', 'content.protection_restored',
] as const;

export const contentProtectionApi = {
  list: 'GET /v1/schools/:schoolId/content-protection',
  review: 'POST /v1/schools/:schoolId/content-protection/:id/review',
} as const;