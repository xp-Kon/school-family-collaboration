import { z } from 'zod';

export interface WorkloadCounts {
  total: number;
  overdue: number;
  dueSoon: number;
}

export interface HomeworkConflictDay {
  classId: string;
  className: string;
  date: string;
  minutesMin: number;
  minutesMax: number;
  threshold: number;
  over: boolean;
}

export interface WorkloadSummary {
  schoolId: string;
  asOf: string;
  timezone: 'Asia/Shanghai';
  windowDays: number;
  scope: 'school' | 'classes';
  openWorkItems: WorkloadCounts;
  pendingLeaveApprovals: number;
  pendingAidReviews: number;
  pendingPrivacyReviews: number;
  pendingContentReports: number;
  dueNotices: number;
  homeworkConflictDays: HomeworkConflictDay[];
  notice: string;
}

export const workloadQuerySchema = z.object({
  windowDays: z.string().regex(/^(?:[1-9]|1[0-4])$/).default('7').transform(Number),
}).strict();

export const workloadPolicy = {
  version: 'synthetic-workload-v1',
  synthetic: true,
  timezone: 'Asia/Shanghai',
  defaultWindowDays: 7,
  maxWindowDays: 14,
  homeworkThresholdMinutes: 120,
  notice: '只读汇总当前授权范围内的事项积压与作业负担冲突日；不自动改派、不自动修改作业，也不以统计结果评价个人。',
} as const;

export const workloadApi = {
  summary: 'GET /v1/schools/:schoolId/workload?windowDays=7',
} as const;
