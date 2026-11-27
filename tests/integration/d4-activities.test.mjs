import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { after, describe, test } from 'node:test';
import {
  ids, key, school, http, status, denied, get, post, database, scoped, quote,
  auditFailure, drain, closeResources,
} from './d3-helpers.mjs';

// Independent acceptance for FR-08 activities and after-school services. All
// actors, classes, students and links below are NEW, in the runner's temporary
// cluster. Never repair D1-D3 seed relationships or touch a dev DB.
const activities = (s, id) => `${school(s)}/activities${id ? `/${id}` : ''}`;
const tables = ['activities', 'activity_signups'];
const secret = label => `合成FR08-${label}-${key()}`;
const sha = value => createHash('sha256').update(value).digest('hex');
const request = (session, path, body, extra = {}) => http(path, { session, method: 'POST', body, ...extra });
const minute = 60_000;
const from = () => new Date(Date.now() - 60 * minute).toISOString();
const until = () => new Date(Date.now() + 24 * 60 * minute).toISOString();

async function adminWork(schoolId, run) {
  const client = await database('admin').connect(); // d3 helper validates temporary cluster + API ports
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`stsf:school:${schoolId}`]);
    const result = await run(client);
    await client.query('COMMIT');
    return result;
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
}
async function world(size = 2, schoolId = ids.schoolA) {
  return adminWork(schoolId, async client => {
    const classId = key(), otherClassId = key();
    for (const id of [classId, otherClassId]) await client.query('INSERT INTO core.classes(school_id,id,name) VALUES ($1,$2,$3)', [schoolId, id, secret('独立班级')]);
    const actors = [];
    async function actor(role) {
      const id = key(), displayName = secret(role), token = randomBytes(32).toString('hex');
      const csrfToken = createHmac('sha256', token).update('stsf:csrf:v1').digest('hex');
      await client.query('INSERT INTO auth.accounts(id,actor_key,display_name) VALUES ($1,$2,$3)', [id, `fr08-${id}`, displayName]);
      await client.query("INSERT INTO core.memberships(school_id,id,user_id,display_name,role,valid_from) VALUES ($1,$2,$2,$3,$4,now()-interval '1 day')", [schoolId, id, displayName, role]);
      await client.query("INSERT INTO auth.sessions(token_hash,account_id,csrf_hash,expires_at) VALUES ($1,$2,$3,now()+interval '2 hours')", [sha(token), id, sha(csrfToken)]);
      const session = { user: { id, displayName }, csrfToken, cookie: `stsf_session=${token}`, tokenHash: sha(token) };
      actors.push(id);
      return session;
    }
    const owner = await actor('teacher'), colleague = await actor('teacher'), outsider = await actor('teacher');
    for (const teacher of [owner, colleague]) {
      await client.query("INSERT INTO core.teaching_assignments(school_id,teacher_id,class_id,valid_from) VALUES ($1,$2,$3,now()-interval '1 day')", [schoolId, teacher.user.id, classId]);
    }
    await client.query("INSERT INTO core.teaching_assignments(school_id,teacher_id,class_id,valid_from) VALUES ($1,$2,$3,now()-interval '1 day')", [schoolId, outsider.user.id, otherClassId]);
    const guardians = [];
    for (let i = 0; i < size; i++) {
      const guardian = await actor('guardian');
      guardian.studentId = key();
      await client.query('INSERT INTO core.students(school_id,id,class_id,name) VALUES ($1,$2,$3,$4)', [schoolId, guardian.studentId, classId, secret(`学生${i}`)]);
      await client.query("INSERT INTO core.guardian_links(school_id,id,guardian_id,student_id,verified,valid_from) VALUES ($1,$2,$3,$4,true,now()-interval '1 day')", [schoolId, key(), guardian.user.id, guardian.studentId]);
      guardians.push(guardian);
    }
    const coGuardian = await actor('guardian');
    coGuardian.studentId = guardians[0].studentId;
    await client.query("INSERT INTO core.guardian_links(school_id,id,guardian_id,student_id,verified,valid_from) VALUES ($1,$2,$3,$4,true,now()-interval '1 day')", [schoolId, key(), coGuardian.user.id, coGuardian.studentId]);
    const otherClassStudent = key();
    await client.query('INSERT INTO core.students(school_id,id,class_id,name) VALUES ($1,$2,$3,$4)', [schoolId, otherClassStudent, otherClassId, secret('他班学生')]);
    const outsiderChild = await actor('guardian');
    outsiderChild.studentId = otherClassStudent;
    await client.query("INSERT INTO core.guardian_links(school_id,id,guardian_id,student_id,verified,valid_from) VALUES ($1,$2,$3,$4,true,now()-interval '1 day')", [schoolId, key(), outsiderChild.user.id, outsiderChild.studentId]);
    return { schoolId, classId, otherClassId, owner, colleague, outsider, guardians, coGuardian, outsiderChild, actorIds: actors };
  });
}
const activityInput = (w, extra = {}) => ({ classId: w.classId, title: secret('课后足球'), kind: 'sports',
  description: secret('合成活动说明'), capacity: 2, signupFrom: from(), signupUntil: until(), ...extra });
