import { z } from 'zod';

// 只读 SIS/LMS 适配面：不接入真实系统，不推送也不回调，权限随当前任课即时判定

export interface IntegrationPolicy {
  version: string;
  synthetic: true;
  notice: string;
}

export const integrationPolicy: IntegrationPolicy = {
  version: 'synthetic-integrations-v1',
  synthetic: true,
  notice: '只读、按需拉取；不推送、不回调、不接入真实 SIS/LMS、不做 OAuth；仅返回当前教师授权班级的最小字段。',
};

/** 每个适配器各自升版，避免一个变更连带影响另一个 */
export const integrationAdapterVersions = {
  sis: 'synthetic-sis-roster-v1',
  lms: 'synthetic-lms-feed-v1',
} as const;

export const integrationLimits = { maxWindowDays: 60 } as const;

export const integrationApi = {
  status: 'GET /v1/schools/:schoolId/integrations/status',
  sisRoster: 'GET /v1/schools/:schoolId/integrations/sis/roster',
  lmsAssignments: 'GET /v1/schools/:schoolId/integrations/lms/assignments',
} as const;

/** 边界说明随状态接口返回，客户端只能展示，不能放宽 */
export const integrationBoundary: string[] = [
  '只读：仅提供 GET 查询，不写入业务数据，不发送推送、不接收回调、不建立 webhook。',
  '不接入真实 SIS/LMS：不发生 OAuth、凭证交换、外部网络请求或定时同步。',
  'available 为 true 仅表示本合成适配端点可用，不代表已连接任何真实 SIS/LMS。',
  'SIS 名册仅返回当前教师所任教班级学生的标识、姓名与在校状态，不含监护人、联系方式、健康或成绩数据。',
  'LMS 作业流仅返回已发布作业的标识、班级、学科、标题、状态、建议完成窗口与分钟区间，不含正文、评分、反馈或学生数据。',
  '每次请求按当前身份即时判定，任职或关联变更立即生效；未授权、跨校与不存在对象统一返回 404。',
  `日期为 YYYY-MM-DD 的校历日（Asia/Shanghai），查询窗口含首尾不得超过 ${integrationLimits.maxWindowDays} 天。`,
];

export interface SisRosterStudent {
  studentId: string;
  name: string;
  active: boolean;
}

export interface SisRoster {
  adapterVersion: string;
  schoolId: string;
  classId: string;
  className: string;
  generatedAt: string;
  students: SisRosterStudent[];
}

export interface LmsAssignment {
  assignmentId: string;
  classId: string;
  subject: string;
  title: string;
  status: 'published' | 'withdrawn';
  dueFrom: string;
  dueTo: string;
  minutesMin: number;
  minutesMax: number;
}

export interface LmsAssignmentFeed {
  adapterVersion: string;
  schoolId: string;
  classId: string;
  from: string;
  to: string;
  generatedAt: string;
  assignments: LmsAssignment[];
}

export interface IntegrationStatus {
  policy: IntegrationPolicy;
  available: { sis: boolean; lms: boolean };
  boundary: string[];
}

const uuid = z.string().uuid();
const dateOnly = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value => {
  const [year, month, day] = value.split('-').map(Number);
  const parsed = new Date(Date.UTC(year!, month! - 1, day!));
  return parsed.getUTCFullYear() === year && parsed.getUTCMonth() === month! - 1 && parsed.getUTCDate() === day;
}, '日期无效');

export const integrationSisRosterQuerySchema = z.object({ classId: uuid }).strict();

export const integrationLmsFeedQuerySchema = z.object({
  classId: uuid, from: dateOnly, to: dateOnly,
}).strict().superRefine((input, ctx) => {
  if (input.to < input.from) {
    ctx.addIssue({ code: 'custom', message: '结束日期不得早于开始日期' });
    return;
  }
  const span = (Date.parse(`${input.to}T00:00:00Z`) - Date.parse(`${input.from}T00:00:00Z`)) / 86_400_000;
  if (span > integrationLimits.maxWindowDays - 1) {
    ctx.addIssue({ code: 'custom', message: `查询区间不得超过 ${integrationLimits.maxWindowDays} 天（含首尾）` });
  }
});