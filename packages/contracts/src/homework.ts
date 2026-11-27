import { z } from 'zod';
import { richTextValue } from './richText.js';

// 每日负担量把预估分钟数平均摊到整个窗口，超过阈值的天只做标记，不改作业
const uuid = z.string().uuid();
const dateOnly = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value => {
  const [year, month, day] = value.split('-').map(Number);
  const parsed = new Date(Date.UTC(year!, month! - 1, day!));
  return parsed.getUTCFullYear() === year && parsed.getUTCMonth() === month! - 1 && parsed.getUTCDate() === day;
}, '日期无效');
const maybeNul = (value: string) => !value.includes('\u0000');

export type HomeworkStatus = 'published' | 'withdrawn';

export interface HomeworkAssignmentInput {
  classId: string;
  subject: string;
  title: string;
  body?: string;
  dueFrom: string;
  dueTo: string;
  minutesMin: number;
  minutesMax: number;
}

export interface HomeworkAssignmentView extends Required<Omit<HomeworkAssignmentInput, 'body'>> {
  id: string;
  schoolId: string;
  className: string;
  body: string | null;
  ownerId: string;
  ownerName: string;
  status: HomeworkStatus;
  version: number;
  createdAt: string;
  canWithdraw: boolean;
}

export interface HomeworkAssignmentList {
  items: HomeworkAssignmentView[];
}

export interface HomeworkFeedbackInput {
  studentId: string;
  text: string;
}

export interface HomeworkFeedbackView {
  id: string;
  assignmentId: string;
  studentId: string;
  studentName: string;
  authorId: string;
  authorName: string;
  text: string;
  version: number;
  createdAt: string;
}

export interface HomeworkFeedbackList {
  items: HomeworkFeedbackView[];
}

export interface HomeworkBurdenDay {
  date: string;
  minutesMin: number;
  minutesMax: number;
  overThreshold: boolean;
  sources: { assignmentId: string; subject: string }[];
}

export interface HomeworkBurdenView {
  schoolId: string;
  classId: string;
  dateFrom: string;
  dateTo: string;
  timezone: 'Asia/Shanghai';
  policyVersion: string;
  thresholdMinutes: number;
  days: HomeworkBurdenDay[];
}

export const homeworkAssignmentInputSchema = z.object({
  classId: uuid,
  subject: z.string().trim().min(1).max(60).refine(maybeNul),
  title: z.string().trim().min(1).max(160).refine(maybeNul),
  body: z.string().trim().min(1).max(4000).refine(maybeNul).optional(),
  dueFrom: dateOnly,
  dueTo: dateOnly,
  minutesMin: z.number().int().min(5).max(600),
  minutesMax: z.number().int().min(5).max(600),
}).strict().superRefine((input, ctx) => {
  if (input.dueTo <= input.dueFrom) ctx.addIssue({ code: 'custom', message: '完成窗口必须至少跨越一天' });
  if (input.minutesMax < input.minutesMin) ctx.addIssue({ code: 'custom', message: '时长上限不得小于下限' });
});

export const homeworkFeedbackInputSchema = z.object({
  studentId: uuid,
  text: richTextValue(2000),
}).strict();

export const homeworkRangeQuerySchema = z.object({
  classId: uuid, from: dateOnly.optional(), to: dateOnly.optional(),
}).strict().superRefine((input, ctx) => {
  if (input.from && input.to && input.to < input.from) ctx.addIssue({ code: 'custom', message: '结束日期不得早于开始日期' });
});

export const homeworkBurdenQuerySchema = z.object({
  classId: uuid, dateFrom: dateOnly, dateTo: dateOnly,
}).strict().superRefine((input, ctx) => {
  if (input.dateTo < input.dateFrom) ctx.addIssue({ code: 'custom', message: '结束日期不得早于开始日期' });
  const span = (Date.parse(`${input.dateTo}T00:00:00Z`) - Date.parse(`${input.dateFrom}T00:00:00Z`)) / 86_400_000;
  if (span > 62) ctx.addIssue({ code: 'custom', message: '查询区间不得超过 63 天' });
});

export const homeworkFeedbackQuerySchema = z.object({ studentId: uuid.optional() }).strict();

/** 阈值和策略版本一并返回，保证同样输入得到同样结果 */
export const homeworkPolicy = {
  version: 'synthetic-homework-v1',
  synthetic: true,
  timezone: 'Asia/Shanghai',
  dailyMinutesThreshold: 120,
  minutesMin: 5,
  minutesMax: 600,
  notice: '负担阈值：某班逐日建议完成时长合计超过阈值即标记冲突日；系统只做标记与提示，教师确认前不会自动修改、合并或撤回任何作业。',
} as const;

export const homeworkEvents = [
  'homework.assignment_created', 'homework.assignment_withdrawn', 'homework.feedback_recorded',
] as const;

export const homeworkApi = {
  assignments: 'GET/POST /v1/schools/:schoolId/homework-assignments',
  withdraw: 'POST /v1/schools/:schoolId/homework-assignments/:id/withdraw',
  feedback: 'GET/POST /v1/schools/:schoolId/homework-assignments/:id/feedback',
  burden: 'GET /v1/schools/:schoolId/homework-burden',
} as const;