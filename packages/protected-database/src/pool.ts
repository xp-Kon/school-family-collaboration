import pg from 'pg';
import { z } from 'zod';

let pool: pg.Pool | undefined;
export type ProtectedPurpose = 'session' | 'policy' | 'case_support' | 'intake' | 'safeguarding_response';
export function ensureProtectedSynthetic(): void {
  if (process.env.NODE_ENV !== 'development' || process.env.SYNTHETIC_DEMO !== '1') throw new Error('Protected service requires explicit development synthetic mode');
}
export function getProtectedPool(): pg.Pool {
  ensureProtectedSynthetic();
  if (!pool) {
    const connectionString = process.env.PROTECTED_DATABASE_URL;
    if (!connectionString) throw new Error('PROTECTED_DATABASE_URL is required');
    const url = new URL(connectionString);
    if (!['postgres:', 'postgresql:'].includes(url.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
      || decodeURIComponent(url.username) !== 'stsf_protected_app' || url.pathname !== '/stsf_protected' || url.search) {
      throw new Error('Use the isolated local protected database and its runtime role');
    }
    pool = new pg.Pool({ connectionString, max: 12, connectionTimeoutMillis: 5000, idleTimeoutMillis: 30000,
      statement_timeout: 15000, idle_in_transaction_session_timeout: 20000 });
    // 不要把 PostgreSQL 错误原文发出去，里面可能带私有数据
    pool.on('error', () => {});
  }
  return pool;
}
export async function assertProtectedRuntime(client: pg.Pool | pg.PoolClient = getProtectedPool()): Promise<void> {
  const { rows } = await client.query(`SELECT r.rolname,r.rolsuper,r.rolcreatedb,r.rolcreaterole,r.rolbypassrls,r.rolreplication,r.rolinherit,
    current_database() AS db,session_user=current_user AS direct,
    EXISTS(SELECT 1 FROM pg_auth_members WHERE member=r.oid) AS membership,
    EXISTS(SELECT 1 FROM pg_class WHERE relowner=r.oid) OR EXISTS(SELECT 1 FROM pg_namespace WHERE nspowner=r.oid)
      OR EXISTS(SELECT 1 FROM pg_database WHERE datdba=r.oid) AS owns,
    EXISTS(SELECT 1 FROM pg_roles WHERE rolname IN ('stsf_app','stsf_worker')) AS core_cluster
    FROM pg_roles r WHERE rolname=current_user`);
  const r = rows[0];
  if (!r || r.rolname !== 'stsf_protected_app' || r.db !== 'stsf_protected' || !r.direct || r.rolsuper || r.rolcreatedb || r.rolcreaterole
    || r.rolbypassrls || r.rolreplication || r.rolinherit || r.membership || r.owns || r.core_cluster) throw new Error('Protected runtime role is not isolated and least-privileged');
}
/** 鉴权和写操作共用这把锁，连接复用时不带残留上下文 */
export async function protectedTransaction<T>(school: string, actor: string, purpose: ProtectedPurpose, work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  z.string().uuid().parse(school); z.string().uuid().parse(actor);
  const client = await getProtectedPool().connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    await assertProtectedRuntime(client);
    await client.query("SELECT set_config('app.school_id',$1,true),set_config('app.actor_id',$2,true),set_config('app.purpose',$3,true)", [school, actor, purpose]);
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('stsf:protected:' || $1,0))", [school]);
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
}
export async function closeProtectedPools(): Promise<void> {
  const previous = pool; pool = undefined;
  await previous?.end();
}
