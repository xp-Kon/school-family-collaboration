import type { Client, PoolClient } from 'pg';
import { seedIds } from '../../contracts/src/index.js';

const adminA = '40000000-0000-4000-8000-000000000007';
const adminB = '40000000-0000-4000-8000-000000000008';
const gradeLeadA = '40000000-0000-4000-8000-000000000009';
const healthA = '40000000-0000-4000-8000-000000000010';
const committeeA = '40000000-0000-4000-8000-000000000011';
const studentA = '40000000-0000-4000-8000-000000000012';
const classAJunior = '20000000-0000-4000-8000-000000000004';
const committeeLink = '50000000-0000-4000-8000-000000000005';
const committeeLinkV2 = '50000000-0000-4000-8000-000000000006';

const people = [
  [adminA, 'admin-a', '杜校务', seedIds.schoolA, 'school_admin'],
  [adminB, 'admin-b', '孙校务', seedIds.schoolB, 'school_admin'],
  [gradeLeadA, 'grade-lead-a', '何年级', seedIds.schoolA, 'grade_lead'],
  [healthA, 'health-a', '郑校医', seedIds.schoolA, 'health_worker'],
  [committeeA, 'committee-a', '韩家委', seedIds.schoolA, 'parent_committee'],
  [studentA, 'student-a', '林小禾', seedIds.schoolA, 'student'],
] as const;

/** 只补新的演示角色，不重置已有身份和业务数据 */
export async function seedIdentity(client: PoolClient | Client): Promise<void> {
  const seeded = await client.query("SELECT 1 FROM stsf_meta.migrations WHERE name='synthetic_seed_identity_v1'");
  if (!seeded.rowCount) {
    await client.query("UPDATE core.classes SET stage='primary',grade=1 WHERE school_id=$1 AND id=ANY($2::uuid[])",
      [seedIds.schoolA, [seedIds.classA, seedIds.classAOther]]);
    await client.query("UPDATE core.classes SET stage='primary',grade=2 WHERE school_id=$1 AND id=$2", [seedIds.schoolB, seedIds.classB]);
    await client.query(`INSERT INTO core.classes(school_id,id,name,stage,grade) VALUES ($1,$2,'七年级一班','junior',1)
      ON CONFLICT DO NOTHING`, [seedIds.schoolA, classAJunior]);
    for (const [id, actorKey, displayName, school, role] of people) {
      await client.query('INSERT INTO auth.accounts(id,actor_key,display_name) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING',
        [id, actorKey, displayName]);
      await client.query('INSERT INTO core.memberships(school_id,id,user_id,display_name,role) VALUES ($1,$2,$2,$3,$4) ON CONFLICT DO NOTHING',
        [school, id, displayName, role]);
    }
    await client.query(`INSERT INTO core.grade_assignments(school_id,id,user_id,stage,grade) VALUES ($1,$2,$3,'primary',1)
      ON CONFLICT DO NOTHING`, [seedIds.schoolA, '60000000-0000-4000-8000-000000000001', gradeLeadA]);
    await client.query(`INSERT INTO core.student_accounts(school_id,student_id,user_id) VALUES ($1,$2,$3)
      ON CONFLICT DO NOTHING`, [seedIds.schoolA, seedIds.studentA, studentA]);
    await client.query("INSERT INTO stsf_meta.migrations(name,checksum) VALUES ('synthetic_seed_identity_v1','synthetic-identity-seed-v1')");
  }
  // v2 把家委会代表放在班级花名册之外，避免影响通知与健康的应计数
  const v2 = await client.query("SELECT 1 FROM stsf_meta.migrations WHERE name='synthetic_seed_identity_v2'");
  if (!v2.rowCount) {
    await client.query('DELETE FROM core.guardian_links WHERE school_id=$1 AND id=$2', [seedIds.schoolA, committeeLink]);
    await client.query(`INSERT INTO core.classes(school_id,id,name,stage,grade) VALUES ($1,$2,'七年级一班','junior',1)
      ON CONFLICT DO NOTHING`, [seedIds.schoolA, classAJunior]);
    await client.query(`INSERT INTO core.students(school_id,id,class_id,name) VALUES ($1,$2,$3,'林小树')
      ON CONFLICT DO NOTHING`, [seedIds.schoolA, seedIds.studentAJunior, classAJunior]);
    await client.query(`INSERT INTO core.guardian_links(school_id,id,guardian_id,student_id,verified) VALUES ($1,$2,$3,$4,true)
      ON CONFLICT DO NOTHING`, [seedIds.schoolA, committeeLinkV2, committeeA, seedIds.studentAJunior]);
    await client.query("INSERT INTO stsf_meta.migrations(name,checksum) VALUES ('synthetic_seed_identity_v2','synthetic-identity-seed-v2')");
  }
}