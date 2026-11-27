import { z } from 'zod';

const uuid = z.string().uuid();
const dateOnly = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value => {
  const [year, month, day] = value.split('-').map(Number);
  const parsed = new Date(Date.UTC(year!, month! - 1, day!));
  return parsed.getUTCFullYear() === year && parsed.getUTCMonth() === month! - 1 && parsed.getUTCDate() === day;
}, '日期无效');
const maybeNul = (value: string) => !value.includes('\u0000');

export type HomeworkGoalStatus = 'active' | 'closed';

export interface HomeworkGoalInput {
  classId: string;
  subject: string;
  title: string;
  description?: string;
  startsOn: string;
  endsOn: string;
}

export interface HomeworkGoalView extends Required<Omit<HomeworkGoalInput, 'description'>> {
  id: string;
  schoolId: string;
  className: string;
  description: string | null;
  ownerId: string;
  ownerName: string;
  status: HomeworkGoalStatus;
  version: number;
  createdAt: string;
  canClose: boolean;
}

export interface HomeworkGoalList {
  items: HomeworkGoalView[];
}

export const homeworkGoalInputSchema = z.object({
  classId: uuid,
  subject: z.string().trim().min(1).max(60).refine(maybeNul),
  title: z.string().trim().min(1).max(160).refine(maybeNul),
  description: z.string().trim().min(1).max(2000).refine(maybeNul).optional(),
  startsOn: dateOnly,
  endsOn: dateOnly,
}).strict().superRefine((value, ctx) => {
  if (value.endsOn < value.startsOn) ctx.addIssue({ code: 'custom', message: '结束日期不得早于开始日期' });
  const span = (Date.parse(`${value.endsOn}T00:00:00Z`) - Date.parse(`${value.startsOn}T00:00:00Z`)) / 86_400_000;
  if (span > 180) ctx.addIssue({ code: 'custom', message: '阶段目标跨度不得超过 180 天' });
});

export const homeworkGoalRangeQuerySchema = z.object({
  classId: uuid,
  from: dateOnly.optional(),
  to: dateOnly.optional(),
}).strict().superRefine((value, ctx) => {
  if (value.from && value.to && value.to < value.from) ctx.addIssue({ code: 'custom', message: '结束日期不得早于开始日期' });
});

export const homeworkGoalCloseSchema = z.object({
  expectedVersion: z.number().int().min(1).max(2147483646),
}).strict();

export const homeworkGoalPolicy = {
  version: 'synthetic-homework-goals-v1',
  synthetic: true,
  timezone: 'Asia/Shanghai',
  maxDescriptionLength: 2000,
  maxSpanDays: 180,
  notice: '阶段目标按班级与科目记录，班级教师与监护人可读；关闭只结束目标，不删除历史，也不自动生成完成度或评价。',
} as const;

export const homeworkGoalEvents = ['homework.goal_created', 'homework.goal_closed'] as const;

export const homeworkGoalsApi = {
  list: 'GET /v1/schools/:schoolId/homework-goals',
  create: 'POST /v1/schools/:schoolId/homework-goals',
  close: 'POST /v1/schools/:schoolId/homework-goals/:id/close',
} as const;
