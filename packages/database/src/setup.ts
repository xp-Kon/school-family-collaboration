import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import pg from 'pg';
import { seedIds } from '../../contracts/src/index.js';
import { seedD3 } from './seed-d3.js';
import { seedIdentity } from './seed-identity.js';
import { seedDemoData } from './seed-demo.js';

const actors = [
  ['40000000-0000-4000-8000-000000000001', 'teacher-a', '陈老师', seedIds.schoolA, 'teacher'],
  ['40000000-0000-4000-8000-000000000002', 'guardian-a', '林家长', seedIds.schoolA, 'guardian'],
  ['40000000-0000-4000-8000-000000000003', 'guardian-a2', '周家长', seedIds.schoolA, 'guardian'],
  ['40000000-0000-4000-8000-000000000004', 'teacher-b', '吴老师', seedIds.schoolB, 'teacher'],
  ['40000000-0000-4000-8000-000000000005', 'guardian-b', '赵家长', seedIds.schoolB, 'guardian'],
] as const;

/** 本地初始化只做增量，不重置已有角色、种子关系和业务数据 */
export async function migrateAndSeed(adminUrl: string, appPassword: string, workerPassword: string, options: { demoData?: boolean } = {}): Promise<void> {
  if (process.env.NODE_ENV === 'production') throw new Error('Synthetic database setup is not available in production');
  const url = new URL(adminUrl);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) throw new Error('Local PostgreSQL is required');
  const client = new pg.Client({ connectionString: adminUrl });
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('stsf:migrations',0))");
    const owner = await client.query<{ current_user: string }>('SELECT current_user');
    if (['stsf_app', 'stsf_worker'].includes(owner.rows[0]!.current_user)) throw new Error('A separate migration owner is required');
    for (const [name, password] of [['stsf_app', appPassword], ['stsf_worker', workerPassword]] as const) {
      if (password.length < 12 || password.length > 1024) throw new Error('A strong local database password is required');
      const existing = await client.query('SELECT rolsuper,rolcreatedb,rolcreaterole,rolbypassrls,rolreplication,rolinherit,rolcanlogin FROM pg_roles WHERE rolname=$1', [name]);
      if (!existing.rowCount) {
        // 角色 DDL 不支持绑定参数，用 PostgreSQL 自带的 %I/%L 引用两个值
        const ddl = await client.query<{ ddl: string }>("SELECT format('CREATE ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS PASSWORD %L', $1::text, $2::text) AS ddl", [name, password]);
        await client.query(ddl.rows[0]!.ddl);
      } else {
        const role = existing.rows[0]!;
        const memberships = await client.query('SELECT 1 FROM pg_auth_members WHERE member=(SELECT oid FROM pg_roles WHERE rolname=$1)', [name]);
        if (role.rolsuper || role.rolcreatedb || role.rolcreaterole || role.rolbypassrls || role.rolreplication || role.rolinherit || !role.rolcanlogin || memberships.rowCount) {
          throw new Error('Existing runtime role is not minimally privileged; setup refused');
        }
      }
    }
    await client.query('CREATE SCHEMA IF NOT EXISTS stsf_meta');
    await client.query('REVOKE ALL ON SCHEMA stsf_meta FROM PUBLIC');
    await client.query('CREATE TABLE IF NOT EXISTS stsf_meta.migrations (name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())');
    const directory = path.resolve(process.cwd(), 'packages/database/migrations');
    const migrationFile = /^\d+_[a-z0-9_]+\.sql$/;
    const migrations = (await readdir(directory)).filter(name => migrationFile.test(name)).sort();
    if (!migrations.length) throw new Error('Migration sources are missing');
    for (const name of migrations) {
      const sql = (await readFile(path.join(directory, name), 'utf8')).replace(/\r\n/g, '\n');
      const checksum = createHash('sha256').update(sql).digest('hex');
      const applied = await client.query<{ checksum: string }>('SELECT checksum FROM stsf_meta.migrations WHERE name=$1', [name]);
      if (applied.rowCount) {
        if (applied.rows[0]!.checksum !== checksum) throw new Error('Applied migration checksum mismatch');
      } else {
        await client.query(sql);
        await client.query('INSERT INTO stsf_meta.migrations(name,checksum) VALUES ($1,$2)', [name, checksum]);
      }
    }
    // 台账与磁盘必须双向一致：记录在册但文件没了，说明迁移被删或改名，
    // 继续跑剩下的文件会让库和代码错位
    const ledger = await client.query<{ name: string }>('SELECT name FROM stsf_meta.migrations');
    const onDisk = new Set(migrations);
    const missing = ledger.rows.map(row => row.name).filter(name => migrationFile.test(name) && !onDisk.has(name));
    if (missing.length) throw new Error(`Migration ledger names have no source file: ${missing.join(', ')}`);
    const seeded = await client.query("SELECT 1 FROM stsf_meta.migrations WHERE name='synthetic_seed_v1'");
    if (!seeded.rowCount) {
      for (const [id, name] of [[seedIds.schoolA, '晨光实验学校'], [seedIds.schoolB, '远山学校']]) {
        await client.query('INSERT INTO core.schools(school_id,name) VALUES ($1,$2) ON CONFLICT DO NOTHING', [id, name]);
      }
      for (const [id, key, displayName, school, role] of actors) {
        await client.query('INSERT INTO auth.accounts(id,actor_key,display_name) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [id, key, displayName]);
        await client.query('INSERT INTO core.memberships(school_id,id,user_id,display_name,role) VALUES ($1,$2,$2,$3,$4) ON CONFLICT DO NOTHING', [school, id, displayName, role]);
      }
      for (const [school, id, name] of [
        [seedIds.schoolA, seedIds.classA, '一年级一班'],
        [seedIds.schoolA, seedIds.classAOther, '一年级二班'],
        [seedIds.schoolB, seedIds.classB, '二年级一班'],
      ]) await client.query('INSERT INTO core.classes(school_id,id,name) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [school, id, name]);
      for (const [school, teacher, classId] of [[seedIds.schoolA, actors[0][0], seedIds.classA], [seedIds.schoolB, actors[3][0], seedIds.classB]]) {
        await client.query('INSERT INTO core.teaching_assignments(school_id,teacher_id,class_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [school, teacher, classId]);
      }
      for (const [school, id, classId, name] of [
        [seedIds.schoolA, seedIds.studentA, seedIds.classA, '林小禾'],
        [seedIds.schoolA, seedIds.studentA2, seedIds.classA, '林小苗'],
        [seedIds.schoolA, seedIds.studentAOther, seedIds.classAOther, '孙小树'],
        [seedIds.schoolB, seedIds.studentB, seedIds.classB, '赵小溪'],
      ]) await client.query('INSERT INTO core.students(school_id,id,class_id,name) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING', [school, id, classId, name]);
      const links = [
        [seedIds.schoolA, '50000000-0000-4000-8000-000000000001', actors[1][0], seedIds.studentA],
        [seedIds.schoolA, '50000000-0000-4000-8000-000000000002', actors[1][0], seedIds.studentA2],
        [seedIds.schoolA, '50000000-0000-4000-8000-000000000003', actors[2][0], seedIds.studentA],
        [seedIds.schoolB, '50000000-0000-4000-8000-000000000004', actors[4][0], seedIds.studentB],
      ];
      for (const [school, id, guardian, student] of links) {
        await client.query('INSERT INTO core.guardian_links(school_id,id,guardian_id,student_id,verified) VALUES ($1,$2,$3,$4,true) ON CONFLICT DO NOTHING', [school, id, guardian, student]);
      }
      await client.query("INSERT INTO stsf_meta.migrations(name,checksum) VALUES ('synthetic_seed_v1',$1)", [createHash('sha256').update(JSON.stringify({ actors, seedIds, links })).digest('hex')]);
    }
    await seedD3(client);
    await seedIdentity(client);
    if (options.demoData) await seedDemoData(client);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    await client.end();
  }
}
