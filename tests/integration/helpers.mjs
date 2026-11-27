import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
export { seedIds as ids } from '../../dist/packages/contracts/src/index.js';

export const baseUrl = (process.env.BASE_URL || 'http://127.0.0.1:3000').replace(/\/$/, '');
export const webOrigin = process.env.WEB_ORIGIN || 'http://127.0.0.1:5173';
export const key = () => randomUUID();
export const schoolPath = (schoolId) => `/v1/schools/${schoolId}`;
export const noticePath = (schoolId, id) => `${schoolPath(schoolId)}/notifications${id ? `/${id}` : ''}`;

// null explicitly removes a security header so negative cases cannot accidentally
// inherit a valid default. fetch does not have a browser cookie jar.
export async function http(path, {
  method = 'GET', session, body, origin = webOrigin,
  csrf = session?.csrfToken, idempotencyKey = method === 'POST' ? key() : null,
  headers: extraHeaders = {},
} = {}) {
  const headers = new Headers(extraHeaders);
  if (origin != null) headers.set('Origin', origin);
  if (session?.cookie) headers.set('Cookie', session.cookie);
  if (method === 'POST' && csrf != null) headers.set('X-CSRF-Token', csrf);
  if (idempotencyKey != null) headers.set('Idempotency-Key', idempotencyKey);
  if (body !== undefined) headers.set('Content-Type', 'application/json');
  const response = await fetch(`${baseUrl}${path}`, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'manual', signal: AbortSignal.timeout(15_000),
  });
  const text = await response.text();
  let data;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  return { status: response.status, headers: response.headers, data };
}

export function expectStatus(result, expected) {
  const statuses = Array.isArray(expected) ? expected : [expected];
  assert.ok(statuses.includes(result.status), `expected HTTP ${statuses.join('/')}, got ${result.status}: ${JSON.stringify(result.data)}`);
  return result.data;
}

export function expectError(result, expected, secrets = []) {
  const data = expectStatus(result, expected);
  assert.ok(data && typeof data === 'object' && !Array.isArray(data), 'error must be an ApiError object');
  for (const field of ['code', 'message', 'requestId']) {
    assert.equal(typeof data[field], 'string', `ApiError.${field}`);
    assert.ok(data[field].length > 0, `ApiError.${field} is required`);
  }
  assert.deepEqual(Object.keys(data).sort(), ['code', 'message', 'requestId']);
  for (const secret of secrets) assert.ok(!JSON.stringify(data).includes(secret), 'denial must not leak the invisible notification');
  return data;
}

export async function login(actorKey) {
  const result = await http('/v1/demo/login', { method: 'POST', body: { actorKey } });
  const data = expectStatus(result, [200, 201]);
  const cookies = result.headers.getSetCookie();
  assert.ok(cookies.length > 0, 'login must set a session cookie');
  assert.ok(cookies.some((cookie) => /;\s*HttpOnly\b/i.test(cookie)), 'session is HttpOnly');
  assert.ok(cookies.some((cookie) => /;\s*SameSite=Strict\b/i.test(cookie)), 'session is SameSite=Strict');
  assert.equal(typeof data.user?.id, 'string');
  assert.ok(data.csrfToken?.length > 0, 'login supplies CSRF token');
  assert.ok(Array.isArray(data.memberships));
  return { ...data, cookie: cookies.map((cookie) => cookie.split(';', 1)[0]).join('; ') };
}

export async function get(session, path) {
  return expectStatus(await http(path, { session }), 200);
}

export async function post(session, path, body, idempotencyKey = key()) {
  return expectStatus(await http(path, { method: 'POST', session, body, idempotencyKey }), [200, 201]);
}

export function input(classId, overrides = {}) {
  return { title: `合成通知-${key()}`, body: '仅用于独立验收的合成正文。', kind: 'action', classId, dueAt: null, ...overrides };
}

export async function draft(session, schoolId, classId, overrides = {}) {
  const notice = await post(session, noticePath(schoolId), input(classId, overrides));
  assert.equal(notice.status, 'draft');
  assert.equal(notice.schoolId, schoolId);
  assert.equal(notice.classId, classId);
  assert.match(notice.id, /^[0-9a-f]{8}-[0-9a-f-]{27}$/i);
  assert.ok(Number.isInteger(notice.version));
  return notice;
}

export async function publish(session, notice) {
  const result = await post(session, `${noticePath(notice.schoolId, notice.id)}/publish`, { expectedVersion: notice.version });
  assert.equal(result.id, notice.id);
  assert.equal(result.status, 'published');
  assert.ok(result.version > notice.version);
  assert.ok(result.contentVersion > 0);
  return result;
}

export async function published(session, schoolId, classId, overrides = {}) {
  return publish(session, await draft(session, schoolId, classId, overrides));
}

export function responseBody(notice, studentId, overrides = {}) {
  return {
    expectedVersion: notice.version, contentVersion: notice.contentVersion,
    studentId, type: 'received', channel: 'online', ...overrides,
  };
}

export function recipient(notice, guardianId, studentId) {
  const rows = notice.recipients.filter((row) => row.guardianId === guardianId && row.studentId === studentId);
  assert.equal(rows.length, 1, 'exactly one current recipient per child/guardian');
  return rows[0];
}

export function untouched(row) {
  assert.equal(row.readAt, null);
  assert.equal(row.receivedAt, null);
  assert.equal(row.participation, null);
}

let runtimePool;
let workerRuntimePool;
function workerDatabase() {
  assert.ok(process.env.WORKER_DATABASE_URL, 'worker inspection requires its own runtime role');
  workerRuntimePool ??= new pg.Pool({ connectionString: process.env.WORKER_DATABASE_URL, max: 1 });
  return workerRuntimePool;
}
export function database() {
  assert.ok(process.env.DATABASE_URL, 'runner must supply runtime DATABASE_URL; no admin fallback');
  runtimePool ??= new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1, connectionTimeoutMillis: 10_000 });
  return runtimePool;
}

export async function scoped(session, schoolId, run, pool = database()) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.school_id', $1, true), set_config('app.actor_id', $2, true)", [schoolId, session.user.id]);
    return await run(client);
  } finally {
    try { await client.query('ROLLBACK'); } finally { client.release(); }
  }
}

const countTables = new Set(['notifications', 'notification_versions', 'recipients', 'responses', 'outbox', 'inbox', 'audit_events']);
export async function count(session, schoolId, table) {
  assert.ok(countTables.has(table), 'only contract-declared tables are counted');
  return scoped(session, schoolId, async (client) => {
    const result = await client.query(`SELECT count(*)::int AS count FROM core.${table} WHERE school_id = $1`, [schoolId]);
    return result.rows[0].count;
  }, table === 'inbox' ? workerDatabase() : database());
}

let workerLoaded = false;
export async function workerOnce() {
  assert.ok(process.env.WORKER_DATABASE_URL, 'runner must supply WORKER_DATABASE_URL');
  const { runWorkerOnce } = await import('../../dist/apps/worker/src/index.js');
  workerLoaded = true;
  const processed = await runWorkerOnce();
  assert.ok(Number.isInteger(processed) && processed >= 0, 'worker returns nonnegative processed count');
  return processed;
}

export async function drainWorker() {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (await workerOnce() === 0) return;
  }
  assert.fail('worker did not drain the finite synthetic test queue within 50 passes');
}

export async function closeTestResources() {
  if (runtimePool) await runtimePool.end();
  if (workerRuntimePool) await workerRuntimePool.end();
  if (workerLoaded) {
    const { closePools } = await import('../../dist/packages/database/src/pool.js');
    await closePools();
  }
}
