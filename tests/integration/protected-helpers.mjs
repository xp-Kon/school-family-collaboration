import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import pg from 'pg';
import { protectedContract, protectedSeedIds, protectedActorKeys } from '../../packages/contracts/src/protected.ts';

export { protectedContract as contract, protectedSeedIds as ids, protectedActorKeys };
export const key = () => randomUUID();
export const secret = label => `合成受限验收-${label}-${key()}`;
export const school = id => `${protectedContract.prefix}/schools/${id}`;
export const cases = (schoolId, id) => `${school(schoolId)}/cases${id ? `/${id}` : ''}`;
export const requiredTables = ['actors', 'sessions', 'cases', 'case_conflicts', 'case_access', 'entries', 'audit_events', 'outbox', 'idempotency_keys', 'identity_reads'];
const pools = new Map();
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const quote = value => `"${value.replaceAll('"', '""')}"`;

function environment(name) {
  assert.ok(process.env[name], `${name} must be supplied by the isolated main runner; no development fallback`);
  return process.env[name];
}
export function isolatedEnvironment() {
  assert.notEqual(process.env.NODE_ENV, 'production');
  for (const name of ['PROTECTED_BASE_URL', 'BASE_URL', 'WEB_ORIGIN']) {
    const url = new URL(environment(name));
    assert.equal(url.hostname, '127.0.0.1');
    assert.ok(url.port);
    assert.ok(!['3000', '55432', '55433'].includes(url.port), `${name}: no development service`);
    assert.equal(url.pathname, '/', `${name} is an origin, not an API prefix`);
  }
  assert.notEqual(new URL(environment('PROTECTED_BASE_URL')).origin, new URL(environment('BASE_URL')).origin, 'independent API listener');
  const protectedDb = databaseUrl('app');
  const admin = databaseUrl('admin');
  assert.equal(protectedDb.pathname, '/stsf_protected');
  assert.equal(decodeURIComponent(protectedDb.username), 'stsf_protected_app');
  assert.equal(decodeURIComponent(admin.username), 'stsf_protected_bootstrap');
  assert.equal(admin.host, protectedDb.host);
  assert.equal(admin.pathname, protectedDb.pathname);
  assert.notEqual(admin.username, protectedDb.username);
  for (const role of ['core', 'worker', 'coreAdmin']) {
    const url = databaseUrl(role);
    assert.notEqual(decodeURIComponent(url.username), 'stsf_protected_app');
    assert.notEqual(decodeURIComponent(url.username), 'stsf_protected_migrator');
    assert.notEqual(url.pathname, '/stsf_protected');
  }
}
export function databaseUrl(role) {
  const variable = { app: 'PROTECTED_DATABASE_URL', admin: 'TEST_PROTECTED_ADMIN_DATABASE_URL', core: 'DATABASE_URL', worker: 'WORKER_DATABASE_URL', coreAdmin: 'TEST_ADMIN_DATABASE_URL' }[role];
  assert.ok(variable, 'only declared runner credentials may be used');
  const url = new URL(environment(variable));
  assert.equal(url.hostname, '127.0.0.1');
  assert.ok(url.port && !['55432', '55433'].includes(url.port), 'never connect to either development database');
  return url;
}
export function database(role = 'app') {
  if (!pools.has(role)) pools.set(role, new pg.Pool({ connectionString: databaseUrl(role).href, max: 1, connectionTimeoutMillis: 10_000, query_timeout: 15_000 }));
  return pools.get(role);
}
export async function http(path, { session, method = 'GET', body, origin = process.env.WEB_ORIGIN,
  csrf = session?.csrfToken, idempotencyKey = method === 'POST' ? key() : null, core = false } = {}) {
  const headers = new Headers();
  if (origin != null) headers.set('Origin', origin);
  if (session?.cookie) headers.set('Cookie', session.cookie);
  if (csrf != null) headers.set('X-CSRF-Token', csrf);
  if (idempotencyKey != null) headers.set('Idempotency-Key', idempotencyKey);
  if (body !== undefined) headers.set('Content-Type', 'application/json');
  const response = await fetch(`${environment(core ? 'BASE_URL' : 'PROTECTED_BASE_URL')}${path}`, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'manual', signal: AbortSignal.timeout(25_000),
  });
  const text = await response.text();
  let data;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: response.status, headers: response.headers, data };
}
export function success(result, expected = [200, 201]) {
  assert.ok([expected].flat().includes(result.status), `expected HTTP ${expected}, got ${result.status}: ${JSON.stringify(result.data)}`);
  return result.data;
}
export function absent(value, secrets) {
  const text = JSON.stringify(value);
  for (const item of secrets.filter(Boolean)) assert.ok(!text.includes(item), 'private data must not appear in denied/projected/metadata content');
}
export function denied(result, expected, secrets = []) {
  const data = success(result, expected);
  assert.ok(data && typeof data === 'object' && !Array.isArray(data));
  assert.deepEqual(Object.keys(data).sort(), ['code', 'message', 'requestId'], 'exact ApiError, not a framework error or view');
  for (const field of Object.values(data)) assert.ok(typeof field === 'string' && field.length > 0);
  absent(data, secrets);
  assert.doesNotMatch(JSON.stringify(data), /\b(?:SELECT|INSERT|UPDATE)\b|SQLSTATE|stack|node_modules|synthetic protected audit failure/);
  return data;
}
export async function login(actorKey, core = false) {
  const result = await http(`${core ? '/v1' : protectedContract.prefix}/demo/login`, { method: 'POST', body: { actorKey }, core, csrf: null, idempotencyKey: null });
  const data = success(result);
  const cookies = result.headers.getSetCookie();
  assert.ok(cookies.length > 0);
  if (!core) {
    assert.deepEqual(Object.keys(data).sort(), ['actor', 'canManageAccess', 'canReceive', 'csrfToken', 'schoolId', 'schoolName', 'studentId']);
    assert.deepEqual(Object.keys(data.actor).sort(), ['displayName', 'id', 'role']);
    assert.ok(['student', 'protector'].includes(data.actor.role));
    assert.ok(uuid.test(data.actor.id) && uuid.test(data.schoolId));
    assert.ok(typeof data.csrfToken === 'string' && data.csrfToken.length > 0);
    const cookie = cookies.find(value => value.startsWith(`${protectedContract.cookie.name}=`));
    assert.ok(cookie, 'separate Protected cookie');
    assert.match(cookie, /;\s*HttpOnly(?:;|$)/i);
    assert.match(cookie, /;\s*SameSite=Strict(?:;|$)/i);
    assert.match(cookie, /;\s*Path=\/protected\/v1(?:;|$)/i);
    assert.doesNotMatch(cookie, /;\s*Domain=/i, 'host-only session');
  }
  return { ...data, cookie: cookies.map(value => value.split(';')[0]).join('; '), setCookies: cookies };
}
export const get = async (session, path) => success(await http(path, { session }), 200);
export const post = async (session, path, body, idempotencyKey = key()) => success(await http(path, { session, method: 'POST', body, idempotencyKey }));
export const read = (session, record) => get(session, cases(record.schoolId, record.id));
export const input = (overrides = {}) => ({ statement: secret('学生陈述'), involvedActorIds: [], noticeVersion: protectedContract.policyVersion, acknowledged: true, ...overrides });
export async function submit(student, overrides = {}, idempotencyKey = key()) {
  const body = input(overrides);
  const record = await post(student, cases(student.schoolId), body, idempotencyKey);
  assert.equal(record.schoolId, student.schoolId);
  assert.equal(record.status, 'waiting');
  assert.equal(record.owner, null);
  assert.equal(record.receivedAt, null);
  assert.equal(record.nextAction, 'await_staff');
  assert.ok(['waiting', 'unavailable'].includes(record.staffing));
  assert.equal(record.statement, body.statement);
  assert.ok(Number.isSafeInteger(record.version) && record.version > 0);
  return record;
}
export async function claim(staff, record, idempotencyKey = key()) {
  const received = await post(staff, `${cases(record.schoolId, record.id)}/claim`, { expectedVersion: record.version }, idempotencyKey);
  assert.equal(received.status, 'received');
  assert.equal(received.owner.id, staff.actor.id);
  assert.ok(received.receivedAt);
  assert.equal(received.staffing, 'assigned');
  assert.equal(received.version, record.version + 1);
  return received;
}
export async function entry(staff, record, kind, text = secret(kind), idempotencyKey = key()) {
  const result = await post(staff, `${cases(record.schoolId, record.id)}/entries`, { expectedVersion: record.version, kind, text }, idempotencyKey);
  assert.equal(result.version, record.version + 1);
  assert.ok(result.entries.some(item => item.kind === kind && item.text === text));
  return result;
}
export async function transition(staff, record, status) {
  const result = await post(staff, `${cases(record.schoolId, record.id)}/transitions`, { expectedVersion: record.version, status });
  assert.equal(result.status, status);
  assert.equal(result.version, record.version + 1);
  return result;
}
export async function grant(manager, record, grantee, permission = 'read', expiresAt = new Date(Date.now() + 60_000).toISOString()) {
  const result = await post(manager, `${cases(record.schoolId, record.id)}/access-grants`, { expectedVersion: record.version, granteeId: grantee.actor.id, permission, expiresAt });
  const access = result.accessGrants.find(item => item.actorId === grantee.actor.id && item.revokedAt === null && item.permission === permission);
  assert.ok(access);
  assert.equal(access.purpose, 'case_support');
  assert.equal(Date.parse(access.expiresAt), Date.parse(expiresAt));
  return { record: result, access };
}

