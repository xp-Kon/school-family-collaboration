import { z } from 'zod';

export type NotificationChannel = 'online' | 'phone' | 'paper';

export interface NotificationPreferenceView {
  reminderDays: number;
  quietFrom: string;
  quietTo: string;
  channel: NotificationChannel;
  informationEnabled: boolean;
  receiptEnabled: boolean;
  version: number;
  /** 默认状态尚未保存时为 null */
  updatedAt: string | null;
  quietNow: boolean;
}

export interface NotificationStreamEvent {
  type: 'notification.changed';
  notificationId: string;
  version: number;
  contentVersion: number;
  status: 'draft' | 'published' | 'withdrawn';
  hidden: boolean;
  at: string;
}

export interface NotificationReminderItem {
  id: string;
  notificationId: string;
  title: string;
  kind: 'information' | 'receipt' | 'action';
  dueAt: string;
  className: string;
  studentName: string | null;
  quietNow: boolean;
}

export interface NotificationReminderList {
  quietNow: boolean;
  reminderDays: number;
  items: NotificationReminderItem[];
}

const clock = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);

export const notificationPreferenceSchema = z.object({
  expectedVersion: z.number().int().min(0).max(2147483646),
  reminderDays: z.number().int().min(0).max(14),
  quietFrom: clock,
  quietTo: clock,
  channel: z.enum(['online', 'phone', 'paper']).default('online'),
  informationEnabled: z.boolean().default(true),
  receiptEnabled: z.boolean().default(true),
}).strict();

export const notificationPreferenceDefaults = {
  reminderDays: 3,
  quietFrom: '21:00',
  quietTo: '07:00',
  channel: 'online' as NotificationChannel,
  informationEnabled: true,
  receiptEnabled: true,
} as const;

export const notificationPreferencePolicy = {
  version: 'synthetic-notification-preferences-v1',
  synthetic: true,
  maxReminderDays: 14,
  notice: '提醒偏好只影响站内到期提醒、模拟派发渠道与静默提示；行动类通知始终保留。合成环境没有真实短信、推送或邮件通道。静默时段不会改变通知查阅、回执或行动义务。',
} as const;

export type NotificationDispatchStatus = 'scheduled' | 'sent' | 'suppressed';

export interface NotificationDispatchView {
  id: string;
  notificationId: string;
  noticeTitle: string;
  kind: 'information' | 'receipt' | 'action';
  channel: NotificationChannel;
  status: NotificationDispatchStatus;
  reason: string;
  scheduledFor: string;
  processedAt: string | null;
}

export const notificationPreferenceEvents = ['notification.preference_updated'] as const;

export const simulatedDispatchPolicy = {
  version: 'synthetic-dispatch-v1',
  synthetic: true,
  notice: '派发队列只是本地模拟：到了静默结束时间才释放“模拟已发送”，不代表短信、电话或纸面已经真实送达。行动类通知不受类型开关影响。',
} as const;

export const notificationPreferencesApi = {
  get: 'GET /v1/schools/:schoolId/notification-preferences',
  update: 'PUT /v1/schools/:schoolId/notification-preferences',
  reminders: 'GET /v1/schools/:schoolId/notification-reminders',
  dispatches: 'GET /v1/schools/:schoolId/notification-dispatches',
  stream: 'GET /v1/schools/:schoolId/notification-events',
} as const;