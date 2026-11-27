import type { PoolClient } from 'pg';
import {
  notificationPreferenceSchema,
  type NotificationDispatchView, type NotificationPreferenceView, type NotificationReminderItem, type NotificationReminderList,
} from '../../../packages/contracts/src/index.js';
import { idempotent, requireIdempotencyKey } from './notifications.js';
import { invisible, schoolTransaction, type Identity } from './security.js';
import { mapSqlState } from './db-errors.js';


const TIMEZONE = 'Asia/Shanghai';
const TEACHER_REMINDER_DAYS = 7;
const REMINDER_LIMIT = 20;
const clockFormat = new Intl.DateTimeFormat('en-GB', {
  timeZone: TIMEZONE, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

function minutesOf(clock: string): number {
  const [hour, minute] = clock.split(':').map(Number) as [number, number];
  return hour * 60 + minute;
}

export function shanghaiClock(now: Date = new Date()): string {
  const parts = clockFormat.formatToParts(now);
  const value = (type: 'hour' | 'minute') => parts.find(part => part.type === type)?.value ?? '00';
  return `${value('hour')}:${value('minute')}`;
}

// 免打扰区间允许跨零点
export function inQuietWindow(clock: string, from: string, to: string): boolean {
  const current = minutesOf(clock);
  const start = minutesOf(from);
  const end = minutesOf(to);
  return start <= end ? current >= start && current <= end : current >= start || current <= end;
}

interface PreferenceRow {
  reminder_days: number; quiet_from: string; quiet_to: string; channel: NotificationPreferenceView['channel'];
  information_enabled: boolean; receipt_enabled: boolean; version: number; updated_at: Date | null;
}
interface ReminderRow {
  id: string; title: string; kind: NotificationReminderItem['kind']; due_at: Date; class_name: string; student_name: string | null;
}

async function withTenant<T>(school: string, identity: Identity,
  work: (client: PoolClient, capability: 'teacher' | 'guardian') => Promise<T>): Promise<T> {
  try {
    return await schoolTransaction(school, identity, work);
  } catch (error) {
    return mapSqlState(error);
  }
}

async function preferenceRow(client: PoolClient, school: string): Promise<PreferenceRow> {
  const result = await client.query<PreferenceRow>('SELECT * FROM core.notification_preference_get($1)', [school]);
  if (!result.rows[0]) throw invisible();
  return result.rows[0];
}
const clockOf = (value: string): string => value.slice(0, 5);

function preferenceView(row: PreferenceRow): NotificationPreferenceView {
  const quietFrom = clockOf(row.quiet_from);
  const quietTo = clockOf(row.quiet_to);
  return {
    reminderDays: row.reminder_days, quietFrom, quietTo, channel: row.channel,
    informationEnabled: row.information_enabled, receiptEnabled: row.receipt_enabled, version: row.version,
    updatedAt: row.updated_at ? row.updated_at.toISOString() : null,
    quietNow: inQuietWindow(shanghaiClock(), quietFrom, quietTo),
  };
}

export async function getPreference(school: string, identity: Identity): Promise<NotificationPreferenceView> {
  return withTenant(school, identity, async (client, capability) => {
    if (capability !== 'guardian') throw invisible();
    return preferenceView(await preferenceRow(client, school));
  });
}

export async function updatePreference(school: string, identity: Identity, raw: unknown,
  key: string | undefined, requestId: string): Promise<NotificationPreferenceView> {
  const input = notificationPreferenceSchema.parse(raw);
  return withTenant(school, identity, async (client, capability) => {
    if (capability !== 'guardian') throw invisible();
    requireIdempotencyKey(key);
    await idempotent(client, school, identity, 'PUT /notification-preferences', key, input, async () => {
      const result = await client.query<{ version: number }>(
        'SELECT core.notification_preference_command($1,$2,$3::jsonb,$4,$5) AS version',
        [school, input.expectedVersion,
          JSON.stringify({ reminderDays: input.reminderDays, quietFrom: input.quietFrom, quietTo: input.quietTo,
            channel: input.channel, informationEnabled: input.informationEnabled, receiptEnabled: input.receiptEnabled }),
          requestId, 'notification.preference_updated']);
      return { version: result.rows[0]!.version, ok: true as const };
    });
    return preferenceView(await preferenceRow(client, school));
  });
}

async function guardianReminderRows(client: PoolClient, school: string, days: number, limit: number): Promise<ReminderRow[]> {
  const result = await client.query<ReminderRow>(`
    SELECT n.id,n.title,n.kind,n.due_at,c.name AS class_name,min(s.name) AS student_name
    FROM core.recipients r
    JOIN core.notifications n ON n.school_id=r.school_id AND n.id=r.notification_id
    JOIN core.students s ON s.school_id=r.school_id AND s.id=r.student_id
    JOIN core.classes c ON c.school_id=n.school_id AND c.id=n.class_id
    WHERE r.school_id=$1 AND r.guardian_id=core.actor() AND r.content_version=n.content_version
      AND n.status='published' AND NOT n.hidden
      AND n.due_at>=clock_timestamp() AND n.due_at<=clock_timestamp()+make_interval(days=>$2::int)
      AND core.linked(r.school_id,r.student_id,r.guardian_id)
      AND NOT EXISTS (SELECT 1 FROM core.responses x
        WHERE x.school_id=r.school_id AND x.notification_id=r.notification_id AND x.content_version=r.content_version
          AND x.student_id=r.student_id AND x.guardian_id=r.guardian_id AND x.type IN ('read','received'))
    GROUP BY n.id,n.title,n.kind,n.due_at,c.name
    ORDER BY n.due_at,n.id LIMIT $3`, [school, days, limit]);
  return result.rows;
}

async function teacherReminderRows(client: PoolClient, school: string, limit: number): Promise<ReminderRow[]> {
  const result = await client.query<ReminderRow>(`
    SELECT n.id,n.title,n.kind,n.due_at,c.name AS class_name,NULL::text AS student_name
    FROM core.notifications n
    JOIN core.classes c ON c.school_id=n.school_id AND c.id=n.class_id
    WHERE n.school_id=$1 AND n.status='published'
      AND n.due_at>=clock_timestamp() AND n.due_at<=clock_timestamp()+interval '7 days'
      AND EXISTS (SELECT 1 FROM core.recipients r
        WHERE r.school_id=n.school_id AND r.notification_id=n.id AND r.content_version=n.content_version
          AND NOT EXISTS (SELECT 1 FROM core.responses x
            WHERE x.school_id=r.school_id AND x.notification_id=r.notification_id AND x.content_version=r.content_version
              AND x.student_id=r.student_id AND x.guardian_id=r.guardian_id AND x.type IN ('read','received')))
    ORDER BY n.due_at,n.created_at DESC,n.id LIMIT $2`, [school, limit]);
  return result.rows;
}

export async function loadReminders(client: PoolClient, school: string, capability: 'teacher' | 'guardian', limit: number,
  now: Date = new Date()): Promise<NotificationReminderList> {
  if (capability === 'teacher') {
    const rows = await teacherReminderRows(client, school, limit);
    return {
      quietNow: false, reminderDays: TEACHER_REMINDER_DAYS,
      items: rows.map(row => ({ id: row.id, notificationId: row.id, title: row.title, kind: row.kind,
        dueAt: row.due_at.toISOString(), className: row.class_name, studentName: null, quietNow: false })),
    };
  }
  const preference = preferenceView(await preferenceRow(client, school));
  const quietNow = inQuietWindow(shanghaiClock(now), preference.quietFrom, preference.quietTo);
  if (preference.reminderDays === 0) return { quietNow, reminderDays: 0, items: [] };
  const rows = await guardianReminderRows(client, school, preference.reminderDays, limit);
  return {
    quietNow, reminderDays: preference.reminderDays,
    items: rows.map(row => ({ id: row.id, notificationId: row.id, title: row.title, kind: row.kind,
      dueAt: row.due_at.toISOString(), className: row.class_name, studentName: row.student_name, quietNow })),
  };
}

export async function listReminders(school: string, identity: Identity): Promise<NotificationReminderList> {
  return withTenant(school, identity, async (client, capability) => loadReminders(client, school, capability, REMINDER_LIMIT));
}

interface DispatchRow {
  id: string; notification_id: string; title: string; kind: NotificationDispatchView['kind'];
  channel: NotificationDispatchView['channel']; status: NotificationDispatchView['status'];
  reason: string; scheduled_for: Date; processed_at: Date | null;
}

export async function listDispatches(school: string, identity: Identity): Promise<{ items: NotificationDispatchView[] }> {
  return withTenant(school, identity, async (client, capability) => {
    if (capability !== 'guardian') throw invisible();
    const result = await client.query<DispatchRow>(`
      SELECT d.id,d.notification_id,n.title,d.kind,d.channel,d.status,d.reason,d.scheduled_for,d.processed_at
      FROM core.notification_dispatches d
      JOIN core.notifications n ON n.school_id=d.school_id AND n.id=d.notification_id
      WHERE d.school_id=$1 AND d.guardian_id=core.actor()
      ORDER BY d.created_at DESC,d.id LIMIT 30`, [school]);
    return { items: result.rows.map(row => ({
      id: row.id, notificationId: row.notification_id, noticeTitle: row.title, kind: row.kind,
      channel: row.channel, status: row.status, reason: row.reason,
      scheduledFor: row.scheduled_for.toISOString(), processedAt: row.processed_at?.toISOString() ?? null,
    })) };
  });
}