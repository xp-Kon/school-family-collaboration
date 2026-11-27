import { z } from 'zod';

// 可见范围只有记录作者、该学生当前监护人和当前班级任教教师
const uuid = z.string().uuid();
const version = z.number().int().min(1).max(2147483646);
const boundedText = (max: number, min = 1) => z.string().trim().min(min).max(max).refine(value => !value.includes('\u0000'));

export type HealthRecordKind = 'clinic' | 'accommodation' | 'meal' | 'transport';
export type HealthRecordStatus = 'active' | 'closed';

export interface HealthRecordInput {
  studentId: string;
  kind: HealthRecordKind;
  /** 只写交接必需的信息，不记病史 */
  summary: string;
  detail?: string;
}

export interface HealthRecordUpdateInput {
  expectedVersion: number;
  kind: HealthRecordKind;
  summary: string;
  detail?: string;
}

export interface HealthRecordView {
  id: string;
  schoolId: string;
  studentId: string;
  studentName: string;
  classId: string;
  className: string;
  kind: HealthRecordKind;
  summary: string;
  detail: string | null;
  ownerId: string;
  ownerName: string;
  status: HealthRecordStatus;
  version: number;
  createdAt: string;
  canEdit: boolean;
}

export interface HealthRecordList {
  items: HealthRecordView[];
  nextCursor: string | null;
}

export const healthRecordCreateSchema = z.object({
  studentId: uuid,
  kind: z.enum(['clinic', 'accommodation', 'meal', 'transport']),
  summary: boundedText(500),
  detail: boundedText(1000).optional(),
}).strict();

export const healthRecordUpdateSchema = z.object({
  expectedVersion: version,
  kind: z.enum(['clinic', 'accommodation', 'meal', 'transport']),
  summary: boundedText(500),
  detail: boundedText(1000).optional(),
}).strict();

export const healthRecordCloseSchema = z.object({ expectedVersion: version }).strict();

export const healthLifePolicy = {
  version: 'synthetic-health-life-v1',
  synthetic: true,
  timezone: 'Asia/Shanghai',
  kinds: ['clinic', 'accommodation', 'meal', 'transport'],
  kindNames: { clinic: '校医事务', accommodation: '合理便利', meal: '餐食需求', transport: '住宿/校车交接' },
  statusNames: { active: '进行中', closed: '已结束' },
  maxSummaryLength: 500,
  maxDetailLength: 1000,
  /** 与 RLS 谓词和命令校验保持一致 */
  audience: 'author + current guardians of the student + teachers of the student current class',
  audienceNames: ['记录作者', '该学生当前有效监护人', '该学生当前班级任教教师'],
  forbiddenAudience: 'other same-school teachers, whole-school lists, notification previews, event bodies',
  notice: '记录只保留交接所需的最小必要信息；可见范围限于记录作者、该学生当前监护人与当前班级任教教师，其他教师不可见，事件只含标识与版本。',
} as const;

export const healthLifeEvents = [
  'health.record_created', 'health.record_updated', 'health.record_closed',
] as const;

export const healthLifeApi = {
  records: 'GET|POST /v1/schools/:schoolId/health-records',
  record: 'GET /v1/schools/:schoolId/health-records/:id',
  update: 'POST /v1/schools/:schoolId/health-records/:id/update',
  close: 'POST /v1/schools/:schoolId/health-records/:id/close',
} as const;