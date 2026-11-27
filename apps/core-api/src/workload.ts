import type { PoolClient } from 'pg';
import {
  workloadPolicy, workloadQuerySchema,
  type Capability, type HomeworkConflictDay, type Role, type WorkloadSummary,
} from '../../../packages/contracts/src/index.js';
import { invisible, schoolTransaction, type Identity } from './security.js';
import { mapSqlState } from './db-errors.js';

const transaction = <T>(school: string, identity: Identity,
  work: (client: PoolClient, capability: Capability, role: Role) => Promise<T>): Promise<T> =>
  schoolTransaction(school, identity, work).catch(mapSqlState);

function dates(from: string, to: string): string[] {
  const result: string[] = [];
  const end = Date.parse(`${to}T00:00:00Z`);
  for (let cursor = Date.parse(`${from}T00:00:00Z`); cursor <= end; cursor += 86_400_000) {
    result.push(new Date(cursor).toISOString().slice(0, 10));
  }
  return result;
}
function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}
// 整数均分，多出的分钟给前几天
function spread(total: number, dayCount: number): number[] {
  const base = Math.floor(total / dayCount);
  const remainder = total % dayCount;
  return Array.from({ length: dayCount }, (_, index) => base + (index < remainder ? 1 : 0));
}

interface HomeworkRow {
  id: string; class_id: string; class_name: string;
  due_from: string; due_to: string; minutes_min: number; minutes_max: number;
}
interface ConflictAccumulator {
  classId: string; className: string; date: string; minutesMin: number; minutesMax: number;
}

async function pendingCount(client: PoolClient, sql: string, school: string): Promise<number> {
  const result = await client.query<{ count: number }>(sql, [school]);
  return result.rows[0]!.count;
}

export async function getWorkload(school: string, identity: Identity, raw: unknown): Promise<WorkloadSummary> {
  const query = workloadQuerySchema.parse(raw);
  return transaction(school, identity, async (client, capability, role) => {
    if (capability !== 'teacher') throw invisible();
    const window = query.windowDays;

    const todayRow = await client.query<{ today: string }>(
      "SELECT (now() AT TIME ZONE 'Asia/Shanghai')::date::text AS today");
    const rangeStart = todayRow.rows[0]!.today;
    const rangeEnd = addDays(rangeStart, window - 1);

    const work = await client.query<{ total: number; overdue: number; due_soon: number }>(
      `SELECT count(*)::int AS total,
        count(*) FILTER (WHERE due_at < now())::int AS overdue,
        count(*) FILTER (WHERE due_at >= now() AND due_at <= now() + make_interval(days => $2::int))::int AS due_soon
       FROM core.work_items WHERE school_id=$1 AND state='open'`, [school, window]);
    const workRow = work.rows[0]!;

    const pendingLeaveApprovals = await pendingCount(client,
      "SELECT count(*)::int AS count FROM core.leave_requests WHERE school_id=$1 AND status='pending'", school);
    const pendingAidReviews = await pendingCount(client,
      `SELECT count(*)::int AS count FROM core.aid_applications WHERE school_id=$1
        AND status IN ('submitted','reviewing','needs_supplement','appealed')`, school);
    const pendingPrivacyReviews = await pendingCount(client,
      `SELECT count(*)::int AS count FROM core.privacy_requests WHERE school_id=$1
        AND status IN ('received','in_review','needs_verification')`, school);
    const pendingContentReports = await pendingCount(client,
      "SELECT count(*)::int AS count FROM core.content_reports WHERE school_id=$1 AND status IN ('pending','appealed')", school);
    const notices = await client.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM core.notifications WHERE school_id=$1 AND status='published'
        AND due_at >= now() AND due_at <= now() + make_interval(days => $2::int)`, [school, window]);

    const homework = await client.query<HomeworkRow>(
      `SELECT a.id,a.class_id,c.name AS class_name,a.due_from::text AS due_from,a.due_to::text AS due_to,
         a.minutes_min,a.minutes_max
       FROM core.homework_assignments a
       JOIN core.classes c ON c.school_id=a.school_id AND c.id=a.class_id
       WHERE a.school_id=$1 AND a.status='published' AND a.due_to>=$2::date AND a.due_from<=$3::date
       ORDER BY a.due_from,a.id`, [school, rangeStart, rangeEnd]);
    const range = dates(rangeStart, rangeEnd);
    const allowed = new Set(range);
    const totals = new Map<string, ConflictAccumulator>();
    for (const row of homework.rows) {
      const span = dates(row.due_from, row.due_to);
      const minShares = spread(row.minutes_min, span.length);
      const maxShares = spread(row.minutes_max, span.length);
      for (const [index, date] of span.entries()) {
        if (!allowed.has(date)) continue;
        const key = `${row.class_id}|${date}`;
        const day = totals.get(key) ?? { classId: row.class_id, className: row.class_name, date,
          minutesMin: 0, minutesMax: 0 };
        day.minutesMin += minShares[index]!;
        day.minutesMax += maxShares[index]!;
        totals.set(key, day);
      }
    }
    const threshold = workloadPolicy.homeworkThresholdMinutes;
    const homeworkConflictDays: HomeworkConflictDay[] = [...totals.values()]
      .filter(day => day.minutesMin > threshold)
      .sort((left, right) => left.date.localeCompare(right.date)
        || left.className.localeCompare(right.className, 'zh-CN')
        || left.classId.localeCompare(right.classId))
      .slice(0, 200)
      .map(day => ({ classId: day.classId, className: day.className, date: day.date,
        minutesMin: day.minutesMin, minutesMax: day.minutesMax, threshold, over: true }));

    return {
      schoolId: school,
      asOf: new Date().toISOString(),
      timezone: workloadPolicy.timezone,
      windowDays: window,
      scope: role === 'school_admin' ? 'school' : 'classes',
      openWorkItems: { total: workRow.total, overdue: workRow.overdue, dueSoon: workRow.due_soon },
      pendingLeaveApprovals,
      pendingAidReviews,
      pendingPrivacyReviews,
      pendingContentReports,
      dueNotices: notices.rows[0]!.count,
      homeworkConflictDays,
      notice: workloadPolicy.notice,
    };
  });
}
