import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
export { seedIds as ids } from '../../dist/packages/contracts/src/index.js';

export const key = () => randomUUID();
export const school = id => `/v1/schools/${id}`;
export const leaves = (id, requestId) => `${school(id)}/leave-requests${requestId ? `/${requestId}` : ''}`;
export const attendance = (id, recordId) => `${school(id)}/attendance${recordId ? `/${recordId}` : ''}`;
export const coreTables = ['leave_policies', 'leave_requests', 'leave_private_details', 'leave_history', 'leave_deliveries', 'attendance_records', 'attendance_revisions', 'attendance_work_items', 'attendance_followups'];
const allowedTables = new Set([...coreTables, 'outbox', 'inbox', 'audit_events', 'idempotency_keys', 'notifications']);
const pools = new Map();
let workerLoaded = false;

export async function http(path, { session, method = 'GET', body, origin = process.env.WEB_ORIGIN,
  csrf = session?.csrfToken, idempotencyKey = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method) ? key() : null, acting = null } = {}) {
  assert.ok(process.env.BASE_URL && process.env.WEB_ORIGIN, 'Use scripts/test.mjs, not a development API');
  const headers = new Headers();
  if (origin != null) headers.set('Origin', origin);
  if (session?.cookie) headers.set('Cookie', session.cookie);
  if (csrf != null) headers.set('X-CSRF-Token', csrf);
  if (idempotencyKey != null) headers.set('Idempotency-Key', idempotencyKey);
  if (acting != null) headers.set('X-Acting-Capability', acting);
  if (body !== undefined) headers.set('Content-Type', 'application/json');
  const response = await fetch(`${process.env.BASE_URL}${path}`, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(20_000), redirect: 'manual',
  });
  const text = await response.text();
  let data;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: response.status, data, headers: response.headers };
}
export function status(result, expected = [200, 201]) {
  assert.ok([expected].flat().includes(result.status), `HTTP ${result.status}, expected ${expected}: ${JSON.stringify(result.data)}`);
  return result.data;
}
export function denied(result, expected, secrets = []) {
  const data = status(result, expected);
  assert.deepEqual(Object.keys(data).sort(), ['code', 'message', 'requestId']);
  for (const value of Object.values(data)) assert.ok(typeof value === 'string' && value.length > 0);
  for (const secret of secrets) assert.ok(!JSON.stringify(data).includes(secret), 'invisible data leaked through error');
  return data;
}
export async function login(actorKey) {
  const response = await http('/v1/demo/login', { method: 'POST', body: { actorKey } });
  const session = status(response);
  const cookies = response.headers.getSetCookie();
  assert.ok(cookies.some(cookie => /;\s*HttpOnly\b/i.test(cookie)));
  assert.ok(cookies.some(cookie => /;\s*SameSite=Strict\b/i.test(cookie)));
  return { ...session, cookie: cookies.map(cookie => cookie.split(';')[0]).join('; ') };
}
export const get = async (session, path) => status(await http(path, { session }), 200);
export const post = async (session, path, body, idempotencyKey = key()) => status(await http(path, { session, method: 'POST', body, idempotencyKey }));
export function leaveInput(studentId, date = '2026-11-18', overrides = {}) {
  return { studentId, startsAt: `${date}T08:00:00+08:00`, endsAt: `${date}T12:00:00+08:00`, category: 'personal', reason: `合成私密必要说明-${key()}`, ...overrides };
}
export function observation(studentId, date = '2026-11-18', overrides = {}) {
  return { studentId, slot: 'morning', kind: 'absent', occurredAt: `${date}T08:30:00+08:00`, source: `合成观察来源-${key()}`, note: `合成观察说明-${key()}`, ...overrides };
}
export async function pending(session, schoolId, body) {
  const draft = await post(session, leaves(schoolId), body);
  assert.equal(draft.status, 'draft');
  assert.equal(draft.delivery.status, 'not_requested');
  const result = await post(session, `${leaves(schoolId, draft.id)}/submit`, { expectedVersion: draft.version });
  assert.equal(result.status, 'pending');
  assert.equal(result.version, draft.version + 1);
  assert.ok(result.submittedAt);
  return result;
}
export async function decide(session, request, action = 'approve', idempotencyKey = key()) {
  return post(session, `${leaves(request.schoolId, request.id)}/decisions`, { expectedVersion: request.version, action, note: '合成审批：仅确认必要时间区间。' }, idempotencyKey);
}
export function database(role = 'app') {
  assert.ok(['app', 'worker', 'admin'].includes(role));
  const variable = { app: 'DATABASE_URL', worker: 'WORKER_DATABASE_URL', admin: 'TEST_ADMIN_DATABASE_URL' }[role];
  assert.ok(process.env[variable], `${variable} must come from the isolated runner`);
  if (role === 'admin') {
    assert.equal(process.env.SYNTHETIC_DEMO, '1');
    assert.notEqual(process.env.NODE_ENV, 'production');
    const admin = new URL(process.env[variable]);
    const runtime = new URL(process.env.DATABASE_URL);
    assert.equal(admin.host, runtime.host);
    assert.equal(admin.pathname, runtime.pathname);
    assert.equal(admin.hostname, '127.0.0.1');
    assert.ok(admin.port && admin.port !== '55432', 'never inject faults into the development cluster');
    assert.notEqual(new URL(process.env.BASE_URL).port, '3000');
  }
  if (!pools.has(role)) pools.set(role, new pg.Pool({ connectionString: process.env[variable], max: 1, connectionTimeoutMillis: 10_000 }));
  return pools.get(role);
}
export async function scoped(session, schoolId, run, role = 'app', commit = false) {
  const client = await database(role).connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.school_id',$1,true),set_config('app.actor_id',$2,true)", [schoolId, session.user.id]);
    const result = await run(client);
    if (commit) await client.query('COMMIT');
    return result;
  } finally {
    try { await client.query('ROLLBACK'); } finally { client.release(); }
  }
}
export function quote(value) { return `"${value.replaceAll('"', '""')}"`; }
export async function columns(table) {
  assert.ok(allowedTables.has(table));
  return (await database().query(`SELECT a.attname AS name, format_type(a.atttypid,a.atttypmod) AS type
    FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='core' AND c.relname=$1 AND a.attnum>0 AND NOT a.attisdropped`, [table])).rows;
}
// Auxiliary FK column names are deliberately not guessed. Whole-row inspection
// is only used under app RLS; Worker inspection uses already public outbox/inbox.
export async function rows(session, schoolId, table, reference, role = 'app') {
  assert.ok(allowedTables.has(table));
  assert.ok(role !== 'worker' || ['inbox', 'outbox'].includes(table));
  return scoped(session, schoolId, async client => (await client.query(`SELECT to_jsonb(t) AS row FROM core.${quote(table)} t
    WHERE school_id=$1 AND ($2::text IS NULL OR EXISTS
      (SELECT 1 FROM jsonb_each_text(to_jsonb(t)) e WHERE e.value=$2))`, [schoolId, reference ?? null])).rows.map(item => item.row), role);
}
export async function count(session, schoolId, table, reference, role = 'app') {
  return (await rows(session, schoolId, table, reference, role)).length;
}
export async function workerOnce(deliveryMode = 'accept') {
  assert.ok(process.env.WORKER_DATABASE_URL);
  const { runWorkerOnce } = await import('../../dist/apps/worker/src/index.js');
  workerLoaded = true;
  const result = await runWorkerOnce({ deliveryMode });
  assert.ok(Number.isInteger(result) && result >= 0);
  return result;
}
export async function drain() {
  for (let pass = 0; pass < 30; pass++) if (await workerOnce() === 0) return;
  assert.fail('finite synthetic queue did not drain');
}
export async function advanceTargetBackoff(session, schoolId, requestId) {
  const catalog = await columns('outbox');
  assert.ok(catalog.some(column => column.name === 'available_at' && column.type === 'timestamp with time zone'), 'discover actual backoff column before manipulating time');
  const events = await rows(session, schoolId, 'outbox', requestId, 'worker');
  assert.ok(events.length > 0, 'target has a real persisted outbox event');
  // Only the target request's existing retry times move, never status/attempts,
  // permissions, business data, or another test's queue.
  await database('admin').query(`UPDATE core.outbox SET available_at=clock_timestamp()-interval '1 second'
    WHERE school_id=$1 AND id=ANY($2::uuid[]) AND status='pending'`, [schoolId, events.map(event => event.id)]);
}
export async function auditFailure(schoolId, requestId, run) {
  const suffix = key().replaceAll('-', '');
  const name = `d3_test_audit_${suffix}`;
  const admin = database('admin');
  try {
    // Existing 001 audit schema is known; only this test aggregate is rejected.
    await admin.query(`CREATE FUNCTION core.${quote(name)}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.school_id='${schoolId}'::uuid AND NEW.aggregate_id='${requestId}'::uuid
      THEN RAISE EXCEPTION USING ERRCODE='55000',MESSAGE='synthetic D3 audit failure'; END IF; RETURN NEW; END $$`);
    await admin.query(`CREATE TRIGGER ${quote(name)} BEFORE INSERT ON core.audit_events FOR EACH ROW EXECUTE FUNCTION core.${quote(name)}()`);
    return await run();
  } finally {
    await admin.query(`DROP TRIGGER IF EXISTS ${quote(name)} ON core.audit_events`);
    await admin.query(`DROP FUNCTION IF EXISTS core.${quote(name)}()`);
  }
}
export async function closeResources() {
  for (const pool of pools.values()) await pool.end();
  if (workerLoaded) await (await import('../../dist/packages/database/src/pool.js')).closePools();
}
