import { z } from 'zod';
import { version } from './version.js';

export type ContentReportStatus = 'pending' | 'upheld' | 'appealed' | 'dismissed';

/** 举报成立后通知对监护人隐藏，教师仍可见并带隐藏标记；每份结果可申诉一次 */
export interface ContentReportView {
  id: string;
  schoolId: string;
  noticeId: string;
  reporterId: string;
  /** 只有举报人自己能看到，其他人一律 null */
  reporterName: string | null;
  reason: string;
  status: ContentReportStatus;
  handledByName: string | null;
  handledAt: string | null;
  handleNote: string | null;
  upholdNote: string | null;
  appealNote: string | null;
  appealedAt: string | null;
  createdAt: string;
  version: number;
  canHandle: boolean;
  canAppeal: boolean;
  canResolve: boolean;
}

export interface ContentReportList {
  items: ContentReportView[];
  nextCursor: string | null;
}

export const contentReportReasonSchema = z.string().trim().min(1).max(500);
export const contentReportNoteSchema = z.string().trim().min(1).max(500);
export const contentReportInputSchema = z.object({ reason: contentReportReasonSchema }).strict();
export const contentReportDismissSchema = z.object({ expectedVersion: version, note: contentReportNoteSchema }).strict();
export const contentReportUpholdSchema = z.object({ expectedVersion: version, note: contentReportNoteSchema }).strict();
export const contentReportAppealSchema = z.object({ expectedVersion: version, note: contentReportNoteSchema }).strict();
export const contentReportResolveSchema = z.object({
  expectedVersion: version,
  decision: z.enum(['uphold', 'dismiss']),
  note: contentReportNoteSchema,
}).strict();

export const contentReportsPolicy = {
  version: 'synthetic-content-reports-v2',
  synthetic: true,
  timezone: 'Asia/Shanghai',
  maxReasonLength: 500,
  maxNoteLength: 500,
  statuses: [
    { status: 'pending', label: '待处理' },
    { status: 'upheld', label: '举报成立' },
    { status: 'appealed', label: '已申诉' },
    { status: 'dismissed', label: '举报驳回' },
  ],
  notice: '举报需附 1-500 字说明，同一用户对同一通知仅可举报一次；成立或驳回均须附书面说明并留痕，成立后该通知对监护人隐藏；举报人可对成立结果申诉一次并等待教师复核。',
} as const;

export const contentReportEvents = [
  'content.reported', 'content.report_dismissed', 'content.report_upheld', 'content.report_appealed',
] as const;

export const contentReportsApi = {
  report: 'POST /v1/schools/:schoolId/notifications/:id/report',
  list: 'GET /v1/schools/:schoolId/content-reports',
  detail: 'GET /v1/schools/:schoolId/content-reports/:reportId',
  dismiss: 'POST /v1/schools/:schoolId/content-reports/:reportId/dismiss',
  uphold: 'POST /v1/schools/:schoolId/content-reports/:reportId/uphold',
  appeal: 'POST /v1/schools/:schoolId/content-reports/:reportId/appeal',
  resolve: 'POST /v1/schools/:schoolId/content-reports/:reportId/resolve',
} as const;