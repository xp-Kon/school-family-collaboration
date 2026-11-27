import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import pg from 'pg';
import { involvedReferences, protectedActors } from './registry.js';
import { alignDemoActorNames, seedDemoProtectedData } from './seed-demo.js';

/** 只针对单独准备的本地集群，不引入 Core 的连接、账号、表或授权 */
export async function migrateAndSeedProtected(adminUrl: string, appPassword: string, options: { demoData?: boolean } = {}): Promise<void> {
  if (process.env.NODE_ENV === 'production') throw new Error('Synthetic protected setup refuses production');
  const url = new URL(adminUrl);
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
    || !['/postgres','/stsf_protected'].includes(url.pathname) || url.search) throw new Error('Separate local protected cluster admin URL required');
  if (appPassword.length < 12 || appPassword.length > 1024) throw new Error('Strong local app password required');
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  try {
    await admin.query("SELECT pg_advisory_lock(hashtextextended('stsf:protected:bootstrap',0))");
    const core = await admin.query("SELECT 1 FROM pg_roles WHERE rolname IN ('stsf_app','stsf_worker') UNION ALL SELECT 1 FROM pg_database WHERE datname IN ('stsf','stsf_synthetic')");
    if (core.rowCount) throw new Error('Protected data must use a second cluster, not the Core cluster');
    for (const [name, login] of [['stsf_protected_migrator', false], ['stsf_protected_app', true]] as const) {
      const existing = await admin.query(`SELECT *, EXISTS(SELECT 1 FROM pg_auth_members WHERE member=pg_roles.oid) AS membership FROM pg_roles WHERE rolname=$1`, [name]);
      if (!existing.rowCount) {
        const ddl = await admin.query<{ sql: string }>(`SELECT format('CREATE ROLE %I ${login ? 'LOGIN' : 'NOLOGIN'} NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS${login ? ' PASSWORD %L' : ''}', $1::text${login ? ', $2::text' : ''}) AS sql`, login ? [name, appPassword] : [name]);
        await admin.query(ddl.rows[0]!.sql);
      } else {
        const r = existing.rows[0];
        if (r.rolsuper || r.rolcreatedb || r.rolcreaterole || r.rolbypassrls || r.rolreplication || r.rolinherit || r.membership || r.rolcanlogin !== login) {
          throw new Error('Existing protected role is not least-privileged; refusing setup');
        }
      }
    }
    // 诊断日志不记录绑定参数和出错行，这些设置只影响本运行时角色
    await admin.query(`ALTER ROLE stsf_protected_app SET log_statement='none';
      ALTER ROLE stsf_protected_app SET log_duration='off';
      ALTER ROLE stsf_protected_app SET log_min_duration_statement='-1';
      ALTER ROLE stsf_protected_app SET log_min_duration_sample='-1';
      ALTER ROLE stsf_protected_app SET log_min_error_statement='panic';
      ALTER ROLE stsf_protected_app SET log_error_verbosity='terse';
      ALTER ROLE stsf_protected_app SET log_parameter_max_length='0';
      ALTER ROLE stsf_protected_app SET log_parameter_max_length_on_error='0'`);
    const db = await admin.query("SELECT pg_get_userbyid(datdba) AS owner FROM pg_database WHERE datname='stsf_protected'");
    if (!db.rowCount) await admin.query('CREATE DATABASE stsf_protected OWNER stsf_protected_migrator');
    else if (db.rows[0].owner !== 'stsf_protected_migrator') throw new Error('Protected database has unexpected owner');
    await admin.query('REVOKE ALL ON DATABASE stsf_protected FROM PUBLIC');
    await admin.query('GRANT CONNECT ON DATABASE stsf_protected TO stsf_protected_app');
  } finally { await admin.end(); }
  url.pathname = '/stsf_protected';
  const client = new pg.Client({ connectionString: url.toString() });
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('stsf:protected:migrations',0))");
    await client.query('SET LOCAL ROLE stsf_protected_migrator');
    await client.query('REVOKE ALL ON SCHEMA public FROM PUBLIC');
    await client.query('CREATE SCHEMA IF NOT EXISTS protection_meta AUTHORIZATION stsf_protected_migrator');
    await client.query('REVOKE ALL ON SCHEMA protection_meta FROM PUBLIC');
    await client.query('CREATE TABLE IF NOT EXISTS protection_meta.migrations(name text PRIMARY KEY,checksum text NOT NULL,applied_at timestamptz NOT NULL DEFAULT now())');
    const directory = path.resolve(process.cwd(), 'packages/protected-database/migrations');
    const migrationFile = /^\d+_[a-z0-9_]+\.sql$/;
    const files = (await readdir(directory)).filter(n => migrationFile.test(n)).sort();
    if (!files.length) throw new Error('Protected migrations missing');
    for (const name of files) {
      const sql = (await readFile(path.join(directory, name), 'utf8')).replace(/\r\n/g, '\n');
      const checksum = createHash('sha256').update(sql).digest('hex');
      const prior = await client.query('SELECT checksum FROM protection_meta.migrations WHERE name=$1', [name]);
      if (prior.rowCount) {
        if (prior.rows[0].checksum !== checksum) throw new Error('Protected migration checksum mismatch');
      } else {
        await client.query(sql);
        await client.query('INSERT INTO protection_meta.migrations(name,checksum) VALUES($1,$2)', [name, checksum]);
      }
    }
    // 台账与磁盘双向核对：有记录没文件说明迁移被删或改名，
    // 后面的文件会默默跳过
    const ledger = await client.query<{ name: string }>('SELECT name FROM protection_meta.migrations');
    const onDisk = new Set(files);
    const missing = ledger.rows.map(row => row.name).filter(name => migrationFile.test(name) && !onDisk.has(name));
    if (missing.length) throw new Error(`Protected migration ledger names have no source file: ${missing.join(', ')}`);
    const checksum = createHash('sha256').update(JSON.stringify([protectedActors, involvedReferences])).digest('hex');
    let seed = await client.query("SELECT checksum FROM protection_meta.migrations WHERE name='synthetic_registry_v1'");
    if (seed.rowCount && seed.rows[0].checksum !== checksum) {
      // 从带前缀的旧演示清单切到正式命名，只做一次
      await alignDemoActorNames(client, checksum);
      seed = await client.query("SELECT checksum FROM protection_meta.migrations WHERE name='synthetic_registry_v1'");
      if (seed.rows[0]?.checksum !== checksum) throw new Error('Protected registry checksum mismatch');
    }
    if (!seed.rowCount) {
      for (const a of protectedActors) await client.query(`INSERT INTO protection.actors(school_id,id,actor_key,display_name,school_name,role,student_id,can_receive,can_manage_access,can_write)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [a.school,a.id,a.key,a.name,a.schoolName,a.role,a.student,a.receive,a.manage,a.role==='protector']);
      for (const a of involvedReferences) await client.query(`INSERT INTO protection.actors(school_id,id,display_name,school_name,role) VALUES($1,$2,$3,$4,'reference')`, [a.school,a.id,a.name,'晨光实验学校']);
      await client.query("INSERT INTO protection_meta.migrations(name,checksum) VALUES('synthetic_registry_v1',$1)", [checksum]);
    }
    if (options.demoData) await seedDemoProtectedData(client);
    await client.query('COMMIT');
  } catch (error) { await client.query('ROLLBACK'); throw error; } finally { await client.end(); }
}
