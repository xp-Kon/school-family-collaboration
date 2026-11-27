import { z } from 'zod';

export type ExportJobKind = 'attendance_summary' | 'class_roster';
export type ExportJobState = 'queued' | 'ready' | 'delivered' | 'failed';

/** 范围只定位班级与日期区间，不带任何学生内容 */
export interface ExportScope {
  classId: string;
  dateFrom?: string;
  dateTo?: string;
}

export interface ExportJobView {
  id: string;
  schoolId: string;
  requesterId: string;
  kind: ExportJobKind;
  scope: ExportScope;
  state: ExportJobState;
  createdAt: string;
  readyAt: string | null;
  version: number;
}

export interface ExportJobList {
  items: ExportJobView[];
  nextCursor: string | null;
}

/** 白名单之外的学生与家庭字段一律不导出 */
export const controlledExportPayloadPolicy = {
  version: 'synthetic-controlled-exports-v1',
  synthetic: true,
  timezone: 'Asia/Shanghai',
  allowedPayloadFields: {
    class_roster: ['student_id', 'class_name', 'student_name'],
    attendance_summary: ['attendance_date', 'kind', 'count'],
  },
  maxSummaryRangeDays: 62,
} as const;

export const exportScopeSchema = z.object({
  classId: z.string().uuid(),
  dateFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  dateTo: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});

export const exportJobCreateSchema = z.object({
  kind: z.enum(['attendance_summary', 'class_roster']),
  classId: z.string().uuid(),
  dateFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  dateTo: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
}).strict().superRefine((input, ctx) => {
  if (input.kind === 'class_roster' && (input.dateFrom !== undefined || input.dateTo !== undefined)) {
    ctx.addIssue({ code: 'custom', message: 'class_roster 导出不接受日期区间' });
  }
  if (input.kind === 'attendance_summary' && (input.dateFrom === undefined || input.dateTo === undefined)) {
    ctx.addIssue({ code: 'custom', message: 'attendance_summary 导出必须提供日期区间' });
  }
  if (input.dateFrom !== undefined && input.dateTo !== undefined) {
    const from = Date.parse(`${input.dateFrom}T00:00:00Z`);
    const to = Date.parse(`${input.dateTo}T00:00:00Z`);
    if (!Number.isFinite(from) || !Number.isFinite(to) || to < from
      || (to - from) / 86400000 >= controlledExportPayloadPolicy.maxSummaryRangeDays) {
      ctx.addIssue({ code: 'custom', message: '日期区间无效或超出上限' });
    }
  }
});

export const controlledExportEvents = [
  'export.created', 'export.ready', 'export.delivered',
] as const;

export const controlledExportsApi = {
  create: 'POST /v1/schools/:schoolId/export-jobs',
  list: 'GET /v1/schools/:schoolId/export-jobs',
  download: 'GET /v1/schools/:schoolId/export-jobs/:id/download',
} as const;
