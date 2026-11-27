import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import {
  workloadBudgetUpdateSchema, workloadConflictConfirmSchema, workloadConflictOpenSchema,
  workloadInsightsPolicy, workloadInsightsQuerySchema, workloadRuleSandboxSchema,
  type WorkloadBudgetView, type WorkloadConflictGraph, type WorkloadConflictReviewView,
  type WorkloadInsightAggregate, type WorkloadInsights, type WorkloadInsightWindow,
  type WorkloadRuleSandboxResult, type WorkloadRuleSandboxRow,
} from '../../../packages/contracts/src/workloadInsights.js';
import { idempotent, requireIdempotencyKey } from './notifications.js';
import { invisible, schoolTransaction, uuid, type Identity } from './security.js';
import { mapSqlState } from './db-errors.js';

interface BudgetRow {
  class_id: string; class_name: string; weekly_minutes: number; version: number;
  updated_by: string; updated_by_name: string; created_at: Date; updated_at: Date;
}
interface ReviewRow {
  id: string; class_id: string; class_name: string; conflict_date: string;
  state: 'open' | 'confirmed'; opened_by: string; opened_by_name: string; opened_note: string;
  confirmed_by: string | null; confirmed_by_name: string | null; confirmed_at: Date | null;
  version: number; created_at: Date; teaches: boolean;
}
interface SandboxRow {
  class_id: string; class_name: string; date: string; minutes_min: number; minutes_max: number;
}

async function withTenant<T>(school: string, identity: Identity,
  work: (client: PoolClient, capability: 'teacher' | 'guardian' | 'student') => Promise<T>): Promise<T> {
  try {
    return await schoolTransaction(school, identity, work);
  } catch (error) {
    return mapSqlState(error);
  }
}

function shanghaiToday(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' })
    .format(new Date());
}
function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

async function budgetRows(client: PoolClient, school: string): Promise<BudgetRow[]> {
  const result = await client.query<BudgetRow>(`SELECT b.class_id,c.name AS class_name,b.weekly_minutes,b.version,
      b.updated_by,m.display_name AS updated_by_name,b.created_at,b.updated_at
    FROM core.workload_budgets b
    JOIN core.classes c ON c.school_id=b.school_id AND c.id=b.class_id
    JOIN core.memberships m ON m.school_id=b.school_id AND m.user_id=b.updated_by
    WHERE b.school_id=$1 ORDER BY c.name,b.class_id`, [school]);
  return result.rows;
}
function budgetView(school: string, row: BudgetRow): WorkloadBudgetView {
  return {
    schoolId: school, classId: row.class_id, className: row.class_name,
    weeklyMinutes: row.weekly_minutes, version: row.version,
    updatedBy: row.updated_by, updatedByName: row.updated_by_name,
    createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString(), referenceOnly: true,
  };
}
async function budgetRow(client: PoolClient, school: string, classId: string): Promise<BudgetRow> {
  const rows = (await budgetRows(client, school)).filter(row => row.class_id === classId);
  if (!rows[0]) throw invisible();
  return rows[0];
}
async function scopeOf(client: PoolClient, school: string, identity: Identity): Promise<'school' | 'classes'> {
  const result = await client.query<{ role: string }>(
    'SELECT role FROM core.memberships WHERE school_id=$1 AND user_id=$2', [school, identity.userId]);
  return result.rows[0]?.role === 'school_admin' ? 'school' : 'classes';
}

