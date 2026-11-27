import type { PoolClient, Client } from 'pg';
import { protectedSeedIds as ids } from '../../contracts/src/protected.js';
import { seedIds } from '../../contracts/src/index.js';

const A = seedIds.schoolA;
const B = seedIds.schoolB;
const id = (n: number) => `80000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const at = (days: number, hours = 0) => new Date(Date.now() + days * 86400000 + hours * 3600000);

async function add(client: PoolClient | Client, table: string, columns: string[], rows: unknown[][]): Promise<void> {
  if (!rows.length) return;
  const params: unknown[] = [];
  const tuples = rows.map(row => `(${row.map(value => { params.push(value); return `$${params.length}`; }).join(',')})`);
  await client.query(`INSERT INTO ${table} (${columns.join(',')}) VALUES ${tuples.join(',')} ON CONFLICT DO NOTHING`, params);
}

/** 把旧种子里的“示例·”前缀去掉，重复执行无副作用 */
export async function alignDemoActorNames(client: PoolClient | Client, registryChecksum: string): Promise<void> {
  const done = await client.query("SELECT 1 FROM protection_meta.migrations WHERE name='demo_names_v1'");
  if (done.rowCount) return;
  await client.query("UPDATE protection.actors SET display_name=replace(display_name,'示例·','') WHERE display_name LIKE '示例·%'");
  await client.query("UPDATE protection_meta.migrations SET checksum=$1 WHERE name='synthetic_registry_v1'", [registryChecksum]);
  await client.query("INSERT INTO protection_meta.migrations(name,checksum) VALUES ('demo_names_v1','production-style-demo-names-v1')");
}

/** 四个学段代表个案，仅开发环境使用 */
export async function seedDemoProtectedData(client: PoolClient | Client): Promise<void> {
  if (process.env.NODE_ENV === 'production') throw new Error('Protected demo seeding is not available in production');
  const seeded = await client.query("SELECT 1 FROM protection_meta.migrations WHERE name='demo_seed_v1'");
  if (seeded.rowCount) return;

  const cases = { waiting: id(2001), progress: id(2002), review: id(2003), appealed: id(2004) };
  await add(client, 'protection.cases', ['school_id', 'id', 'student_actor_id', 'status', 'version', 'round', 'owner_id', 'submitted_at', 'updated_at', 'received_at'], [
    [A, cases.waiting, ids.studentActorA, 'waiting', 1, 1, null, at(-1), at(-1), null],
    [A, cases.progress, ids.studentActorA, 'in_progress', 2, 1, ids.protectorA, at(-6), at(-2), at(-5)],
    [A, cases.review, ids.studentActorA, 'review_pending', 3, 1, ids.protectorA, at(-12), at(-3), at(-11)],
    [B, cases.appealed, ids.studentActorB, 'appealed', 4, 2, ids.protectorB, at(-20), at(-2), at(-19)],
  ]);
  await add(client, 'protection.case_conflicts', ['school_id', 'case_id', 'actor_id'], [
    [A, cases.progress, ids.teacherA], [A, cases.progress, ids.guardianA],
    [A, cases.review, ids.teacherA], [A, cases.review, ids.guardianA],
  ]);
  await add(client, 'protection.case_access', ['school_id', 'id', 'case_id', 'actor_id', 'approved_by', 'permission', 'expires_at'], [
    [A, id(2201), cases.progress, ids.protectorA, ids.protectorA2, 'write', at(0, 12)],
    [A, id(2202), cases.review, ids.protectorA, ids.protectorA2, 'write', at(0, 12)],
    [B, id(2203), cases.appealed, ids.protectorB, ids.protectorB, 'write', at(0, 12)],
  ]);
  await add(client, 'protection.entries', ['school_id', 'id', 'case_id', 'author_id', 'kind', 'text', 'initial', 'round', 'created_at'], [
    [A, id(2101), cases.waiting, ids.studentActorA, 'statement', '最近在班里被同学起了外号，我很难过，希望有人帮我处理。', true, 1, at(-1)],
    [A, id(2102), cases.progress, ids.studentActorA, 'statement', '课间有同学反复拿我的文具，我说了不要，他还是拿。', true, 1, at(-6)],
    [A, id(2103), cases.progress, ids.protectorA, 'observation', '已分别与班主任和两名在场同学沟通，初步了解事情经过。', false, 1, at(-4)],
    [A, id(2104), cases.progress, ids.protectorA, 'protection_action', '已安排双方在保护专员陪同下当面沟通，并约定一周后回访。', false, 1, at(-2)],
    [A, id(2105), cases.review, ids.studentActorA, 'statement', '午休时有人故意把我的书碰到地上，还笑了。', true, 1, at(-12)],
    [A, id(2106), cases.review, ids.protectorA, 'observation', '已查看午休值班记录，并和值班教师核对时间。', false, 1, at(-9)],
    [A, id(2107), cases.review, ids.protectorA, 'review', '已与相关学生和家长沟通，班级增加午休巡视。', false, 1, at(-4)],
    [A, id(2108), cases.review, ids.studentActorA, 'response', '这几天没有再发生，我愿意继续观察。', false, 1, at(-3)],
    [B, id(2109), cases.appealed, ids.studentActorB, 'statement', '体育课后有同学推我，我希望学校重新了解情况。', true, 1, at(-20)],
    [B, id(2110), cases.appealed, ids.protectorB, 'review', '已访谈在场学生并记录，原处理为双方口头道歉。', false, 1, at(-10)],
    [B, id(2111), cases.appealed, ids.studentActorB, 'response', '我不太认可这个处理，因为对方没有说明以后怎么做。', false, 1, at(-8)],
    [B, id(2112), cases.appealed, ids.studentActorB, 'appeal', '希望重新讨论后续约定，并请对方明确不再推人。', false, 2, at(-2)],
  ]);

  await client.query("INSERT INTO protection_meta.migrations(name,checksum) VALUES ('demo_seed_v1','protected-full-feature-demo-v1')");
}