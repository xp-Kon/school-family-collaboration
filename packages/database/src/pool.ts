import pg from 'pg';
import { z } from 'zod';

let applicationPool: pg.Pool | undefined;
let workerPool: pg.Pool | undefined;

function makePool(variable: 'DATABASE_URL' | 'WORKER_DATABASE_URL', role: string): pg.Pool {
  const connectionString = process.env[variable];
  if (!connectionString) throw new Error(`${variable} is required`);
  const url = new URL(connectionString);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || decodeURIComponent(url.username) !== role) {
    throw new Error('Use the designated, local, non-owner database role');
  }
  const pool = new pg.Pool({ connectionString, max: 10, connectionTimeoutMillis: 5000, idleTimeoutMillis: 30000,
    statement_timeout: 15000, idle_in_transaction_session_timeout: 20000 });
  pool.on('error', () => { console.error('PostgreSQL idle connection unavailable'); });
  return pool;
}

export function getAppPool(): pg.Pool {
  return applicationPool ??= makePool('DATABASE_URL', 'stsf_app');
}
export function getWorkerPool(): pg.Pool {
  return workerPool ??= makePool('WORKER_DATABASE_URL', 'stsf_worker');
}
export function syntheticSchools(): string[] {
  const ids = (process.env.SYNTHETIC_SCHOOL_IDS ?? '').split(',').filter(Boolean);
  if (!ids.length || ids.length > 20) throw new Error('SYNTHETIC_SCHOOL_IDS must contain local seed school IDs');
  return [...new Set(ids.map(id => z.string().uuid().parse(id.trim())))];
}

/** 鉴权与业务在同一把按校事务锁上排队；READ COMMITTED 足够，等完就能看到撤销 */
export async function tenantTransaction<T>(pool: pg.Pool, schoolId: string, actorId: string, work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  z.string().uuid().parse(schoolId);
  z.string().uuid().parse(actorId);
  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    await client.query("SELECT set_config('app.school_id',$1,true),set_config('app.actor_id',$2,true)", [schoolId, actorId]);
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`stsf:school:${schoolId}`]);
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function assertRuntimeRole(pool: pg.Pool, expected: 'stsf_app' | 'stsf_worker'): Promise<void> {
  const { rows } = await pool.query(`SELECT r.rolname, r.rolsuper,r.rolcreatedb,r.rolcreaterole,r.rolbypassrls,r.rolreplication,
    EXISTS(SELECT 1 FROM pg_auth_members WHERE member=r.oid) AS inherited,
    EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE c.relowner=r.oid AND n.nspname IN ('core','auth')) AS owns
    FROM pg_roles r WHERE r.rolname=current_user`);
  const role = rows[0];
  if (!role || role.rolname !== expected || role.rolsuper || role.rolcreatedb || role.rolcreaterole || role.rolbypassrls || role.rolreplication || role.inherited || role.owns) {
    throw new Error('Database runtime role failed least-privilege verification');
  }
}

export async function closePools(): Promise<void> {
  const pools = [applicationPool, workerPool];
  applicationPool = undefined;
  workerPool = undefined;
  await Promise.all(pools.map(pool => pool?.end()));
}
