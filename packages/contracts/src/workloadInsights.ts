import { z } from 'zod';

const uuid = z.string().uuid();
const dateOnly = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value => {
  const [year, month, day] = value.split('-').map(Number);
  const parsed = new Date(Date.UTC(year!, month! - 1, day!));
  return parsed.getUTCFullYear() === year && parsed.getUTCMonth() === month! - 1 && parsed.getUTCDate() === day;
}, '日期无效');
const maybeNul = (value: string) => !value.includes('\u0000');

export type WorkloadInsightWindow = 7 | 14 | 30;

/** 只到班级粒度，不含学生标识、姓名或个人的分钟数 */
export interface WorkloadClassInsight {
  classId: string;
  className: string;
  studentCount: number;
  assignmentCount: number;
  subjectCount: number;
  minutesMinSum: number;
  minutesMaxSum: number;
  minutesMinAvgPerDay: number;
  minutesMaxAvgPerDay: number;
  conflictDayCount: number;
}

export interface WorkloadInsightAggregate {
  policyVersion: string;
  timezone: 'Asia/Shanghai';
  thresholdMinutes: number;
  windowDays: WorkloadInsightWindow;
  windowStart: string;
  windowEnd: string;
  classes: WorkloadClassInsight[];
  /** 有效学生不足五人的班级只计数 */
  suppressedClassCount: number;
}

export interface WorkloadBudgetView {
  schoolId: string;
  classId: string;
  className: string;
  weeklyMinutes: number;
  version: number;
  updatedBy: string;
  updatedByName: string;
  updatedAt: string;
  createdAt: string;
  /** 只作协商参考，系统不自动卡控 */
  referenceOnly: true;
}

export type WorkloadConflictReviewState = 'open' | 'confirmed';

export interface WorkloadConflictReviewView {
  id: string;
  schoolId: string;
  classId: string;
  className: string;
  conflictDate: string;
  state: WorkloadConflictReviewState;
  openedBy: string;
  openedByName: string;
  openedNote: string;
  confirmedBy: string | null;
  confirmedByName: string | null;
  confirmedAt: string | null;
  version: number;
  createdAt: string;
  /** 只有该班另一位当前在位教师且冲突未结时为 true */
  canConfirm: boolean;
  doubleReviewRequired: true;
}

export interface WorkloadInsightNotices {
  budget: string;
  privacy: string;
  sandbox: string;
  noAutoAdjust: string;
}

export interface WorkloadConflictGraphNode { classId: string; className: string }
export interface WorkloadConflictGraphEdge {
  classId: string;
  className: string;
  date: string;
  minutesMin: number;
  minutesMax: number;
}
export interface WorkloadConflictGraph {
  thresholdMinutes: number;
  classes: WorkloadConflictGraphNode[];
  dates: string[];
  edges: WorkloadConflictGraphEdge[];
  truncated: boolean;
}

export interface WorkloadInsights extends WorkloadInsightAggregate {
  schoolId: string;
  asOf: string;
  scope: 'school' | 'classes';
  budgets: WorkloadBudgetView[];
  reviews: WorkloadConflictReviewView[];
  conflictGraph: WorkloadConflictGraph;
  notices: WorkloadInsightNotices;
}

export interface WorkloadRuleSandboxRow {
  classId: string;
  className: string;
  date: string;
  minutesMin: number;
  minutesMax: number;
}

export interface WorkloadRuleSandboxResult {
  simulated: true;
  applied: false;
  policyVersion: string;
  thresholdMinutes: number;
  windowDays: WorkloadInsightWindow;
  windowStart: string;
  windowEnd: string;
  affectedClassDays: number;
  classesAffected: number;
  /** 只取受影响最多的十天 */
  sample: WorkloadRuleSandboxRow[];
  notice: string;
}

export const workloadInsightsQuerySchema = z.object({
  windowDays: z.string().regex(/^(?:7|14|30)$/).default('7').transform(Number),
}).strict();

export const workloadBudgetUpdateSchema = z.object({
  expectedVersion: z.number().int().min(0).max(2147483646),
  weeklyMinutes: z.number().int().min(60).max(6000),
}).strict();

export const workloadConflictOpenSchema = z.object({
  classId: uuid,
  conflictDate: dateOnly,
  note: z.string().trim().min(1).max(500).refine(maybeNul),
}).strict();

export const workloadConflictConfirmSchema = z.object({
  expectedVersion: z.number().int().min(1).max(2147483646),
  note: z.string().trim().min(1).max(500).refine(maybeNul).optional(),
}).strict();

export const workloadRuleSandboxSchema = z.object({
  thresholdMinutes: z.number().int().min(30).max(600),
  windowDays: z.union([z.literal(7), z.literal(14), z.literal(30)]),
}).strict();

export const workloadInsightsPolicy = {
  version: 'synthetic-workload-insights-v1',
  synthetic: true,
  timezone: 'Asia/Shanghai',
  windowDays: [7, 14, 30] as const,
  minCohortSize: 5,
  homeworkThresholdMinutes: 120,
  budgetMinMinutes: 60,
  budgetMaxMinutes: 6000,
  sandboxMinThresholdMinutes: 30,
  sandboxMaxThresholdMinutes: 600,
  budgetNotice: '班级每周作业分钟预算只作教师协商参考，系统不会据此自动限制、调整或拒绝任何作业发布。',
  privacyNotice: '统计只输出班级级聚合；少于 5 名在读学生的班级只计数不列名，不输出学生编号或姓名，也不对教师或个人排名。',
  sandboxNotice: '规则沙箱只按拟议阈值重新计算已发布作业的冲突日：结果不会应用，不写入任何数据，也不触发通知或审批。',
  noAutoAdjust: '不自动调整作业、不自动改派、不以统计结果评价个人。',
} as const;

export const workloadInsightsApi = {
  summary: 'GET /v1/schools/:schoolId/workload-insights?windowDays=7|14|30',
  budget: 'PUT /v1/schools/:schoolId/workload-budgets/:classId',
  openConflict: 'POST /v1/schools/:schoolId/workload-conflicts',
  confirmConflict: 'POST /v1/schools/:schoolId/workload-conflicts/:id/confirm',
  sandbox: 'POST /v1/schools/:schoolId/admin/rules/sandbox',
} as const;