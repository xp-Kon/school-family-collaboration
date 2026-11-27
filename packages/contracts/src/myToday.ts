import { z } from 'zod';
import type { Role } from './index.js';

// 我的今天：跨对象只读聚合。每段先鉴权再限量，查不到就标不可用，不返回误导性的 0
export interface MyTodayItem {
  id: string;
  kind: string;
  title: string;
  dueAt: string | null;
  status: string;
}

export type MyTodaySectionKey =
  | 'leave_approvals' | 'my_open_items' | 'upcoming_slots' | 'privacy_requests' | 'content_reports' | 'aid_applications'
  | 'receipt_notices' | 'upcoming_appointments' | 'my_applications' | 'leave_drafts' | 'due_reminders';

export interface MyTodaySection {
  key: MyTodaySectionKey;
  label: string;
  items: MyTodayItem[];
  truncated: boolean;
  unavailable: boolean;
}

export interface MyTodayView {
  role: Role;
  sections: MyTodaySection[];
}

export const myTodaySectionLabels: Record<MyTodaySectionKey, string> = {
  leave_approvals: '待审批请假',
  my_open_items: '我的未关闭事项',
  upcoming_slots: '即将到来的时段',
  privacy_requests: '待处理权利申请',
  content_reports: '待处理举报',
  aid_applications: '待处理资助申请',
  receipt_notices: '待回执通知',
  upcoming_appointments: '即将到来的预约',
  my_applications: '我的待处理申请',
  leave_drafts: '请假草稿',
  due_reminders: '到期提醒',
};

const teacherSections: MyTodaySectionKey[] = ['due_reminders', 'leave_approvals', 'my_open_items', 'upcoming_slots', 'privacy_requests', 'content_reports', 'aid_applications'];
const guardianSections: MyTodaySectionKey[] = ['due_reminders', 'receipt_notices', 'upcoming_appointments', 'my_applications', 'leave_drafts'];
export const myTodayRoleSections: Record<Role, MyTodaySectionKey[]> = {
  teacher: teacherSections,
  guardian: guardianSections,
  school_admin: teacherSections,
  grade_lead: teacherSections,
  parent_committee: guardianSections,
  health_worker: [],
  student: [],
};

export const myTodayQuerySchema = z.object({ schoolId: z.string().uuid().optional() }).strict();

export const myTodayPolicy = {
  version: 'synthetic-my-today-v1',
  synthetic: true,
  timezone: 'Asia/Shanghai',
  maxItemsPerSection: 5,
  notice: '只读聚合：每个分区独立按当前授权过滤后取前 5 条；无法确认的查询标记为不可用，绝不以 0 代替未知；聚合本身不产生任何业务副作用。',
} as const;

export const myTodayApi = {
  view: 'GET /v1/my-today?schoolId=',
} as const;