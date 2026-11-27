import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { randomBytes } from 'node:crypto';
import { after, describe, test } from 'node:test';
import { guardianInvitationEvents } from '../../dist/packages/contracts/src/index.js';
import { ids, key, school, http, denied, get, post, database, scoped, quote, drain, closeResources } from './d3-helpers.mjs';

// Independent acceptance for FR-02 invitations. All actors, classes, students,
// invitations and links below are NEW, in the runner's temporary cluster. The
// pre-seeded verified guardian links are never repaired or reused here.
const invitationsPath = (s, id) => `${school(s)}/guardian-invitations${id ? `/${id}` : ''}`;
const newTables = ['guardian_invitations'];
const secret = label => `合成FR02-${label}-${key()}`;
const sha = value => createHash('sha256').update(value).digest('hex');
const request = (session, path, body, extra = {}) => http(path, { session, method: 'POST', body, ...extra });

async function adminWork(schoolId, run) {
  const client = await database('admin').connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`stsf:school:${schoolId}`]);
    const result = await run(client);
    await client.query('COMMIT');
    return result;
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
}
async function world(schoolId = ids.schoolA) {
  return adminWork(schoolId, async client => {
    const classId = key();
    await client.query('INSERT INTO core.classes(school_id,id,name) VALUES ($1,$2,$3)', [schoolId, classId, secret('示例班级')]);
    const actors = [];
    async function actor(role) {
      const id = key(), displayName = secret(role), token = randomBytes(32).toString('hex');
      const csrfToken = createHmac('sha256', token).update('stsf:csrf:v1').digest('hex');
      const actorKey = `fr02-${id}`;
      await client.query('INSERT INTO auth.accounts(id,actor_key,display_name) VALUES ($1,$2,$3)', [id, actorKey, displayName]);
      await client.query("INSERT INTO core.memberships(school_id,id,user_id,display_name,role,valid_from) VALUES ($1,$2,$2,$3,$4,now()-interval '1 day')", [schoolId, id, displayName, role]);
      await client.query("INSERT INTO auth.sessions(token_hash,account_id,csrf_hash,expires_at) VALUES ($1,$2,$3,now()+interval '2 hours')", [sha(token), id, sha(csrfToken)]);
      const session = { user: { id, displayName }, actorKey, csrfToken, cookie: `stsf_session=${token}`, tokenHash: sha(token) };
      actors.push(id);
      return session;
    }
    const teacher = await actor('teacher');
    const teacher2 = await actor('teacher');
    const guardian = await actor('guardian');
    const studentId = key();
    await client.query('INSERT INTO core.students(school_id,id,class_id,name) VALUES ($1,$2,$3,$4)', [schoolId, studentId, classId, secret('学生')]);
    await client.query('INSERT INTO core.teaching_assignments(school_id,teacher_id,class_id,valid_from) VALUES ($1,$2,$3,now()-interval \'1 day\')', [schoolId, teacher.user.id, classId]);
    return { schoolId, classId, teacher, teacher2, guardian, studentId, actorIds: actors };
  });
}
async function create(w, body = {}, actor = w.teacher) {
  return post(actor, invitationsPath(w.schoolId), { studentId: w.studentId, guardianAccountKey: w.guardian.actorKey, ...body });
}
async function invitationRow(w, id) {
  return (await database('admin').query('SELECT to_jsonb(t) AS row FROM core.guardian_invitations t WHERE school_id=$1 AND id=$2', [w.schoolId, id])).rows[0].row;
}
async function linkRow(w, guardianId, studentId) {
  return (await database('admin').query('SELECT to_jsonb(t) AS row FROM core.guardian_links t WHERE school_id=$1 AND guardian_id=$2 AND student_id=$3', [w.schoolId, guardianId, studentId])).rows[0]?.row;
}

