import type { PoolClient } from 'pg';
import {
  aidCategoryLabels, myTodayPolicy, myTodayQuerySchema, myTodayRoleSections, myTodaySectionLabels,
  type MyTodayItem, type MyTodaySection, type MyTodaySectionKey, type MyTodayView,
} from '../../../packages/contracts/src/index.js';
import { syntheticSchools } from '../../../packages/database/src/pool.js';
import { loadReminders } from './notificationPreferences.js';
import { ApiFailure, invisible, schoolTransaction, type Identity } from './security.js';

const LIMIT = myTodayPolicy.maxItemsPerSection + 1;
const iso = (value: Date | null): string | null => value ? value.toISOString() : null;
const privacyTypeNames: Record<string, string> = { access: '查阅', correction: '更正', deletion: '删除' };

interface SectionRows { items: MyTodayItem[]; truncated: boolean }
type Loader = (client: PoolClient, school: string, capability: 'teacher' | 'guardian') => Promise<SectionRows>;

function bounded(rows: MyTodayItem[]): SectionRows {
  return { items: rows.slice(0, myTodayPolicy.maxItemsPerSection), truncated: rows.length > myTodayPolicy.maxItemsPerSection };
}

const loaders: Record<MyTodaySectionKey, Loader> = {
  async due_reminders(client, school, capability) {
    const reminders = await loadReminders(client, school, capability, LIMIT);
    return bounded(reminders.items.map(item => ({ id: item.id, kind: 'notification',
      title: item.title, dueAt: item.dueAt, status: '待处理' })));
  },
  async leave_approvals(client, school) {
    const rows = await client.query<{ id: string; student_name: string; starts_at: Date; status: string }>(`
      SELECT l.id,s.name AS student_name,l.starts_at,l.status FROM core.leave_requests l
      JOIN core.students s ON s.school_id=l.school_id AND s.id=l.student_id
      WHERE l.school_id=$1 AND l.status='pending' AND core.can_review_leave(l.school_id,l.id)
      ORDER BY l.created_at DESC,l.id LIMIT $2`, [school, LIMIT]);
    return bounded(rows.rows.map(row => ({ id: row.id, kind: 'leave_request',
      title: `${row.student_name}的请假申请`, dueAt: iso(row.starts_at), status: row.status })));
  },
  async my_open_items(client, school) {
    const rows = await client.query<{ id: string; title: string; due_at: Date | null; state: string }>(`
      SELECT id,title,due_at,state FROM core.work_items
      WHERE school_id=$1 AND owner_id=core.actor() AND state='open'
      ORDER BY due_at NULLS LAST,created_at,id LIMIT $2`, [school, LIMIT]);
    return bounded(rows.rows.map(row => ({ id: row.id, kind: 'work_item', title: row.title,
      dueAt: iso(row.due_at), status: row.state })));
  },
  async upcoming_slots(client, school) {
    const rows = await client.query<{ id: string; class_name: string; starts_at: Date; status: string }>(`
      SELECT sl.id,c.name AS class_name,sl.starts_at,sl.status FROM core.appointment_slots sl
      JOIN core.classes c ON c.school_id=sl.school_id AND c.id=sl.class_id
      WHERE sl.school_id=$1 AND sl.status='open' AND sl.starts_at > clock_timestamp()
      ORDER BY sl.starts_at,sl.id LIMIT $2`, [school, LIMIT]);
    return bounded(rows.rows.map(row => ({ id: row.id, kind: 'appointment_slot',
      title: `${row.class_name}预约时段`, dueAt: iso(row.starts_at), status: row.status })));
  },
  async privacy_requests(client, school) {
    const rows = await client.query<{ id: string; type: string; status: string }>(`
      SELECT id,type,status FROM core.privacy_requests
      WHERE school_id=$1 AND status IN ('received','in_review','needs_verification')
      ORDER BY created_at DESC,id LIMIT $2`, [school, LIMIT]);
    return bounded(rows.rows.map(row => ({ id: row.id, kind: 'privacy_request',
      title: `${privacyTypeNames[row.type] ?? '权利'}申请`, dueAt: null, status: row.status })));
  },
  async content_reports(client, school) {
    const rows = await client.query<{ id: string; status: string }>(`
      SELECT id,status FROM core.content_reports
      WHERE school_id=$1 AND status IN ('pending','appealed')
      ORDER BY created_at DESC,id LIMIT $2`, [school, LIMIT]);
    return bounded(rows.rows.map(row => ({ id: row.id, kind: 'content_report',
      title: '内容举报', dueAt: null, status: row.status })));
  },
  async aid_applications(client, school) {
    const rows = await client.query<{ id: string; category: string; status: string }>(`
      SELECT id,category,status FROM core.aid_applications
      WHERE school_id=$1 AND status IN ('submitted','reviewing','needs_supplement')
      ORDER BY created_at DESC,id LIMIT $2`, [school, LIMIT]);
    return bounded(rows.rows.map(row => ({ id: row.id, kind: 'aid_application',
      title: `${aidCategoryLabels[row.category as keyof typeof aidCategoryLabels] ?? '资助'}申请`,
      dueAt: null, status: row.status })));
  },
  async receipt_notices(client, school) {
    const rows = await client.query<{ id: string; title: string; kind: string; due_at: Date | null;
      status: string; student_name: string }>(`
      SELECT n.id,n.title,n.kind,n.due_at,n.status,s.name AS student_name
      FROM core.recipients r
      JOIN core.notifications n ON n.school_id=r.school_id AND n.id=r.notification_id
      JOIN core.students s ON s.school_id=r.school_id AND s.id=r.student_id
      WHERE r.school_id=$1 AND r.guardian_id=core.actor() AND n.status='published'
        AND n.kind IN ('receipt','action')
        AND NOT EXISTS (SELECT 1 FROM core.responses x WHERE x.school_id=r.school_id AND x.notification_id=r.notification_id
          AND x.content_version=r.content_version AND x.student_id=r.student_id AND x.guardian_id=r.guardian_id AND x.type='received')
      ORDER BY n.due_at NULLS LAST,n.created_at DESC,n.id LIMIT $2`, [school, LIMIT]);
    return bounded(rows.rows.map(row => ({ id: row.id, kind: 'notice',
      title: `${row.student_name}：${row.title}`, dueAt: iso(row.due_at), status: 'pending_receipt' })));
  },
  async upcoming_appointments(client, school) {
    const rows = await client.query<{ id: string; class_name: string; starts_at: Date; status: string }>(`
      SELECT a.id,c.name AS class_name,sl.starts_at,a.status FROM core.appointments a
      JOIN core.appointment_slots sl ON sl.school_id=a.school_id AND sl.id=a.slot_id
      JOIN core.classes c ON c.school_id=sl.school_id AND c.id=sl.class_id
      WHERE a.school_id=$1 AND a.guardian_id=core.actor() AND a.status='confirmed' AND sl.starts_at > clock_timestamp()
      ORDER BY sl.starts_at,a.id LIMIT $2`, [school, LIMIT]);
    return bounded(rows.rows.map(row => ({ id: row.id, kind: 'appointment',
      title: `${row.class_name}预约`, dueAt: iso(row.starts_at), status: row.status })));
  },
  async my_applications(client, school) {
    const rows = await client.query<{ id: string; kind: string; label: string | null; status: string; created_at: Date }>(`
      SELECT id,'privacy_request' AS kind,type AS label,status,created_at FROM core.privacy_requests
        WHERE school_id=$1 AND actor_id=core.actor() AND status IN ('received','in_review','needs_verification')
      UNION ALL
      SELECT id,'aid_application',category,status,created_at FROM core.aid_applications
        WHERE school_id=$1 AND applicant_id=core.actor() AND status IN ('submitted','reviewing','needs_supplement','appealed')
      UNION ALL
      SELECT id,'content_report',NULL::text,status,created_at FROM core.content_reports
        WHERE school_id=$1 AND reporter_id=core.actor() AND status IN ('pending','appealed')
        -- 举报只在调用人现在还能看到该通知时继续出现
        AND EXISTS (SELECT 1 FROM core.notifications n WHERE n.school_id=core.content_reports.school_id
          AND n.id=core.content_reports.notice_id)
      ORDER BY created_at DESC,id LIMIT $2`, [school, LIMIT]);
    return bounded(rows.rows.map(row => ({ id: row.id, kind: row.kind, dueAt: null, status: row.status,
      title: row.kind === 'privacy_request' ? `${privacyTypeNames[row.label ?? ''] ?? '权利'}申请`
        : row.kind === 'aid_application' ? `${aidCategoryLabels[row.label as keyof typeof aidCategoryLabels] ?? '资助'}申请`
        : '内容举报' })));
  },
  async leave_drafts(client, school) {
    const rows = await client.query<{ id: string; starts_at: Date; status: string }>(`
      SELECT id,starts_at,status FROM core.leave_requests
      WHERE school_id=$1 AND applicant_id=core.actor() AND status='draft'
      ORDER BY updated_at DESC,id LIMIT $2`, [school, LIMIT]);
    return bounded(rows.rows.map(row => ({ id: row.id, kind: 'leave_draft', title: '请假草稿',
      dueAt: iso(row.starts_at), status: row.status })));
  },
};