export async function tables(role = 'app', schema = 'protection') {
  return (await database(role).query(`SELECT c.relname AS name,c.relrowsecurity AS rls,c.relforcerowsecurity AS force,owner.rolname AS owner
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_roles owner ON owner.oid=c.relowner
    WHERE n.nspname=$1 AND c.relkind IN ('r','p') ORDER BY c.relname`, [schema])).rows;
}
export async function columns(table) {
  assert.ok((await tables()).some(item => item.name === table));
  return (await database().query(`SELECT a.attname AS name,format_type(a.atttypid,a.atttypmod) AS type,a.attgenerated AS generated,a.attidentity AS identity
    FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='protection' AND c.relname=$1 AND a.attnum>0 AND NOT a.attisdropped ORDER BY a.attnum`, [table])).rows;
}
export async function foreignKeys() {
  return (await database().query(`SELECT c.relname AS child,parent.relname AS parent,pn.nspname AS parent_schema,k.convalidated AS validated,
    ARRAY(SELECT a.attname::text FROM unnest(k.conkey) WITH ORDINALITY x(num,ord) JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum=x.num ORDER BY x.ord) AS child_columns,
    ARRAY(SELECT a.attname::text FROM unnest(k.confkey) WITH ORDINALITY x(num,ord) JOIN pg_attribute a ON a.attrelid=parent.oid AND a.attnum=x.num ORDER BY x.ord) AS parent_columns
    FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace
    JOIN pg_class parent ON parent.oid=k.confrelid JOIN pg_namespace pn ON pn.oid=parent.relnamespace
    WHERE n.nspname='protection' AND k.contype='f'`)).rows;
}
let contextNames;
export async function settings() {
  if (!contextNames) {
    // Discover actual GUC names from the installed RLS functions and policies.
    // Purpose VALUE is fixed by the contract; the test never elevates itself by
    // copying arbitrary privileged purposes out of implementation source.
    const sources = (await database().query(`SELECT pg_get_functiondef(p.oid) AS source FROM pg_proc p
      JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='protection' AND p.prokind='f'
      UNION ALL SELECT coalesce(qual,'') || ' ' || coalesce(with_check,'') AS source FROM pg_policies WHERE schemaname='protection'`)).rows;
    contextNames = [...new Set(sources.flatMap(row => [...row.source.matchAll(/current_setting\s*\(\s*'([^']+)'/gi)].map(match => match[1])))];
    for (const part of ['school', 'actor', 'purpose']) assert.ok(contextNames.some(name => name.includes(part)), `catalog must expose ${part} authorization context`);
  }
  return contextNames;
}
export async function scoped(session, record, run, { purpose = 'case_support', schoolId = record.schoolId, omit = [] } = {}) {
  const names = await settings();
  const client = await database().connect();
  try {
    await client.query('BEGIN');
    for (const name of names) {
      if (omit.some(part => name.includes(part))) continue;
      let value;
      if (/school/.test(name)) value = schoolId;
      else if (/actor/.test(name)) value = session.actor.id;
      else if (/purpose/.test(name)) value = purpose;
      else if (/case/.test(name)) value = record.id;
      else if (/role/.test(name)) value = session.actor.role;
      else if (/session.*hash/.test(name)) value = sessionHash(session);
      if (value !== undefined) await client.query('SELECT set_config($1,$2,true)', [name, value]);
    }
    return await run(client);
  } finally {
    try { await client.query('ROLLBACK'); } finally { client.release(); }
  }
}
export function sessionToken(session) {
  const cookie = session.cookie.split('; ').find(item => item.startsWith(`${protectedContract.cookie.name}=`));
  assert.ok(cookie);
  return decodeURIComponent(cookie.slice(cookie.indexOf('=') + 1));
}
export const sessionHash = session => createHash('sha256').update(sessionToken(session)).digest('hex');
export async function rawRows(table, reference, role = 'admin', schema = 'protection') {
  assert.ok((await tables(role, schema)).some(item => item.name === table));
  return (await database(role).query(`SELECT to_jsonb(t) AS row FROM ${quote(schema)}.${quote(table)} t
    WHERE $1::text IS NULL OR position($1::text IN to_jsonb(t)::text)>0 ORDER BY to_jsonb(t)::text`, [reference ?? null])).rows.map(item => item.row);
}
export async function visibleRows(session, record, table, options = {}) {
  assert.ok(requiredTables.includes(table));
  return scoped(session, record, async client => (await client.query(`SELECT to_jsonb(t) AS row FROM protection.${quote(table)} t
    WHERE EXISTS (SELECT 1 FROM jsonb_each_text(to_jsonb(t)) e WHERE e.value=$1) ORDER BY to_jsonb(t)::text`, [record.id])).rows.map(item => item.row), options);
}
export async function snapshot(record) {
  const result = {};
  for (const table of ['cases', 'case_access', 'case_conflicts', 'entries', 'audit_events', 'outbox', 'idempotency_keys', 'identity_reads']) result[table] = await rawRows(table, record.id);
  assert.equal(result.cases.length, 1, 'admin inspection needs a real positive control, never empty RLS results');
  return result;
}
export async function auditFailure(record, run) {
  assert.ok(uuid.test(record.id) && uuid.test(record.schoolId));
  const admin = database('admin');
  const name = `protected_test_audit_${key().replaceAll('-', '')}`;
  let created = false;
  try {
    // Match this unique case reference, including a nested reference object;
    // never depend on guessed audit column names or fail unrelated case audits.
    await admin.query(`CREATE FUNCTION protection.${quote(name)}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF position('${record.id}' IN to_jsonb(NEW)::text)>0
      THEN RAISE EXCEPTION USING ERRCODE='55000',MESSAGE='synthetic protected audit failure'; END IF; RETURN NEW; END $$`);
    created = true;
    await admin.query(`CREATE TRIGGER ${quote(name)} BEFORE INSERT ON protection.audit_events FOR EACH ROW EXECUTE FUNCTION protection.${quote(name)}()`);
    return await run();
  } finally {
    if (created) {
      try { await admin.query(`DROP TRIGGER IF EXISTS ${quote(name)} ON protection.audit_events`); }
      finally { await admin.query(`DROP FUNCTION IF EXISTS protection.${quote(name)}()`); }
    }
  }
}
export async function crossConnectDenied(sourceRole, targetRole) {
  const source = databaseUrl(sourceRole);
  const target = databaseUrl(targetRole);
  target.username = source.username;
  target.password = source.password;
  const client = new pg.Client({ connectionString: target.href, connectionTimeoutMillis: 5_000 });
  try {
    await assert.rejects(client.connect(), error => ['42501', '28000', '28P01', 'ECONNRESET'].includes(error.code), 'must reject database connection itself, not merely SELECT; a refused/reset connection is a valid isolation boundary');
  } finally { await client.end(); }
}
export async function closeResources() { await Promise.all([...pools.values()].map(pool => pool.end())); }
