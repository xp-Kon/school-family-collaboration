import type { PoolClient, Client } from 'pg';
import { seedIds } from '../../contracts/src/index.js';

/** 只追加，不重置已有身份与授权 */
export async function seedD3(client: PoolClient | Client): Promise<void> {
  const seeded = await client.query("SELECT 1 FROM stsf_meta.migrations WHERE name='synthetic_seed_d3_v1'");
  if (seeded.rowCount) return;
  const extendedTeacher = '40000000-0000-4000-8000-000000000006';
  await client.query(`INSERT INTO auth.accounts(id,actor_key,display_name) VALUES ($1,'teacher-a2','许老师') ON CONFLICT DO NOTHING`, [extendedTeacher]);
  await client.query(`INSERT INTO core.memberships(school_id,id,user_id,display_name,role) VALUES ($1,$2,$2,'许老师','teacher') ON CONFLICT DO NOTHING`, [seedIds.schoolA, extendedTeacher]);
  await client.query('INSERT INTO core.teaching_assignments(school_id,teacher_id,class_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [seedIds.schoolA, extendedTeacher, seedIds.classA]);
  for (const school of [seedIds.schoolA, seedIds.schoolB]) {
    await client.query(`INSERT INTO core.leave_policies(school_id,version,timezone,term_starts_at,term_ends_at,standard_max_hours,extended_max_hours)
      VALUES ($1,'synthetic-leave-v1','Asia/Shanghai','2026-09-01T00:00:00+08:00','2027-02-01T00:00:00+08:00',72,720) ON CONFLICT DO NOTHING`, [school]);
  }
  for (const [school, classId, teacher, tier] of [
    [seedIds.schoolA, seedIds.classA, '40000000-0000-4000-8000-000000000001', 'standard'],
    [seedIds.schoolA, seedIds.classA, extendedTeacher, 'extended'],
    [seedIds.schoolB, seedIds.classB, '40000000-0000-4000-8000-000000000004', 'extended'],
  ]) {
    await client.query(`INSERT INTO core.leave_policy_reviewers(school_id,policy_version,class_id,user_id,tier)
      VALUES ($1,'synthetic-leave-v1',$2,$3,$4) ON CONFLICT DO NOTHING`, [school, classId, teacher, tier]);
  }
  await client.query("INSERT INTO stsf_meta.migrations(name,checksum) VALUES ('synthetic_seed_d3_v1','additive-policy-and-extended-reviewer-v1')");
}
