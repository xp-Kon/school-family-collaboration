import { z } from 'zod';

// 学期是学校自己的日历，同校区间不得重叠；归档只改状态，不删历史
export type AcademicTermState = 'active' | 'archived';

export interface AcademicTermView {
  id: string;
  schoolId: string;
  name: string;
  startsOn: string;
  endsOn: string;
  state: AcademicTermState;
  version: number;
  createdAt: string;
  canArchive: boolean;
}

export interface AcademicTermList {
  items: AcademicTermView[];
}

export interface AcademicTermInput {
  name: string;
  startsOn: string;
  endsOn: string;
}

export interface TeachingGroupMemberView {
  studentId: string;
  studentName: string;
  classId: string;
  addedAt: string;
}

export interface TeachingGroupView {
  id: string;
  schoolId: string;
  termId: string;
  termName: string;
  name: string;
  subject: string;
  teacherId: string;
  teacherName: string;
  version: number;
  createdAt: string;
  memberCount: number;
  members: TeachingGroupMemberView[];
  canManage: boolean;
}

export interface TeachingGroupList {
  items: TeachingGroupView[];
}

export interface TeachingGroupInput {
  termId: string;
  name: string;
  subject: string;
}

export interface TeachingGroupMembersInput {
  studentIds: string[];
}

const uuid = z.string().uuid();
const boundedText = (max: number, min = 1) => z.string().trim().min(min).max(max).refine(value => !value.includes('\u0000'));
const calendarDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value => {
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
});

export const academicPolicy = {
  version: 'synthetic-academic-v1',
  synthetic: true,
  timezone: 'Asia/Shanghai',
  maxNameLength: 100,
  maxSubjectLength: 60,
  maxMemberBatch: 50,
  termStates: ['active', 'archived'],
  notice: '同一学校的学期区间不得重叠（端点相接允许）；教学班必须属于本校进行中的学期，成员可以来自不同行政班（走班）。归档与成员变更只记录历史，不删除数据。',
} as const;

export const academicTermCreateSchema = z.object({
  name: boundedText(academicPolicy.maxNameLength),
  startsOn: calendarDate,
  endsOn: calendarDate,
}).strict().superRefine((input, ctx) => {
  if (input.endsOn <= input.startsOn) ctx.addIssue({ code: 'custom', path: ['endsOn'], message: '学期结束日期必须晚于开始日期' });
});

export const academicTermArchiveSchema = z.object({
  expectedVersion: z.number().int().min(1).max(2147483646),
}).strict();

export const teachingGroupCreateSchema = z.object({
  termId: uuid,
  name: boundedText(academicPolicy.maxNameLength),
  subject: boundedText(academicPolicy.maxSubjectLength),
}).strict();

export const teachingGroupMembersSchema = z.object({
  studentIds: z.array(uuid).min(1).max(academicPolicy.maxMemberBatch),
}).strict();

export const academicEvents = [
  'academic.term_created',
  'academic.term_archived',
  'academic.group_created',
  'academic.group_member_added',
  'academic.group_member_removed',
] as const;

export const academicApi = {
  terms: 'GET|POST /v1/schools/:schoolId/academic-terms',
  archive: 'POST /v1/schools/:schoolId/academic-terms/:id/archive',
  groups: 'GET|POST /v1/schools/:schoolId/teaching-groups',
  addMembers: 'POST /v1/schools/:schoolId/teaching-groups/:id/members',
  removeMembers: 'POST /v1/schools/:schoolId/teaching-groups/:id/members/remove',
} as const;