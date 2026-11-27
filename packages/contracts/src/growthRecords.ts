import { z } from 'zod';
import { richTextValue } from './richText.js';

/** 只追加不修改，也不做综合人格分、排名或标签 */
export const growthEntryKinds = ['work', 'participation', 'student_voice', 'teacher_feedback', 'stage_review'] as const;
export type GrowthEntryKind = (typeof growthEntryKinds)[number];

export const growthEvents = ['growth.entry_recorded'] as const;

export const growthPolicy = {
  version: 'synthetic-growth-records-v1',
  synthetic: true,
  timezone: 'Asia/Shanghai',
  appendOnly: true,
  compositeScore: false,
  ranking: false,
  labels: false,
  maxTitleLength: 200,
  maxTextLength: 4000,
  maxStudentVoiceNoteLength: 500,
  maxPageSize: 50,
  kinds: [
    { kind: 'work', label: '作品' },
    { kind: 'participation', label: '参与事实' },
    { kind: 'student_voice', label: '学生自述' },
    { kind: 'teacher_feedback', label: '教师反馈' },
    { kind: 'stage_review', label: '阶段复盘' },
  ],
  studentVoiceRule: '学生自述可由任教教师代录，也可由已验证监护人记录；监护人必须同时保存学生本人的适龄表达说明。',
  notice: '仅追加记录可核验的作品、参与、学生自述、教师反馈与阶段复盘；不计算综合人格分，不排名，不贴标签。',
} as const;

const bounded = (max: number) => z.string().trim().min(1).max(max).refine(value => !value.includes('\u0000'));

export const growthEntryInputSchema = z.object({
  studentId: z.string().uuid(),
  kind: z.enum(growthEntryKinds),
  title: bounded(growthPolicy.maxTitleLength),
  text: richTextValue(growthPolicy.maxTextLength),
  occurredAt: z.string().datetime({ offset: true }).refine(value => Number.isFinite(Date.parse(value))),
  studentVoiceNote: bounded(growthPolicy.maxStudentVoiceNoteLength).optional(),
}).strict().superRefine((input, ctx) => {
  if (input.studentVoiceNote !== undefined && input.kind !== 'student_voice') {
    ctx.addIssue({ code: 'custom', message: '学生适龄表达说明仅用于学生自述记录' });
  }
});

export const growthEntryQuerySchema = z.object({
  studentId: z.string().uuid().optional(),
  classId: z.string().uuid().optional(),
  limit: z.string().regex(/^(?:[1-9]|[1-4][0-9]|50)$/).default('20').transform(Number),
  cursor: z.string().uuid().optional(),
}).strict();

export interface GrowthEntryInput {
  studentId: string;
  kind: GrowthEntryKind;
  title: string;
  text: string;
  occurredAt: string;
  studentVoiceNote?: string;
}

export interface GrowthEntryView {
  id: string;
  schoolId: string;
  studentId: string;
  studentName: string;
  classId: string;
  className: string;
  kind: GrowthEntryKind;
  title: string;
  text: string;
  occurredAt: string;
  recordedBy: string;
  recordedByName: string;
  studentVoiceNote: string | null;
  version: number;
  createdAt: string;
}

export interface GrowthEntryList {
  items: GrowthEntryView[];
  nextCursor: string | null;
}

export const growthApi = {
  entries: 'GET /v1/schools/:schoolId/growth-entries',
  entry: 'GET /v1/schools/:schoolId/growth-entries/:id',
  record: 'POST /v1/schools/:schoolId/growth-entries',
} as const;