const create = (w, extra = {}, actor = w.owner) => post(actor, activities(w.schoolId), activityInput(w, extra));
const signup = (w, activity, guardian, extra = {}, idempotencyKey = key()) =>
  post(guardian, `${activities(w.schoolId, activity.id)}/signup`, { expectedVersion: activity.version, studentId: guardian.studentId, ...extra }, idempotencyKey);
async function metadata(w, aggregateIds) {
  const result = {};
  for (const table of ['audit_events', 'outbox', 'idempotency_keys']) {
    const clause = table === 'idempotency_keys' ? 'actor_id=ANY($1::uuid[])' : 'aggregate_id=ANY($1::uuid[])';
    result[table] = (await database('admin').query(`SELECT to_jsonb(t) AS row FROM core.${quote(table)} t WHERE ${clause} ORDER BY to_jsonb(t)::text`,
      [table === 'idempotency_keys' ? w.actorIds : aggregateIds])).rows.map(row => row.row);
  }
  return result;
}
const counts = async id => (await database('admin').query(`SELECT state,count(*)::int AS n FROM core.activity_signups
  WHERE activity_id=$1 GROUP BY state ORDER BY state`, [id])).rows;

describe('D4 independent FR-08 activities and after-school services', { concurrency: false }, () => {
  after(closeResources);

  test('owner lifecycle: create, list, guardian signup, close, activity cancellation releases every seat', async () => {
    const w = await world(3);
    const created = await create(w);
    assert.equal(created.state, 'open');
    assert.equal(created.version, 1);
    assert.equal(created.ownerId, w.owner.user.id);
    assert.equal(created.confirmedCount, 0);
    assert.equal(created.canManage, true);
    for (const extra of [{ capacity: 0 }, { capacity: 51 }, { capacity: 1.5 }, { kind: 'unknown' }, { title: '' },
      { signupUntil: new Date(Date.now() - 2 * 3600000).toISOString() }, { description: 'x'.repeat(2001) }]) {
      denied(await request(w.owner, activities(w.schoolId), activityInput(w, extra)), 400);
    }
    for (const classId of [w.otherClassId, ids.classB]) denied(await request(w.owner, activities(w.schoolId), activityInput(w, { classId })), 404);
    denied(await request(w.guardians[0], activities(w.schoolId), activityInput(w)), [403, 404]);
    const listed = await get(w.owner, `${activities(w.schoolId)}?classId=${w.classId}`);
    assert.ok(listed.items.some(item => item.id === created.id));
    const otherClass = await get(w.outsider, `${activities(w.schoolId)}?classId=${w.otherClassId}`);
    assert.ok(!otherClass.items.some(item => item.id === created.id));
    denied(await http(`${activities(w.schoolId)}?classId=${w.otherClassId}`, { session: w.guardians[0] }), 404);
    const seen = await get(w.guardians[0], activities(w.schoolId, created.id));
    assert.equal(seen.title, created.title);
    assert.equal(seen.canSignup, true);
    assert.deepEqual(seen.signups, [], 'no signup of another family is visible');
    const first = await signup(w, created, w.guardians[0]);
    assert.equal(first.signup.state, 'confirmed');
    assert.equal(first.signup.position, 1);
    assert.equal(first.confirmedCount, 1);
    const second = await signup(w, created, w.guardians[1]);
    assert.equal(second.signup.state, 'confirmed');
    const third = await signup(w, created, w.guardians[2]);
    assert.equal(third.signup.state, 'waitlisted', 'capacity 2 is already exhausted');
    assert.equal(third.signup.position, 3);
    const teacherView = await get(w.owner, activities(w.schoolId, created.id));
    assert.equal(teacherView.signups.length, 3, 'the owning teacher sees the class roster');
    assert.equal(teacherView.waitlistedCount, 1);
    const closed = await post(w.owner, `${activities(w.schoolId, created.id)}/close`, { expectedVersion: created.version });
    assert.equal(closed.state, 'closed');
    assert.equal(closed.version, created.version + 1);
    denied(await request(w.owner, `${activities(w.schoolId, created.id)}/close`, { expectedVersion: created.version }), 409);
    denied(await request(w.guardians[0], `${activities(w.schoolId, created.id)}/signup`,
      { expectedVersion: closed.version, studentId: w.guardians[0].studentId }), 409, [], 'a closed activity accepts no signup');
    const cancelled = await post(w.owner, `${activities(w.schoolId, created.id)}/cancel`, { expectedVersion: closed.version });
    assert.equal(cancelled.state, 'cancelled');
    assert.deepEqual((await counts(created.id)).map(row => [row.state, row.n]), [['cancelled', 3]]);
    denied(await request(w.owner, `${activities(w.schoolId, created.id)}/cancel`, { expectedVersion: cancelled.version }), 409);
  });

  test('20 guardians race for 5 seats: exactly 5 confirmed, 15 waitlisted in one queue; a release promotes the head', async () => {
    const w = await world(20), activity = await create(w, { capacity: 5 });
    const results = [];
    // Waves of ten keep every request on a live pool connection while all five
    // seats are contended concurrently.
    for (let offset = 0; offset < w.guardians.length; offset += 10) {
      results.push(...await Promise.all(w.guardians.slice(offset, offset + 10).map(g => request(g, `${activities(w.schoolId, activity.id)}/signup`,
        { expectedVersion: activity.version, studentId: g.studentId }))));
    }
    assert.ok(results.every(result => [200, 201].includes(result.status)), `every attempt resolves readably: ${JSON.stringify(results.filter(r => ![200, 201].includes(r.status)).map(r => [r.status, r.data]))}`);
    const views = results.map(result => result.data);
    assert.equal(views.filter(view => view.signup.state === 'confirmed').length, 5);
    assert.equal(views.filter(view => view.signup.state === 'waitlisted').length, 15);
    assert.deepEqual((await counts(activity.id)).map(row => [row.state, row.n]), [['confirmed', 5], ['waitlisted', 15]]);
    const waitlist = views.filter(view => view.signup.state === 'waitlisted').map(view => view.signup.position).sort((a, b) => a - b);
    assert.deepEqual(waitlist, Array.from({ length: 15 }, (_, index) => index + 6), 'queue tickets stay unique and ordered');
    const teacher = await get(w.owner, activities(w.schoolId, activity.id));
    assert.equal(teacher.version, activity.version, 'signup never moves the activity version');
    const head = teacher.signups.filter(item => item.state === 'waitlisted').sort((a, b) => a.position - b.position)[0];
    const winner = views.find(view => view.signup.state === 'confirmed');
    const guardian = w.guardians[views.indexOf(winner)];
    const released = await post(guardian, `${activities(w.schoolId, activity.id)}/cancel-signup`,
      { expectedVersion: winner.signup.version, studentId: guardian.studentId });
    assert.equal(released.signup.state, 'cancelled');
    assert.ok(released.promoted, 'a released seat is refilled atomically');
    assert.equal(released.promoted.id, head.id, 'the earliest waitlisted child is promoted');
    assert.equal(released.promoted.position, head.position);
    assert.equal(released.confirmedCount, 5);
    assert.equal(released.waitlistedCount, 14);
    assert.deepEqual((await counts(activity.id)).map(row => [row.state, row.n]), [['cancelled', 1], ['confirmed', 5], ['waitlisted', 14]]);
  });

  test('cancellation promotes strictly in queue order and a cancelled child may rejoin at the tail', async () => {
    const w = await world(4), activity = await create(w, { capacity: 1 });
    const first = await signup(w, activity, w.guardians[0]);
    const queued = [];
    for (const guardian of [w.guardians[1], w.guardians[2], w.guardians[3]]) queued.push(await signup(w, activity, guardian));
    assert.deepEqual(queued.map(view => [view.signup.state, view.signup.position]), [['waitlisted', 2], ['waitlisted', 3], ['waitlisted', 4]]);
    const step1 = await post(w.guardians[0], `${activities(w.schoolId, activity.id)}/cancel-signup`,
      { expectedVersion: first.signup.version, studentId: w.guardians[0].studentId });
    assert.equal(step1.promoted.id, queued[0].signup.id);
    const step2 = await post(w.guardians[1], `${activities(w.schoolId, activity.id)}/cancel-signup`,
      { expectedVersion: queued[0].signup.version + 1, studentId: w.guardians[1].studentId });
    assert.equal(step2.promoted.id, queued[1].signup.id, 'the queue does not sort by cancel time');
    const rejoined = await signup(w, activity, w.guardians[0]);
    assert.equal(rejoined.signup.state, 'waitlisted', 'the seat is held by the next child');
    assert.ok(rejoined.signup.position > queued[2].signup.position, 'a returning child joins the tail');
  });

  test('guardians act only for their own verified child in their own class; co-guardians cannot duplicate or cancel', async () => {
    const w = await world(), other = await world(2, ids.schoolB), activity = await create(w);
    const view = await signup(w, activity, w.guardians[0]);
    denied(await request(w.guardians[1], `${activities(w.schoolId, activity.id)}/signup`,
      { expectedVersion: activity.version, studentId: w.guardians[0].studentId }), 404, [], 'another family child');
    denied(await request(w.outsiderChild, `${activities(w.schoolId, activity.id)}/signup`,
      { expectedVersion: activity.version, studentId: w.outsiderChild.studentId }), 404, [], 'child outside the activity class');
    denied(await request(other.guardians[0], `${activities(other.schoolId, activity.id)}/signup`,
      { expectedVersion: activity.version, studentId: other.guardians[0].studentId }), 404, [], 'the activity id belongs to another school');
    denied(await http(activities(w.schoolId, activity.id), { session: other.guardians[0] }), 404);
    denied(await request(w.coGuardian, `${activities(w.schoolId, activity.id)}/signup`,
      { expectedVersion: activity.version, studentId: w.coGuardian.studentId }), 409, [], 'the same child is already registered');
    denied(await request(w.coGuardian, `${activities(w.schoolId, activity.id)}/cancel-signup`,
      { expectedVersion: view.signup.version, studentId: view.signup.studentId }), 404, [], 'only the guardian who registered can cancel');
    denied(await request(w.guardians[1], `${activities(w.schoolId, activity.id)}/cancel-signup`,
      { expectedVersion: view.signup.version, studentId: w.guardians[0].studentId }), 404);
    for (const path of ['close', 'cancel', 'transfer']) {
      denied(await request(w.guardians[0], `${activities(w.schoolId, activity.id)}/${path}`,
        path === 'transfer' ? { expectedVersion: activity.version, teacherId: w.colleague.user.id } : { expectedVersion: activity.version }), 404,
      [], 'guardians never manage an activity');
    }
    const ownRows = (await scoped(w.guardians[1], w.schoolId, client => client.query('SELECT to_jsonb(t) AS row FROM core.activity_signups t'))).rows;
    assert.deepEqual(ownRows, [], 'SQL RLS hides another family registration');
    const guardianActivity = await get(w.guardians[0], activities(w.schoolId, activity.id));
    assert.equal(guardianActivity.signups.length, 1);
    assert.equal(guardianActivity.canManage, false);
  });

  test('only the owner manages an activity; handover moves management to another valid teacher', async () => {
    const w = await world(), activity = await create(w);
    for (const path of ['close', 'cancel', 'transfer']) {
      denied(await request(w.colleague, `${activities(w.schoolId, activity.id)}/${path}`,
        path === 'transfer' ? { expectedVersion: activity.version, teacherId: w.colleague.user.id } : { expectedVersion: activity.version }), 404,
      [], 'a same-class colleague is not the owner');
    }
    denied(await http(activities(w.schoolId, activity.id), { session: w.outsider }), 404, [], 'a teacher of another class cannot read it');
    for (const teacherId of [w.guardians[0].user.id, key(), ids.studentB]) {
      denied(await request(w.owner, `${activities(w.schoolId, activity.id)}/transfer`,
        { expectedVersion: activity.version, teacherId }), [404, 409], [], 'only a valid teacher of this school takes over');
    }
    const transferKey = key(), body = { expectedVersion: activity.version, teacherId: w.colleague.user.id };
    const transferred = await post(w.owner, `${activities(w.schoolId, activity.id)}/transfer`, body, transferKey);
    assert.equal(transferred.ownerId, w.colleague.user.id);
    assert.equal(transferred.version, activity.version + 1);
    assert.equal(transferred.canManage, false, 'the previous owner no longer manages');
    denied(await request(w.owner, `${activities(w.schoolId, activity.id)}/transfer`, body, { idempotencyKey: transferKey }), 404, [],
      'a transferred-out owner cannot replay: replays re-authorize before the stored id');
    denied(await request(w.owner, `${activities(w.schoolId, activity.id)}/close`, { expectedVersion: transferred.version }), 404);
    const closed = await post(w.colleague, `${activities(w.schoolId, activity.id)}/close`, { expectedVersion: transferred.version });
    assert.equal(closed.state, 'closed');
    assert.equal(closed.canManage, true);
  });

  test('idempotent signup and cancellation replay exactly; stale versions and malformed keys fail closed', async () => {
    const w = await world(), activity = await create(w, { capacity: 1 });
    const signupKey = key(), body = { expectedVersion: activity.version, studentId: w.guardians[0].studentId };
    const first = await post(w.guardians[0], `${activities(w.schoolId, activity.id)}/signup`, body, signupKey);
    const effects = await metadata(w, [activity.id, first.signup.id]);
    assert.deepEqual(await post(w.guardians[0], `${activities(w.schoolId, activity.id)}/signup`, body, signupKey), first);
    assert.deepEqual(await metadata(w, [activity.id, first.signup.id]), effects, 'a replay writes nothing');
    denied(await request(w.guardians[0], `${activities(w.schoolId, activity.id)}/signup`,
      { ...body, studentId: w.guardians[1].studentId }, { idempotencyKey: signupKey }), [404, 409]);
    for (const extra of [{ expectedVersion: 0 }, { expectedVersion: '1' }]) {
      denied(await request(w.guardians[1], `${activities(w.schoolId, activity.id)}/signup`,
        { expectedVersion: activity.version, studentId: w.guardians[1].studentId, ...extra }), 400);
    }
    denied(await request(w.guardians[1], `${activities(w.schoolId, activity.id)}/signup`,
      { expectedVersion: activity.version + 1, studentId: w.guardians[1].studentId }), 409, [], 'stale activity version');
    for (const idempotencyKey of [null, '', 'x'.repeat(129)]) {
      denied(await http(`${activities(w.schoolId, activity.id)}/signup`, { session: w.guardians[1], method: 'POST', body, idempotencyKey }), 400);
    }
    const cancelKey = key(), cancelBody = { expectedVersion: first.signup.version, studentId: w.guardians[0].studentId };
    const cancelled = await post(w.guardians[0], `${activities(w.schoolId, activity.id)}/cancel-signup`, cancelBody, cancelKey);
    const cancelEffects = await metadata(w, [activity.id, first.signup.id]);
    assert.deepEqual(await post(w.guardians[0], `${activities(w.schoolId, activity.id)}/cancel-signup`, cancelBody, cancelKey), cancelled);
    assert.deepEqual(await metadata(w, [activity.id, first.signup.id]), cancelEffects);
    denied(await request(w.guardians[0], `${activities(w.schoolId, activity.id)}/cancel-signup`, cancelBody), 409, [], 'already cancelled');
    denied(await request(w.guardians[0], `${activities(w.schoolId, activity.id)}/cancel-signup`,
      { ...cancelBody, expectedVersion: cancelled.signup.version + 1 }), 409);
  });

  test('new tables FORCE RLS with composite tenant keys; the command is the single participant write path', async () => {
    const w = await world(), activity = await create(w);
    const catalog = (await database('admin').query(`SELECT c.relname,c.relrowsecurity,c.relforcerowsecurity,
      has_table_privilege('stsf_worker',c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE') AS worker_any,
      has_table_privilege('stsf_app',c.oid,'UPDATE,DELETE,TRUNCATE') AS app_mutate,
      has_table_privilege('stsf_app',c.oid,'SELECT') AS app_read,
      has_table_privilege('stsf_app',c.oid,'INSERT') AS app_insert
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='core' AND c.relname=ANY($1::text[])`, [tables])).rows;
    assert.equal(catalog.length, tables.length);
    for (const table of catalog) {
      assert.equal(table.relrowsecurity, true);
      assert.equal(table.relforcerowsecurity, true);
      assert.equal(table.worker_any, false, `${table.relname} is invisible to the worker`);
      assert.equal(table.app_mutate, false, `${table.relname} has no direct mutation grant`);
      assert.equal(table.app_read, true);
    }
    assert.equal(catalog.find(table => table.relname === 'activities').app_insert, true, 'activity creation keeps its INSERT grant');
    assert.equal(catalog.find(table => table.relname === 'activity_signups').app_insert, false, 'signups run only through the command');
    const constraints = (await database('admin').query(`SELECT c.relname,con.conname,
      ARRAY_TO_STRING(ARRAY(SELECT a.attname FROM unnest(con.conkey) AS k(attnum) JOIN pg_attribute a ON a.attrelid=con.conrelid AND a.attnum=k.attnum ORDER BY k.attnum), ',') AS local_columns,
      ARRAY_TO_STRING(ARRAY(SELECT a.attname FROM unnest(con.confkey) AS k(attnum) JOIN pg_attribute a ON a.attrelid=con.conrelid AND a.attnum=k.attnum ORDER BY k.attnum), ',') AS referenced_columns
      FROM pg_constraint con JOIN pg_class c ON c.oid=con.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='core' AND c.relname=ANY($1::text[]) AND con.contype='f'`, [tables])).rows;
    assert.ok(constraints.length >= 4);
    for (const fk of constraints) {
      assert.equal(fk.local_columns.split(',')[0], 'school_id', fk.conname);
      assert.equal(fk.referenced_columns.split(',')[0], 'school_id', fk.conname);
    }
    const functions = (await database('admin').query(`SELECT p.proname,p.prosecdef,p.proconfig,
      has_function_privilege('stsf_worker',p.oid,'EXECUTE') AS worker_execute,
      has_function_privilege('stsf_app',p.oid,'EXECUTE') AS app_execute
      FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='core'
      AND p.proname IN ('activity_command','activity_emit','activity_audit','activity_context','activity_signups_context')`)).rows;
    assert.equal(functions.length, 5);
    for (const fn of functions) {
      assert.equal(fn.worker_execute, false);
      assert.ok(fn.proconfig.some(value => /^search_path=pg_catalog,\s*core$/.test(value)));
      assert.equal(fn.prosecdef, true);
    }
    for (const name of ['activity_command', 'activity_context', 'activity_signups_context']) {
      assert.equal(functions.find(entry => entry.proname === name).app_execute, true);
    }
    for (const name of ['activity_emit', 'activity_audit']) {
      assert.equal(functions.find(entry => entry.proname === name).app_execute, false, 'the emit helpers stay private');
    }
    await assert.rejects(scoped(w.owner, w.schoolId, client => client.query(
      'SELECT core.activity_command($1,$2,$3,$4,$5::jsonb,$6,$7)', [w.schoolId, 'close', activity.id, 1, '{}', key(), null]), 'worker'),
      error => error.code === '42501', 'the worker cannot invoke the command');
    await assert.rejects(scoped(w.owner, w.schoolId, client => client.query(
      "UPDATE core.activities SET state='closed' WHERE school_id=$1 AND id=$2", [w.schoolId, activity.id]), 'app'),
      error => error.code === '42501', 'no direct table-write bypass exists');
    await assert.rejects(scoped(w.owner, w.schoolId, client => client.query(
      'DELETE FROM core.activity_signups'), 'app'), error => error.code === '42501');
  });

  test('audit and outbox stay metadata-only, acknowledge through the worker, and survive an audit fault rollback', async () => {
    const w = await world(), activity = await create(w), title = activity.title, description = activity.description;
    const view = await signup(w, activity, w.guardians[0]);
    const cancelled = await post(w.guardians[0], `${activities(w.schoolId, activity.id)}/cancel-signup`,
      { expectedVersion: view.signup.version, studentId: w.guardians[0].studentId });
    assert.equal(cancelled.signup.state, 'cancelled');
    const effects = await metadata(w, [activity.id, view.signup.id]);
    for (const value of Object.values(effects).flat()) {
      assert.ok(!JSON.stringify(value).includes(title), 'the activity title never travels through events');
      assert.ok(!JSON.stringify(value).includes(description), 'the description never travels through events');
      assert.ok(!JSON.stringify(value).includes(w.guardians[0].studentId), 'no child identifier is mirrored into events');
    }
    assert.deepEqual([...new Set(effects.outbox.map(event => event.event_type))].sort(),
      ['activity.created', 'activity.signup_cancelled', 'activity.signup_confirmed'].sort());
    assert.ok(effects.audit_events.every(event => typeof event.request_id === 'string' && event.request_id.length > 0), 'audit rows always carry a request id');
    await drain();
    const queued = (await database('admin').query(`SELECT status FROM core.outbox WHERE aggregate_id=ANY($1::uuid[])`,
      [[activity.id, view.signup.id]])).rows;
    assert.equal(queued.length, effects.outbox.length);
    assert.ok(queued.every(event => event.status === 'completed'), 'the worker acknowledges every declared activity event');
    assert.equal((await database('admin').query(`SELECT count(*)::int AS n FROM core.inbox WHERE event_id IN
      (SELECT id FROM core.outbox WHERE aggregate_id=ANY($1::uuid[]))`, [[activity.id, view.signup.id]])).rows[0].n, effects.outbox.length);
    const second = await create(w, { title: secret('待回滚') });
    await auditFailure(w.schoolId, second.id, async () => {
      denied(await request(w.owner, `${activities(w.schoolId, second.id)}/close`, { expectedVersion: second.version }), 500);
      const after = await get(w.owner, activities(w.schoolId, second.id));
      assert.equal(after.state, 'open');
      assert.equal(after.version, second.version);
    });
    assert.equal((await post(w.owner, `${activities(w.schoolId, second.id)}/close`, { expectedVersion: second.version })).state, 'closed',
      'the activity stays usable after the fault');
  });
});