describe('D4 independent FR-02 guardian invitations', { concurrency: false }, () => {
  after(closeResources);

  test('teacher issues a class invitation: token plaintext appears once, the database keeps only its hash', async () => {
    const w = await world();
    const invitation = await create(w);
    assert.equal(invitation.state, 'pending');
    assert.ok(/^[0-9a-f-]{36}\.[0-9a-f]{64}$/.test(invitation.token), 'the one-time token is school-scoped and returned in plaintext once');
    assert.equal(invitation.invitedGuardianAccountId, w.guardian.user.id);
    assert.equal(invitation.version, 1);
    const row = await invitationRow(w, invitation.id);
    assert.equal(row.token_hash, sha(invitation.token), 'the stored hash matches the issued token');
    assert.ok(!JSON.stringify(row).includes(invitation.token), 'the invitation table never stores the plaintext token');
    for (const table of ['audit_events', 'outbox']) {
      const events = (await database('admin').query(`SELECT to_jsonb(t) AS row FROM core.${quote(table)} t WHERE aggregate_id=$1`, [invitation.id])).rows;
      assert.equal(events.length, 1);
      assert.equal(events[0].row.action ?? events[0].row.event_type, 'guardian.invitation_created');
      assert.ok(!JSON.stringify(events[0].row).includes(invitation.token), 'events stay metadata-only');
    }
    denied(await request(w.teacher2, invitationsPath(w.schoolId), { studentId: w.studentId }), 404, [],
      'a teacher of another class cannot invite for this student');
    denied(await request(w.teacher, invitationsPath(w.schoolId), { studentId: w.studentId, guardianAccountKey: 'ghost-account' }), 400, [],
      'an unknown guardian account key is a request-shape error');
    denied(await request(w.guardian, invitationsPath(w.schoolId), { studentId: w.studentId }), 404, [],
      'guardians cannot issue invitations');
    const guardianList = await get(w.guardian, invitationsPath(w.schoolId));
    assert.ok(guardianList.items.every(item => item.invitedGuardianAccountId === w.guardian.user.id),
      'guardians see only invitations addressed to themselves');
  });

  test('acceptance with the token creates an unverified link; wrong, expired and repeated tokens all fail closed', async () => {
    const w = await world();
    const invitation = await create(w);
    denied(await request(w.guardian, `${invitationsPath(w.schoolId)}/accept`, { token: `${w.schoolId}.${'0'.repeat(64)}` }), 404, [],
      'an unknown token is uniformly invisible');
    denied(await request(w.guardian, `${invitationsPath(w.schoolId)}/accept`, { token: `${ids.schoolB}.${'x'.repeat(64)}` }), 404, [],
      'a token naming another school is still uniformly invisible');
    const acceptedView = await post(w.guardian, `${invitationsPath(w.schoolId)}/accept`, { token: invitation.token });
    assert.equal(acceptedView.state, 'accepted');
    assert.equal(acceptedView.linkVerified, false, 'acceptance never verifies the relationship by itself');
    assert.ok(acceptedView.acceptedAt);
    const row = await invitationRow(w, invitation.id);
    assert.equal(row.state, 'accepted');
    assert.ok(row.accepted_at);
    const link = await linkRow(w, w.guardian.user.id, w.studentId);
    assert.equal(link.verified, false);
    assert.equal(link.active, true);
    denied(await request(w.guardian, `${invitationsPath(w.schoolId)}/accept`, { token: invitation.token }), 409, [],
      'the invitation can only be accepted once');
    denied(await request(w.guardian, `${invitationsPath(w.schoolId)}/accept`, { token: invitation.token }, { idempotencyKey: 'fresh-key' }), 409);
    denied(await request(w.guardian, `${invitationsPath(w.schoolId)}/accept`, { token: `${w.schoolId}.${'0'.repeat(64)}` }), 404);
    const second = await create(w);
    await adminWork(w.schoolId, async client => {
      await client.query("UPDATE core.guardian_invitations SET expires_at=now()-interval '1 minute' WHERE school_id=$1 AND id=$2", [w.schoolId, second.id]);
    });
    denied(await request(w.guardian, `${invitationsPath(w.schoolId)}/accept`, { token: second.token }), 409, [], 'expired invitations cannot be accepted');
    const expiredRow = await invitationRow(w, second.id);
    assert.ok(new Date(expiredRow.expires_at) < new Date());
  });

  test('teacher review approves the pending link and core.linked flips only after verification', async () => {
    const w = await world();
    const invitation = await create(w);
    await post(w.guardian, `${invitationsPath(w.schoolId)}/accept`, { token: invitation.token });
    assert.equal(await scoped(w.guardian, w.schoolId, async client =>
      (await client.query('SELECT core.linked($1,$2,$3) AS ok', [w.schoolId, w.studentId, w.guardian.user.id])).rows[0].ok), false,
      'an accepted but unreviewed link does not count as a live relationship');
    denied(await request(w.teacher, `${invitationsPath(w.schoolId, invitation.id)}/review`, { expectedVersion: 2, approve: 'yes' }), 400, [],
      'approve must be a boolean');
    const approved = await post(w.teacher, `${invitationsPath(w.schoolId, invitation.id)}/review`, { expectedVersion: invitation.version + 1, approve: true, note: secret('核验通过') });
    assert.equal(approved.state, 'accepted');
    assert.equal(approved.linkVerified, true);
    assert.equal(approved.reviewApproved, true);
    assert.equal(approved.reviewedByName, w.teacher.user.displayName);
    const link = await linkRow(w, w.guardian.user.id, w.studentId);
    assert.equal(link.verified, true);
    assert.equal(await scoped(w.guardian, w.schoolId, async client =>
      (await client.query('SELECT core.linked($1,$2,$3) AS ok', [w.schoolId, w.studentId, w.guardian.user.id])).rows[0].ok), true,
      'verification completes the live relationship');
    denied(await request(w.teacher, `${invitationsPath(w.schoolId, invitation.id)}/review`, { expectedVersion: invitation.version + 1, approve: false }), 409, [],
      'a reviewed invitation is terminal');
    const events = (await database('admin').query('SELECT event_type FROM core.outbox WHERE aggregate_id=$1 ORDER BY event_type', [invitation.id])).rows.map(row => row.event_type);
    assert.deepEqual(events, [...guardianInvitationEvents].sort());
    await drain();
    const queued = (await database('admin').query('SELECT status FROM core.outbox WHERE aggregate_id=$1', [invitation.id])).rows;
    assert.ok(queued.every(event => event.status === 'completed'), 'the worker acknowledges every declared invitation event');
  });

  test('rejecting a review revokes the pending link instead of verifying it', async () => {
    const w = await world();
    const invitation = await create(w);
    await post(w.guardian, `${invitationsPath(w.schoolId)}/accept`, { token: invitation.token });
    const rejected = await post(w.teacher2, `${invitationsPath(w.schoolId, invitation.id)}/review`, { expectedVersion: invitation.version + 1, approve: false, note: secret('信息不符') });
    assert.equal(rejected.state, 'revoked');
    assert.equal(rejected.reviewApproved, false);
    assert.equal(rejected.linkVerified, false);
    const link = await linkRow(w, w.guardian.user.id, w.studentId);
    assert.equal(link.active, false, 'a rejected claim leaves no active link');
    assert.ok(link.revoked_at);
    assert.equal(await scoped(w.guardian, w.schoolId, async client =>
      (await client.query('SELECT core.linked($1,$2,$3) AS ok', [w.schoolId, w.studentId, w.guardian.user.id])).rows[0].ok), false);
  });

  test('review and list are teacher-only; cross-school callers and guardians get the uniform invisible result', async () => {
    const w = await world(), other = await world(ids.schoolB);
    const invitation = await create(w);
    denied(await request(w.guardian, `${invitationsPath(w.schoolId, invitation.id)}/review`, { expectedVersion: 1, approve: true }), 404, [],
      'guardians cannot review invitations');
    denied(await request(other.teacher, `${invitationsPath(w.schoolId, invitation.id)}/review`, { expectedVersion: 1, approve: true }), 404, [],
      'cross-school teachers get the uniform invisible result for any payload');
    denied(await request(other.teacher, invitationsPath(w.schoolId), { studentId: w.studentId }), 404, [], 'cross-school creation is invisible');
    denied(await http(invitationsPath(w.schoolId), { session: other.teacher }), 404, [], 'cross-school list is invisible');
    denied(await http(invitationsPath(other.schoolId, invitation.id), { session: w.teacher }), 404, [], 'the id belongs to another school');
    denied(await request(w.teacher, `${invitationsPath(w.schoolId, key())}/review`, { expectedVersion: 1, approve: true }), 404, [],
      'an unknown invitation id stays invisible');
    denied(await request(w.teacher, `${invitationsPath(w.schoolId)}/accept`, { token: 'short' }), 400, [], 'malformed tokens fail as request-shape errors');
    const listed = await get(w.teacher2, invitationsPath(w.schoolId));
    assert.ok(listed.items.some(item => item.id === invitation.id), 'same-school teachers share the invitation list');
    const stored = await invitationRow(w, invitation.id);
    assert.ok(!listed.items.some(item => item.id === stored.id && item.schoolId !== w.schoolId), 'no foreign-school row leaks into the list');
    assert.ok(!listed.items.some(item => item.token), 'the list never re-reveals a one-time token');
  });

  test('idempotency and optimistic versions guard every invitation write', async () => {
    const w = await world();
    const createKey = key();
    const first = await post(w.teacher, invitationsPath(w.schoolId), { studentId: w.studentId, guardianAccountKey: w.guardian.actorKey }, createKey);
    const replay = await post(w.teacher, invitationsPath(w.schoolId), { studentId: w.studentId, guardianAccountKey: w.guardian.actorKey }, createKey);
    assert.equal(replay.id, first.id, 'the same key replays the same invitation');
    assert.equal(replay.token, undefined, 'a replay cannot re-reveal a one-time token: only its hash is stored');
    assert.equal(replay.state, first.state);
    assert.equal(replay.version, first.version);
    const idempotency = (await database('admin').query(
      'SELECT result FROM core.idempotency_keys WHERE school_id=$1 AND actor_id=$2 AND action=$3 AND key=$4',
      [w.schoolId, w.teacher.user.id, 'POST /guardian-invitations', createKey])).rows;
    assert.equal(idempotency.length, 1);
    assert.deepEqual(Object.keys(idempotency[0].result), ['id'], 'the replay record keeps only the invitation id');
    assert.ok(!JSON.stringify(idempotency[0].result).includes(first.token), 'the plaintext one-time token never reaches idempotency_keys.result');
    assert.equal(await invitationRow(w, first.id).then(row => row.token_hash), sha(first.token), 'the replay did not mint a second invitation');
    denied(await request(w.teacher, invitationsPath(w.schoolId), { studentId: w.studentId }, { idempotencyKey: createKey }), 409, [],
      'a different body under the same key conflicts');
    await post(w.guardian, `${invitationsPath(w.schoolId)}/accept`, { token: first.token });
    const reviewKey = key();
    const approved = await post(w.teacher, `${invitationsPath(w.schoolId, first.id)}/review`, { expectedVersion: first.version + 1, approve: true }, reviewKey);
    assert.deepEqual(await post(w.teacher, `${invitationsPath(w.schoolId, first.id)}/review`, { expectedVersion: first.version + 1, approve: true }, reviewKey), approved,
      'same key replays identically');
    denied(await request(w.teacher, `${invitationsPath(w.schoolId, first.id)}/review`, { expectedVersion: first.version + 1, approve: false }, { idempotencyKey: reviewKey }), 409);
    denied(await request(w.teacher, `${invitationsPath(w.schoolId, first.id)}/review`, { expectedVersion: first.version + 1, approve: true }), 409, [],
      'the invitation is already reviewed');
    denied(await request(w.teacher, `${invitationsPath(w.schoolId, first.id)}/review`, { expectedVersion: first.version, approve: true }), 409, [], 'stale versions conflict');
    denied(await request(w.teacher, `${invitationsPath(w.schoolId, first.id)}/review`, { expectedVersion: 0, approve: true }), 400);
    for (const idempotencyKey of [null, '', 'x'.repeat(129)]) {
      denied(await request(w.teacher, invitationsPath(w.schoolId), { studentId: w.studentId }, { idempotencyKey }), 400, [], 'malformed keys fail closed');
    }
  });

  test('the invitation list honours the requested page size exactly', async () => {
    const w = await world();
    for (let index = 0; index < 51; index += 1) {
      const created = await post(w.teacher, invitationsPath(w.schoolId), { studentId: w.studentId, guardianAccountKey: w.guardian.actorKey });
      assert.ok(created.id);
    }
    const page = await get(w.teacher, `${invitationsPath(w.schoolId)}?limit=50`);
    assert.equal(page.items.length, 50, 'a request for 50 answers 50, never the 51st probe row');
    assert.ok(page.nextCursor, 'the 51st row is only used to prove another page exists');
    assert.equal(new Set(page.items.map(item => item.id)).size, 50);
    const next = await get(w.teacher, `${invitationsPath(w.schoolId)}?limit=50&cursor=${encodeURIComponent(page.nextCursor)}`);
    assert.ok(next.items.length >= 1, 'the cursor still opens the following page');
    assert.ok(!next.items.some(item => page.items.some(previous => previous.id === item.id)), 'pages do not overlap');
  });

  test('new table FORCE RLS with composite tenant FKs; the command stays the single write path', async () => {
    const w = await world();
    const invitation = await create(w);
    const catalog = (await database('admin').query(`SELECT c.relname,c.relrowsecurity,c.relforcerowsecurity,
      has_table_privilege('stsf_worker',c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE') AS worker_any,
      has_table_privilege('stsf_app',c.oid,'UPDATE,DELETE,TRUNCATE') AS app_mutate,
      has_table_privilege('stsf_app',c.oid,'INSERT') AS app_insert,
      has_table_privilege('stsf_app',c.oid,'SELECT') AS app_select
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='core' AND c.relname=ANY($1::text[])`, [newTables])).rows;
    assert.equal(catalog.length, newTables.length);
    for (const table of catalog) {
      assert.equal(table.relrowsecurity, true);
      assert.equal(table.relforcerowsecurity, true);
      assert.equal(table.worker_any, false, `${table.relname} is fully invisible to the worker`);
      assert.equal(table.app_mutate, false, `${table.relname} has no direct mutation grant: the command is the single write path`);
      assert.equal(table.app_select, true);
      assert.equal(table.app_insert, false);
    }
    const constraints = (await database('admin').query(`SELECT con.conname,
      ARRAY_TO_STRING(ARRAY(SELECT a.attname FROM unnest(con.conkey) AS k(attnum) JOIN pg_attribute a ON a.attrelid=con.conrelid AND a.attnum=k.attnum ORDER BY k.attnum), ',') AS local_columns,
      ARRAY_TO_STRING(ARRAY(SELECT a.attname FROM unnest(con.confkey) AS k(attnum) JOIN pg_attribute a ON a.attrelid=con.conrelid AND a.attnum=k.attnum ORDER BY k.attnum), ',') AS referenced_columns
      FROM pg_constraint con JOIN pg_class c ON c.oid=con.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='core' AND c.relname=ANY($1::text[]) AND con.contype='f'`, [newTables])).rows;
    assert.ok(constraints.length >= 3);
    for (const fk of constraints) {
      assert.equal(fk.local_columns.split(',')[0], 'school_id', fk.conname);
      assert.equal(fk.referenced_columns.split(',')[0], 'school_id', fk.conname);
    }
    const functions = (await database('admin').query(`SELECT p.proname,p.prosecdef,p.proconfig,
      has_function_privilege('stsf_worker',p.oid,'EXECUTE') AS worker_execute,
      has_function_privilege('stsf_app',p.oid,'EXECUTE') AS app_execute
      FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
      WHERE n.nspname='core' AND p.proname IN ('guardian_invitation_command','guardian_invitation_emit')`)).rows;
    assert.equal(functions.length, 2);
    for (const fn of functions) {
      assert.equal(fn.worker_execute, false);
      assert.ok(fn.proconfig.some(value => /^search_path=pg_catalog,\s*core$/.test(value)));
    }
    const command = functions.find(fn => fn.proname === 'guardian_invitation_command');
    assert.equal(command.app_execute, true);
    assert.equal(command.prosecdef, true);
    assert.equal(functions.find(fn => fn.proname === 'guardian_invitation_emit').app_execute, false, 'the emit helper stays private');
    await assert.rejects(scoped(w.teacher, w.schoolId, client => client.query(
      'SELECT core.guardian_invitation_command($1,$2,$3,$4,$5::jsonb,$6,$7)', [w.schoolId, 'review', invitation.id, 1, '{}', key(), 'guardian.invitation_reviewed']), 'worker'),
      error => error.code === '42501', 'the worker cannot invoke the command');
    await assert.rejects(scoped(w.teacher, w.schoolId, client => client.query(
      "UPDATE core.guardian_invitations SET state='accepted' WHERE school_id=$1 AND id=$2", [w.schoolId, invitation.id]), 'app'),
      error => error.code === '42501', 'no direct table-write bypass exists');
    const guardianRows = await scoped(w.guardian, w.schoolId, client =>
      client.query('SELECT to_jsonb(t) AS row FROM core.guardian_invitations t'));
    assert.ok(guardianRows.rows.every(row => row.row.invited_guardian_account_id === w.guardian.user.id),
      'guardians see only their own addressed invitations through RLS');
  });
});