async function reviewRows(client: PoolClient, school: string, from: string, to: string): Promise<ReviewRow[]> {
  const result = await client.query<ReviewRow>(`SELECT r.id,r.class_id,c.name AS class_name,
      to_char(r.conflict_date,'YYYY-MM-DD') AS conflict_date,r.state,
      r.opened_by,om.display_name AS opened_by_name,r.opened_note,
      r.confirmed_by,cm.display_name AS confirmed_by_name,r.confirmed_at,r.version,r.created_at,
      core.teaches(r.school_id,r.class_id) AS teaches
    FROM core.workload_conflict_reviews r
    JOIN core.classes c ON c.school_id=r.school_id AND c.id=r.class_id
    JOIN core.memberships om ON om.school_id=r.school_id AND om.user_id=r.opened_by
    LEFT JOIN core.memberships cm ON cm.school_id=r.school_id AND cm.user_id=r.confirmed_by
    WHERE r.school_id=$1 AND r.conflict_date BETWEEN $2::date AND $3::date
    ORDER BY r.conflict_date,r.class_id,r.id`, [school, from, to]);
  return result.rows;
}
function reviewView(school: string, row: ReviewRow, identity: Identity): WorkloadConflictReviewView {
  return {
    id: row.id, schoolId: school, classId: row.class_id, className: row.class_name,
    conflictDate: row.conflict_date, state: row.state,
    openedBy: row.opened_by, openedByName: row.opened_by_name, openedNote: row.opened_note,
    confirmedBy: row.confirmed_by, confirmedByName: row.confirmed_by_name,
    confirmedAt: row.confirmed_at ? row.confirmed_at.toISOString() : null,
    version: row.version, createdAt: row.created_at.toISOString(),
    canConfirm: row.state === 'open' && row.teaches && row.opened_by !== identity.userId,
    doubleReviewRequired: true,
  };
}
async function reviewRow(client: PoolClient, school: string, id: string, identity: Identity): Promise<WorkloadConflictReviewView> {
  const row = (await reviewRows(client, school, '0001-01-01', '9999-12-31')).find(entry => entry.id === id);
  if (!row) throw invisible();
  return reviewView(school, row, identity);
}

async function teachesClass(client: PoolClient, school: string, classId: string): Promise<boolean> {
  const check = await client.query('SELECT 1 FROM core.classes WHERE school_id=$1 AND id=$2 AND core.teaches($1,id)',
    [school, classId]);
  return !!check.rowCount;
}

export async function getWorkloadInsights(school: string, identity: Identity, raw: unknown): Promise<WorkloadInsights> {
  const query = workloadInsightsQuerySchema.parse(raw);
  const windowDays = query.windowDays as WorkloadInsightWindow;
  return withTenant(school, identity, async (client, capability) => {
    if (capability !== 'teacher') throw invisible();
    const aggregate = await client.query<{ insights: WorkloadInsightAggregate }>(
      'SELECT core.workload_insights($1,$2) AS insights', [school, windowDays]);
    const data = aggregate.rows[0]!.insights;
    const graph = await client.query<{ graph: WorkloadConflictGraph }>(
      'SELECT core.workload_conflict_graph($1,$2) AS graph', [school, windowDays]);
    const budgets = (await budgetRows(client, school)).map(row => budgetView(school, row));
    const reviews = (await reviewRows(client, school, data.windowStart, data.windowEnd))
      .map(row => reviewView(school, row, identity));
    const scope = await scopeOf(client, school, identity);
    return {
      ...data, schoolId: school, asOf: new Date().toISOString(), scope,
      budgets, reviews, conflictGraph: graph.rows[0]!.graph,
      notices: {
        budget: workloadInsightsPolicy.budgetNotice,
        privacy: workloadInsightsPolicy.privacyNotice,
        sandbox: workloadInsightsPolicy.sandboxNotice,
        noAutoAdjust: workloadInsightsPolicy.noAutoAdjust,
      },
    };
  });
}

export async function putWorkloadBudget(school: string, classId: string, identity: Identity, raw: unknown,
  key: string | undefined, requestId: string): Promise<WorkloadBudgetView> {
  uuid.parse(classId);
  const input = workloadBudgetUpdateSchema.parse(raw);
  return withTenant(school, identity, async (client, capability) => {
    if (capability !== 'teacher') throw invisible();
    if (!await teachesClass(client, school, classId)) throw invisible();
    requireIdempotencyKey(key);
    await idempotent(client, school, identity, `PUT /workload-budgets/${classId}`, key, input, async () => {
      await client.query('SELECT core.workload_budget_command($1,$2,$3,$4,$5,$6)',
        [school, classId, input.expectedVersion, input.weeklyMinutes, requestId, 'workload.budget_updated']);
      return { id: classId };
    });
    return budgetView(school, await budgetRow(client, school, classId));
  });
}

export async function openWorkloadConflict(school: string, identity: Identity, raw: unknown,
  key: string | undefined, requestId: string): Promise<WorkloadConflictReviewView> {
  const input = workloadConflictOpenSchema.parse(raw);
  return withTenant(school, identity, async (client, capability) => {
    if (capability !== 'teacher') throw invisible();
    if (!await teachesClass(client, school, input.classId)) throw invisible();
    requireIdempotencyKey(key);
    const result = await idempotent(client, school, identity, 'POST /workload-conflicts', key, input, async () => {
      const id = randomUUID();
      await client.query('SELECT core.workload_conflict_review_command($1,$2,$3,$4,$5::jsonb,$6,$7)',
        [school, id, 'open', 0, JSON.stringify(input), requestId, 'workload.conflict_opened']);
      return { id };
    });
    return reviewRow(client, school, result.id!, identity);
  });
}

