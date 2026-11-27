import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { startLocalDatabase, applyLocalEnvironment } from '../../scripts/local-database.mjs';
import { migrateAndSeed } from '../../dist/packages/database/src/setup.js';
import { createApp } from '../../dist/apps/core-api/src/app.js';
import { closePools, getAppPool, tenantTransaction } from '../../dist/packages/database/src/pool.js';
import { runWorkerOnce } from '../../dist/apps/worker/src/index.js';
import { seedIds as ids } from '../../dist/packages/contracts/src/index.js';

// Run from the worktree root after npm run build:server. Uses an independent
// temporary cluster and ephemeral API port; no development database or listeners.
const db = await startLocalDatabase({ temporary: true });
let app, admin;
try {
  applyLocalEnvironment(db, { origin: 'http://127.0.0.1:49171' });
  await migrateAndSeed(db.adminUrl, db.appPassword, db.workerPassword);
  await migrateAndSeed(db.adminUrl, db.appPassword, db.workerPassword);
  admin = new pg.Client({ connectionString: db.adminUrl }); await admin.connect();
  // Reproduce a previously seeded 001/002 database, then exercise the real
  // additive upgrader without editing earlier migrations or the v1 seed marker.
  await admin.query('CREATE DATABASE stsf_upgrade_d3');
  const upgradeUrl = new URL(db.adminUrl); upgradeUrl.pathname = '/stsf_upgrade_d3';
  const upgrade = new pg.Client({ connectionString: upgradeUrl.toString() }); await upgrade.connect();
  try {
    await upgrade.query('CREATE SCHEMA stsf_meta; CREATE TABLE stsf_meta.migrations(name text PRIMARY KEY,checksum text NOT NULL,applied_at timestamptz NOT NULL DEFAULT now())');
    for (const name of ['001_core.sql', '002_participation_conflicts.sql']) {
      const sql = (await readFile(new URL(`../../packages/database/migrations/${name}`, import.meta.url), 'utf8')).replace(/\r\n/g, '\n');
      await upgrade.query(sql);
      await upgrade.query('INSERT INTO stsf_meta.migrations(name,checksum) VALUES($1,$2)', [name, createHash('sha256').update(sql).digest('hex')]);
    }
    const newTeacher = '40000000-0000-4000-8000-000000000006';
    for (const table of ['auth.accounts', 'core.schools', 'core.memberships', 'core.classes', 'core.teaching_assignments', 'core.students', 'core.guardian_links']) {
      const rows = (await admin.query(`SELECT * FROM ${table}`)).rows.filter(r => r.id !== newTeacher && r.user_id !== newTeacher && r.teacher_id !== newTeacher);
      await upgrade.query(`INSERT INTO ${table} SELECT * FROM json_populate_recordset(NULL::${table},$1::json)`, [JSON.stringify(rows)]);
    }
    const oldMarker = (await admin.query("SELECT checksum FROM stsf_meta.migrations WHERE name='synthetic_seed_v1'")).rows[0].checksum;
    await upgrade.query("INSERT INTO stsf_meta.migrations(name,checksum) VALUES('synthetic_seed_v1',$1)", [oldMarker]);
    await migrateAndSeed(upgradeUrl.toString(), db.appPassword, db.workerPassword);
    assert.equal((await upgrade.query("SELECT checksum FROM stsf_meta.migrations WHERE name='synthetic_seed_v1'")).rows[0].checksum, oldMarker);
    assert.equal((await upgrade.query("SELECT count(*)::int AS n FROM auth.accounts WHERE actor_key='teacher-a2'")).rows[0].n, 1);
    assert.equal((await upgrade.query('SELECT count(*)::int AS n FROM core.students')).rows[0].n, 4);
    assert.equal((await upgrade.query('SELECT count(*)::int AS n FROM core.leave_policy_reviewers')).rows[0].n, 3);
  } finally { await upgrade.end(); }
  app = await createApp(); await app.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${app.getHttpServer().address().port}`;
  async function http(actor, path, body, expected = 200, key = randomUUID()) {
    const headers = { Origin: process.env.WEB_ORIGIN };
    if (actor) { headers.Cookie = actor.cookie; headers['X-CSRF-Token'] = actor.csrfToken; }
    if (body !== undefined) { headers['Content-Type'] = 'application/json'; headers['Idempotency-Key'] = key; }
    const res = await fetch(base + path, { method: body === undefined ? 'GET' : 'POST', headers,
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(15000) });
    const data = await res.json(); assert.ok([expected].flat().includes(res.status), JSON.stringify({ path, status: res.status, expected, data }));
    if (path === '/v1/demo/login') data.cookie = res.headers.getSetCookie()[0].split(';')[0];
    return Array.isArray(expected) ? { status: res.status, data } : data;
  }
  const [g, g2, t, t2, b] = await Promise.all(['guardian-a', 'guardian-a2', 'teacher-a', 'teacher-a2', 'teacher-b'].map(actorKey => http(null, '/v1/demo/login', { actorKey })));
  const root = `/v1/schools/${ids.schoolA}`;
  const policy = await http(g, root + '/leave-policy'); assert.equal(policy.approvers.length, 2); assert.equal(policy.extendedMaxHours, 720);
  const input = { studentId: ids.studentA, startsAt: '2026-10-01T08:00:00+08:00', endsAt: '2026-10-05T08:00:00+08:00', category: 'personal', reason: 'synthetic-private-reason' };
  const createKey = randomUUID(); let l = await http(g, root + '/leave-requests', input, 200, createKey);
  assert.equal(l.status, 'draft'); assert.equal(l.delivery.status, 'not_requested'); assert.equal(l.reviewTier, 'extended');
  assert.equal((await http(g, root + '/leave-requests', input, 200, createKey)).id, l.id);
  await http(t, root + '/leave-requests/' + l.id, undefined, 404); await http(g2, root + '/leave-requests/' + l.id, undefined, 404);
  l = await http(g, root + `/leave-requests/${l.id}/submit`, { expectedVersion: l.version }); assert.equal(l.status, 'pending'); assert.ok(l.submittedAt);
  const teacherView = await http(t, root + '/leave-requests/' + l.id); assert.equal(teacherView.reason, null); assert.equal(teacherView.category, null); assert.equal(teacherView.canDecide, false);
  const privateRows = await tenantTransaction(getAppPool(), ids.schoolA, t.user.id, c => c.query('SELECT * FROM core.leave_private_details'));
  assert.equal(privateRows.rowCount, 0);
  await http(t, root + `/leave-requests/${l.id}/decisions`, { expectedVersion: l.version, action: 'approve', note: 'neutral-review' }, 403);
  const overlap = await http(g2, root + '/leave-requests', input); await http(g2, root + `/leave-requests/${overlap.id}/submit`, { expectedVersion: overlap.version }, 409);
  await runWorkerOnce(); assert.equal((await http(g, root + '/leave-requests/' + l.id)).delivery.status, 'accepted');
  const decision = { expectedVersion: l.version, action: 'approve', note: 'neutral-review' }, decisionKey = randomUUID();
  l = await http(t2, root + `/leave-requests/${l.id}/decisions`, decision, 200, decisionKey); assert.equal(l.status, 'approved');
  assert.equal((await http(t2, root + `/leave-requests/${l.id}/decisions`, decision, 200, decisionKey)).version, l.version);
  assert.equal((await http(t, root + '/attendance')).items.length, 0);
  let a = await http(t, root + '/attendance', { studentId: ids.studentA, slot: 'morning', kind: 'absent', occurredAt: '2026-10-02T08:00:00+08:00', source: 'synthetic-observation', note: 'synthetic-note' });
  assert.equal(a.verification, 'pending'); assert.equal(a.matchedLeaveId, l.id); assert.equal(a.workItem.ownerId, t.user.id); assert.equal(a.followup.status, 'draft');
  await http(t, root + '/attendance', { studentId: ids.studentA, slot: 'morning', kind: 'arrived', occurredAt: '2026-10-02T09:00:00+08:00', source: 'synthetic-observation', note: '' }, 409);
  const fid = a.followup.id;
  a = await http(t2, root + '/attendance-corrections', { attendanceId: a.id, expectedVersion: a.version, kind: 'missing_record', reason: 'synthetic-reason', evidence: 'synthetic-evidence' });
  assert.equal(a.verification, 'verified'); assert.equal(a.kind, 'missing_record'); assert.equal(a.workItem.status, 'resolved'); assert.equal(a.followup.id, fid); assert.equal(a.followup.status, 'invalidated'); assert.equal(a.history.length, 2);
  assert.equal(a.history[1].kind, 'absent'); assert.equal(a.source, 'synthetic-observation');
  a = await http(t, root + `/attendance/${a.id}/events`, { expectedVersion: a.version, kind: 'late', occurredAt: '2026-10-02T09:00:00+08:00', source: 'synthetic-later', note: '' });
  assert.equal(a.verification, 'pending'); assert.notEqual(a.followup.id, fid); assert.equal(a.followup.attendanceVersion, a.version); assert.equal(a.workItem.ownerId, t.user.id);
  const summary = await http(t, root + `/attendance-summary?classId=${ids.classA}&date=2026-10-02`); assert.equal(summary.counts.late, 1); assert.equal(summary.total, 1); assert.equal(summary.pending, 1);
  l = await http(g, root + `/leave-requests/${l.id}/withdraw`, { expectedVersion: l.version }); assert.equal(l.status, 'withdrawn'); assert.ok(l.decidedAt);
  assert.equal((await http(t, root + '/attendance/' + a.id)).matchedLeaveId, null);
  assert.equal((await http(t, root + '/attendance/' + a.id)).history.length, 3);
  await runWorkerOnce({ deliveryMode: 'timeout' }); const delivered = await http(g, root + '/leave-requests/' + l.id); assert.equal(delivered.delivery.status, 'unknown');
  await runWorkerOnce(); assert.equal((await http(g, root + '/leave-requests/' + l.id)).delivery.status, 'unknown');
  const statuses = await admin.query('SELECT request_version,status FROM core.leave_deliveries WHERE request_id=$1 ORDER BY request_version', [l.id]);
  assert.equal(statuses.rows[1].status, 'suppressed');
  const failInput = { ...input, studentId: ids.studentA2, endsAt: '2026-10-01T18:00:00+08:00' };
  let failed = await http(g, root + '/leave-requests', failInput); failed = await http(g, root + `/leave-requests/${failed.id}/submit`, { expectedVersion: failed.version });
  // Advance only this disposable cluster's scheduling metadata; no sleep/retry loop.
  for (let n = 0; n < 5; n++) { await admin.query("UPDATE core.outbox SET available_at=now() WHERE status='pending'"); await runWorkerOnce({ deliveryMode: 'fail' }); }
  failed = await http(g, root + '/leave-requests/' + failed.id); assert.equal(failed.delivery.status, 'failed'); assert.equal(failed.delivery.attempts, 5); assert.equal(failed.status, 'pending');
  await http(g, root + '/leave-requests?limit=2junk', undefined, 400); await http(g, root + '/leave-requests?limit=01', undefined, 400);
  await http(g, root + '/attendance?date=2026-02-30', undefined, 400); await http(b, root + '/attendance', undefined, 404);
  await http(t, root + `/attendance?classId=${ids.classAOther}`, undefined, 404);
  await http(g2, root + `/leave-requests?cursor=${l.id}`, undefined, 404);
  await http(g, root + '/leave-requests', { ...input, startsAt: '2026-10-01T08:00:00' }, 400);
  await http(g, root + '/leave-requests', { ...input, endsAt: '2027-02-02T08:00:00+08:00' }, 400);
  const leak = await admin.query("SELECT count(*)::int AS n FROM core.outbox WHERE payload::text LIKE '%synthetic-%'"); assert.equal(leak.rows[0].n, 0);
  const tables = await admin.query("SELECT relname,relrowsecurity,relforcerowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='core' AND (relname LIKE 'leave_%' OR relname LIKE 'attendance_%') AND relkind='r'");
  assert.equal(tables.rowCount, 10); for (const r of tables.rows) assert.ok(r.relrowsecurity && r.relforcerowsecurity);
  const grants = await admin.query("SELECT has_table_privilege('stsf_app','core.inbox','SELECT') AS inbox, has_column_privilege('stsf_worker','core.attendance_revisions','evidence','SELECT') AS evidence,has_column_privilege('stsf_worker','core.leave_private_details','reason','SELECT') AS reason");
  assert.deepEqual(grants.rows[0], { inbox: false, evidence: false, reason: false });
  const race = await Promise.all([t, t2].map(actor => http(actor, root + `/leave-requests/${failed.id}/decisions`,
    { expectedVersion: failed.version, action: 'approve', note: 'neutral-concurrent-review' }, [200, 409])));
  assert.deepEqual(race.map(r => r.status).sort(), [200, 409]);
  assert.equal((await admin.query("SELECT count(*)::int AS n FROM core.leave_history WHERE request_id=$1 AND action='approved'", [failed.id])).rows[0].n, 1);
  let rejected = await http(g, root + '/leave-requests', { ...failInput, startsAt: '2026-11-15T08:00:00+08:00', endsAt: '2026-11-15T18:00:00+08:00' });
  rejected = await http(g, root + `/leave-requests/${rejected.id}/submit`, { expectedVersion: rejected.version });
  rejected = await http(t2, root + `/leave-requests/${rejected.id}/decisions`, { expectedVersion: rejected.version, action: 'reject', note: 'neutral-rejection' });
  assert.equal(rejected.status, 'rejected');
  await http(g, root + `/leave-requests/${rejected.id}/withdraw`, { expectedVersion: rejected.version }, 409);
  let observed = await http(t, root + '/attendance', { studentId: ids.studentA2, slot: 'afternoon', kind: 'arrived', occurredAt: '2026-11-01T14:00:00+08:00', source: 'synthetic-gate', note: '' });
  assert.equal(observed.verification, 'verified'); assert.equal(observed.followup, null);
  observed = await http(t, root + `/attendance/${observed.id}/events`, { expectedVersion: observed.version, kind: 'departed', occurredAt: '2026-11-01T15:00:00+08:00', source: 'synthetic-gate', note: '' });
  assert.equal(observed.verification, 'verified'); assert.equal(observed.history[1].kind, 'arrived');
  observed = await http(t, root + `/attendance/${observed.id}/events`, { expectedVersion: observed.version, kind: 'arrived', occurredAt: '2026-11-01T13:00:00+08:00', source: 'synthetic-out-of-order', note: '' });
  assert.equal(observed.verification, 'pending'); assert.equal(observed.followup.attendanceVersion, 3);
  const correctionKey = randomUUID(); const correctionBody = { attendanceId: a.id, expectedVersion: a.version, kind: 'missing_record', reason: 'synthetic-basis', evidence: 'synthetic-evidence' };
  a = await http(t, root + '/attendance-corrections', correctionBody, 200, correctionKey);
  for (let n = 0; n < 48; n++) a = await http(t, root + '/attendance-corrections', { ...correctionBody, expectedVersion: a.version });
  assert.equal(a.history.length, 50); assert.equal(a.historyTruncated, true);
  assert.equal((await admin.query('SELECT count(*)::int AS n FROM core.attendance_revisions WHERE attendance_id=$1', [a.id])).rows[0].n, 52);
  assert.equal((await admin.query('SELECT count(*)::int AS n FROM core.notifications')).rows[0].n, 0);
  const local = await http(t, root + '/attendance', { studentId: ids.studentA2, slot: 'morning', kind: 'arrived', occurredAt: '2026-11-01T17:00:00Z', source: 'synthetic-utc', note: '' });
  assert.equal(local.attendanceDate, '2026-11-02');
  await http(t, root + '/attendance', { studentId: ids.studentA2, slot: 'morning', kind: 'arrived', occurredAt: '9999-12-31T23:00:00-14:00', source: 'synthetic', note: '' }, 400);
  await http(g, root + '/leave-requests', { ...input, reason: String.fromCharCode(0) }, 400);
  for (let n = 0; n < 20; n++) if (await runWorkerOnce() === 0) break;
  const acceptedBefore = await http(g, root + '/leave-requests/' + failed.id);
  assert.equal(acceptedBefore.delivery.status, 'accepted');
  await admin.query(`INSERT INTO core.outbox(school_id,id,actor_id,event_type,aggregate_id,aggregate_version,payload)
    SELECT school_id,$2,actor_id,event_type,aggregate_id,aggregate_version,payload FROM core.outbox
    WHERE aggregate_id=$1 AND event_type='leave.approved' LIMIT 1`, [failed.id, randomUUID()]);
  await runWorkerOnce(); assert.deepEqual((await http(g, root + '/leave-requests/' + failed.id)).delivery, acceptedBefore.delivery);
  await admin.query('UPDATE core.teaching_assignments SET active=false WHERE school_id=$1 AND teacher_id=$2', [ids.schoolA, t.user.id]);
  await http(t, root + '/attendance-corrections', correctionBody, 404, correctionKey);
  const reassigned = await http(t2, root + '/attendance/' + observed.id); assert.equal(reassigned.workItem.ownerId, t2.user.id);
  let revoked = await http(g2, root + '/leave-requests', { ...input, startsAt: '2026-11-10T08:00:00+08:00', endsAt: '2026-11-10T18:00:00+08:00' });
  const submitKey = randomUUID(), submitBody = { expectedVersion: revoked.version };
  revoked = await http(g2, root + `/leave-requests/${revoked.id}/submit`, submitBody, 200, submitKey);
  await http(t2, root + '/relationships/50000000-0000-4000-8000-000000000003/revoke', { expectedVersion: 1, reason: 'synthetic-revocation' });
  await http(g2, root + `/leave-requests/${revoked.id}/submit`, submitBody, 404, submitKey);
  await http(g2, root + '/leave-requests/' + revoked.id, undefined, 404);
  await runWorkerOnce();
  assert.equal((await admin.query('SELECT status FROM core.leave_deliveries WHERE request_id=$1', [revoked.id])).rows[0].status, 'suppressed');
  assert.equal((await tenantTransaction(getAppPool(), ids.schoolA, g2.user.id, c => c.query('SELECT * FROM core.leave_private_details'))).rowCount, 0);
  let exhausted = await http(g, root + '/leave-requests', { ...failInput, startsAt: '2026-12-10T08:00:00+08:00', endsAt: '2026-12-10T18:00:00+08:00' });
  exhausted = await http(g, root + `/leave-requests/${exhausted.id}/submit`, { expectedVersion: exhausted.version });
  await admin.query("UPDATE core.outbox SET status='processing',attempts=5,lease_until=now()-interval '1 second',lease_token=$2 WHERE aggregate_id=$1 AND event_type='leave.submitted'", [exhausted.id, randomUUID()]);
  await runWorkerOnce(); assert.equal((await http(g, root + '/leave-requests/' + exhausted.id)).delivery.status, 'failed');
  const unknownEvent = randomUUID();
  await admin.query("INSERT INTO core.outbox(school_id,id,actor_id,event_type,aggregate_id,aggregate_version) VALUES ($1,$2,$3,'unsupported.synthetic',$2,1)", [ids.schoolA, unknownEvent, t2.user.id]);
  await runWorkerOnce();
  assert.equal((await admin.query('SELECT status FROM core.outbox WHERE id=$1', [unknownEvent])).rows[0].status, 'pending');
  assert.equal((await admin.query('SELECT count(*)::int AS n FROM core.inbox WHERE event_id=$1', [unknownEvent])).rows[0].n, 0);
  console.log('D3 smoke passed: 001/002 upgrade, policy, privacy/RLS, overlap, concurrent review, reject/withdraw, replay/revocation, immutable bounded history, attendance/work/summary, current owners, simulated accept/fail/timeout, stale/duplicate delivery and exhausted leases.');
} finally {
  if (app) await app.close(); if (admin) await admin.end(); await closePools(); await db.stop();
}