// 共用一个租户事务；每个分区单独 SAVEPOINT
async function loadSections(client: PoolClient, school: string, role: 'teacher' | 'guardian'): Promise<MyTodaySection[]> {
  const sections: MyTodaySection[] = [];
  for (const key of myTodayRoleSections[role]) {
    const label = myTodaySectionLabels[key];
    const savepoint = `my_today_${key}`;
    await client.query(`SAVEPOINT ${savepoint}`);
    try {
      const result = await loaders[key](client, school, role);
      await client.query(`RELEASE SAVEPOINT ${savepoint}`);
      sections.push({ key, label, items: result.items, truncated: result.truncated, unavailable: false });
    } catch (error) {
      // 会话过期整个失败，其他错误只标记当前分区
      if (error instanceof ApiFailure && error.getStatus() === 401) throw error;
      await client.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
      await client.query(`RELEASE SAVEPOINT ${savepoint}`);
      sections.push({ key, label, items: [], truncated: false, unavailable: true });
    }
  }
  return sections;
}

export async function getMyToday(identity: Identity, raw: unknown): Promise<MyTodayView> {
  const query = myTodayQuerySchema.parse(raw);
  for (const school of query.schoolId ? [query.schoolId] : syntheticSchools()) {
    try {
      return await schoolTransaction(school, identity, async (client, role: 'teacher' | 'guardian') => ({
        role, sections: await loadSections(client, school, role),
      }));
    } catch (error) {
      if (error instanceof ApiFailure && error.code === 'NOT_FOUND') continue;
      throw error;
    }
  }
  throw invisible();
}