export async function confirmWorkloadConflict(school: string, id: string, identity: Identity, raw: unknown,
  key: string | undefined, requestId: string): Promise<WorkloadConflictReviewView> {
  uuid.parse(id);
  const input = workloadConflictConfirmSchema.parse(raw);
  return withTenant(school, identity, async (client, capability) => {
    if (capability !== 'teacher') throw invisible();
    requireIdempotencyKey(key);
    await idempotent(client, school, identity, `POST /workload-conflicts/${id}/confirm`, key, input, async () => {
      await client.query('SELECT core.workload_conflict_review_command($1,$2,$3,$4,$5::jsonb,$6,$7)',
        [school, id, 'confirm', input.expectedVersion, JSON.stringify(input), requestId, 'workload.conflict_confirmed']);
      return { id };
    });
    return reviewRow(client, school, id, identity);
  });
}

// 用提议的阈值重算受影响的班级日，不写库
export async function sandboxWorkloadRule(school: string, identity: Identity, raw: unknown): Promise<WorkloadRuleSandboxResult> {
  const input = workloadRuleSandboxSchema.parse(raw);
  return withTenant(school, identity, async (client, capability) => {
    if (capability !== 'teacher') throw invisible();
    const start = shanghaiToday();
    const end = addDays(start, input.windowDays - 1);
    const rows = await client.query<SandboxRow>(`WITH visible AS (
        SELECT c.id,c.name FROM core.classes c WHERE c.school_id=$1 AND core.teaches($1,c.id)
      ), assignments AS (
        SELECT a.id,a.class_id,a.minutes_min,a.minutes_max,a.due_from,a.due_to,(a.due_to-a.due_from+1) AS span
        FROM core.homework_assignments a JOIN visible v ON v.id=a.class_id
        WHERE a.school_id=$1 AND a.status='published' AND a.due_to>=$2::date AND a.due_from<=$3::date
      ), daily AS (
        SELECT a.class_id,g.day::date AS day,
          a.minutes_min / a.span
            + CASE WHEN (g.day::date - a.due_from) < (a.minutes_min % a.span) THEN 1 ELSE 0 END AS minutes_min,
          a.minutes_max / a.span
            + CASE WHEN (g.day::date - a.due_from) < (a.minutes_max % a.span) THEN 1 ELSE 0 END AS minutes_max
        FROM assignments a
        CROSS JOIN LATERAL generate_series(greatest(a.due_from,$2::date)::timestamp,
          least(a.due_to,$3::date)::timestamp,interval '1 day') AS g(day)
        WHERE g.day::date BETWEEN $2::date AND $3::date
      ), class_days AS (
        SELECT class_id,day,sum(minutes_min)::int AS minutes_min,sum(minutes_max)::int AS minutes_max
        FROM daily GROUP BY class_id,day
      )
      SELECT cd.class_id,v.name AS class_name,to_char(cd.day,'YYYY-MM-DD') AS date,
        cd.minutes_min,cd.minutes_max
      FROM class_days cd JOIN visible v ON v.id=cd.class_id
      WHERE cd.minutes_min>$4
      ORDER BY cd.day,v.name,cd.class_id`, [school, start, end, input.thresholdMinutes]);
    const sample: WorkloadRuleSandboxRow[] = rows.rows.slice(0, 10).map(row => ({
      classId: row.class_id, className: row.class_name, date: row.date,
      minutesMin: row.minutes_min, minutesMax: row.minutes_max,
    }));
    return {
      simulated: true, applied: false,
      policyVersion: workloadInsightsPolicy.version,
      thresholdMinutes: input.thresholdMinutes,
      windowDays: input.windowDays as WorkloadInsightWindow,
      windowStart: start, windowEnd: end,
      affectedClassDays: rows.rows.length,
      classesAffected: new Set(rows.rows.map(row => row.class_id)).size,
      sample,
      notice: workloadInsightsPolicy.sandboxNotice,
    };
  });
}