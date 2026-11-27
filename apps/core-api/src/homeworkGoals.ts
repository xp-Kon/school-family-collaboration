import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import {
  homeworkGoalCloseSchema, homeworkGoalInputSchema, homeworkGoalRangeQuerySchema,
  type HomeworkGoalList, type HomeworkGoalView,
} from '../../../packages/contracts/src/index.js';
import { idempotent, requireIdempotencyKey } from './notifications.js';
import { invisible, schoolTransaction, uuid, type Identity } from './security.js';
import { mapSqlState } from './db-errors.js';

type Operation = 'create' | 'close';
const events: Record<Operation, string> = {
  create: 'homework.goal_created',
  close: 'homework.goal_closed',
};

interface GoalRow {
  id: string; class_id: string; class_name: string; subject: string; title: string;
  description: string | null; starts_on: string; ends_on: string;
  owner_id: string; owner_name: string; status: 'active' | 'closed'; version: number; created_at: Date;
}

async function withTenant<T>(school: string, identity: Identity,
  work: (client: PoolClient, role: 'teacher' | 'guardian') => Promise<T>): Promise<T> {
  try {
    return await schoolTransaction(school, identity, work);
  } catch (error) {
    return mapSqlState(error);
  }
}
async function command(client: PoolClient, school: string, op: Operation, target: string, expected: number,
  data: unknown, requestId: string): Promise<string> {
  const result = await client.query<{ id: string }>('SELECT core.homework_goal_command($1,$2,$3,$4,$5::jsonb,$6,$7) AS id',
    [school, op, target, expected, JSON.stringify(data), requestId, events[op]]);
  return result.rows[0]!.id;
}
async function classAccess(client: PoolClient, school: string, classId: string, identity: Identity,
  role: 'teacher' | 'guardian'): Promise<void> {
  if (role === 'teacher') {
    const check = await client.query('SELECT 1 WHERE core.teaches($1,$2)', [school, classId]);
    if (!check.rowCount) throw invisible();
    return;
  }
  const check = await client.query(`SELECT 1 FROM core.students st WHERE st.school_id=$1 AND st.class_id=$2
    AND st.active AND core.linked($1,st.id,$3)`, [school, classId, identity.userId]);
  if (!check.rowCount) throw invisible();
}
async function goalRow(client: PoolClient, school: string, id: string): Promise<GoalRow> {
  const result = await client.query<GoalRow>('SELECT * FROM core.homework_goal_context($1,$2)', [school, id]);
  if (!result.rows[0]) throw invisible();
  return result.rows[0];
}
function goalView(school: string, row: GoalRow, identity: Identity): HomeworkGoalView {
  return {
    id: row.id, schoolId: school, classId: row.class_id, className: row.class_name, subject: row.subject,
    title: row.title, description: row.description, startsOn: row.starts_on, endsOn: row.ends_on,
    ownerId: row.owner_id, ownerName: row.owner_name, status: row.status, version: row.version,
    createdAt: row.created_at.toISOString(), canClose: row.status === 'active' && row.owner_id === identity.userId,
  };
}

export async function listHomeworkGoals(school: string, identity: Identity, raw: unknown): Promise<HomeworkGoalList> {
  const query = homeworkGoalRangeQuerySchema.parse(raw);
  return withTenant(school, identity, async (client, role) => {
    await classAccess(client, school, query.classId, identity, role);
    // 先由 RLS 缩页，再逐行过上下文函数，权限中途变了就隐藏而不是泄出
    const ids = await client.query<{ id: string }>(`SELECT id FROM core.homework_goals
      WHERE school_id=$1 AND class_id=$2 AND ($3::date IS NULL OR ends_on>=$3::date)
        AND ($4::date IS NULL OR starts_on<=$4::date) ORDER BY starts_on,id`,
      [school, query.classId, query.from ?? null, query.to ?? null]);
    const items: HomeworkGoalView[] = [];
    for (const entry of ids.rows) items.push(goalView(school, await goalRow(client, school, entry.id), identity));
    return { items };
  });
}
export async function createHomeworkGoal(school: string, identity: Identity, raw: unknown,
  key: string | undefined, requestId: string): Promise<HomeworkGoalView> {
  const input = homeworkGoalInputSchema.parse(raw);
  return withTenant(school, identity, async (client, role) => {
    if (role !== 'teacher') throw invisible();
    await classAccess(client, school, input.classId, identity, role);
    requireIdempotencyKey(key);
    const result = await idempotent(client, school, identity, 'POST /homework-goals', key, input, async () => {
      const id = randomUUID();
      await command(client, school, 'create', id, 0, input, requestId);
      return { id };
    });
    return goalView(school, await goalRow(client, school, result.id!), identity);
  });
}
export async function closeHomeworkGoal(school: string, id: string, identity: Identity, raw: unknown,
  key: string | undefined, requestId: string): Promise<HomeworkGoalView> {
  uuid.parse(id);
  return withTenant(school, identity, async (client, role) => {
    if (role !== 'teacher') throw invisible();
    const input = homeworkGoalCloseSchema.parse(raw);
    requireIdempotencyKey(key);
    await idempotent(client, school, identity, `POST /homework-goals/${id}/close`, key, input, async () => {
      await command(client, school, 'close', id, input.expectedVersion, input, requestId);
      return { id };
    });
    return goalView(school, await goalRow(client, school, id), identity);
  });
}
