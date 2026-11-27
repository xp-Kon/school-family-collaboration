import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { after, describe, test } from 'node:test';
import {
  ids, key, school, http, denied, get, post, database, scoped, quote,
  auditFailure, drain, closeResources,
} from './d3-helpers.mjs';

// Independent acceptance for FR-09 health and life collaboration. All actors,
// classes and students below are NEW, in the runner's temporary cluster. The
// audience is strictly author + current guardians + current class teachers.
const records = (s, id) => `${school(s)}/health-records${id ? `/${id}` : ''}`;
const table = 'health_life_records';
const secret = label => `合成健康-${label}-${key()}`;
const request = (session, path, body, extra = {}) => http(path, { session, method: 'POST', body, ...extra });
const input = (w, extra = {}) => ({ studentId: w.studentId, kind: 'clinic', summary: secret('最小必要说明'), detail: secret('交接细节'), ...extra });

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
async function world(schoolId = ids.schoolA) {
  return adminWork(schoolId, async client => {
    const classId = key(), otherClassId = key();
    for (const id of [classId, otherClassId]) await client.query('INSERT INTO core.classes(school_id,id,name) VALUES ($1,$2,$3)', [schoolId, id, secret('班级')]);
    const actorIds = [];
    async function actor(role) {
      const id = key(), displayName = secret(role), token = randomBytes(32).toString('hex');
      const csrfToken = createHmac('sha256', token).update('stsf:csrf:v1').digest('hex');
      await client.query('INSERT INTO auth.accounts(id,actor_key,display_name) VALUES ($1,$2,$3)', [id, `d4h-${id}`, displayName]);
      await client.query("INSERT INTO core.memberships(school_id,id,user_id,display_name,role,valid_from) VALUES ($1,$2,$2,$3,$4,now()-interval '1 day')", [schoolId, id, displayName, role]);
      await client.query("INSERT INTO auth.sessions(token_hash,account_id,csrf_hash,expires_at) VALUES ($1,$2,$3,now()+interval '2 hours')", [createHash('sha256').update(token).digest('hex'), id, createHash('sha256').update(csrfToken).digest('hex')]);
      actorIds.push(id);
      return { user: { id, displayName }, csrfToken, cookie: `stsf_session=${token}` };
    }
    const host = await actor('teacher'), colleague = await actor('teacher'), far = await actor('teacher');
    for (const teacher of [host, colleague]) await client.query("INSERT INTO core.teaching_assignments(school_id,teacher_id,class_id,valid_from) VALUES ($1,$2,$3,now()-interval '1 day')", [schoolId, teacher.user.id, classId]);
    await client.query("INSERT INTO core.teaching_assignments(school_id,teacher_id,class_id,valid_from) VALUES ($1,$2,$3,now()-interval '1 day')", [schoolId, far.user.id, otherClassId]);
    async function student(classOf) {
      const id = key();
      await client.query('INSERT INTO core.students(school_id,id,class_id,name) VALUES ($1,$2,$3,$4)', [schoolId, id, classOf, secret('学生')]);
      return id;
    }
    async function guardianOf(studentId) {
      const guardian = await actor('guardian');
      await client.query("INSERT INTO core.guardian_links(school_id,id,guardian_id,student_id,verified,valid_from) VALUES ($1,$2,$3,$4,true,now()-interval '1 day')", [schoolId, key(), guardian.user.id, studentId]);
      return guardian;
    }
    const studentId = await student(classId);
    const coGuardianOfSame = await guardianOf(studentId); // second verified guardian of the same child
    const studentB = await student(classId); // same class, another family
    const guardianB = await guardianOf(studentB);
    const outsideStudent = await student(otherClassId);
    const guardian = await guardianOf(studentId);
    return { schoolId, classId, otherClassId, host, colleague, far, studentId, studentB, outsideStudent,
      guardian, coGuardianOfSame, guardianB, actorIds };
  });
}
async function metadata(w, aggregateId) {
  const result = {};
  for (const name of ['audit_events', 'outbox', 'idempotency_keys']) {
    const clause = name === 'idempotency_keys' ? 'actor_id=ANY($1::uuid[])' : 'aggregate_id=$1';
    result[name] = (await database('admin').query(`SELECT to_jsonb(t) AS row FROM core.${quote(name)} t WHERE ${clause} ORDER BY to_jsonb(t)::text`,
      [name === 'idempotency_keys' ? w.actorIds : aggregateId])).rows.map(row => row.row);
  }
  return result;
}
async function visibleIds(session, schoolId, studentId) {
  return scoped(session, schoolId, async client => (await client.query(
    'SELECT id FROM core.health_life_records WHERE school_id=$1 AND ($2::uuid IS NULL OR student_id=$2)', [schoolId, studentId ?? null])).rows.map(row => row.id));
}

describe('D4 FR-09 health and life collaboration', { concurrency: false }, () => {
  after(closeResources);

  test('record lifecycle: create, read by audience, list by student, version starts at one', async () => {
    const w = await world();
    const created = await post(w.host, records(w.schoolId), input(w));
    assert.equal(created.status, 'active');
    assert.equal(created.version, 1);
    assert.equal(created.kind, 'clinic');
    assert.equal(created.ownerId, w.host.user.id);
    assert.equal(created.ownerName, w.host.user.displayName);
    assert.equal(created.studentId, w.studentId);
    assert.equal(created.studentName.length > 0, true);
    assert.equal(created.classId, w.classId);
    assert.equal(created.canEdit, true);
    // Co-guardian of the same child reads it; a same-class teacher does not
    // (clinic detail is owner + guardians only), but reads other kinds.
    assert.equal((await get(w.guardian, records(w.schoolId, created.id))).id, created.id);
    assert.equal((await get(w.coGuardianOfSame, records(w.schoolId, created.id))).id, created.id);
    denied(await http(records(w.schoolId, created.id), { session: w.colleague }), 404, [], 'clinic detail stays out of class scope');
    const other = await post(w.host, records(w.schoolId), input(w, { studentId: w.studentB, kind: 'meal' }));
    assert.equal(other.kind, 'meal');
    const byColleague = await get(w.colleague, records(w.schoolId, other.id));
    assert.equal(byColleague.canEdit, false, 'a class teacher who is not the author cannot edit');
    const filtered = await get(w.host, `${records(w.schoolId)}?studentId=${w.studentId}`);
    assert.deepEqual(filtered.items.map(item => item.id), [created.id], 'studentId filter never mixes another child');
    const all = await get(w.host, records(w.schoolId));
    assert.ok(all.items.some(item => item.id === other.id));
    denied(await http(`${records(w.schoolId)}?studentId=junk`, { session: w.host }), 400);
    denied(await http(`${records(w.schoolId)}?unknown=1`, { session: w.host }), 400);
    denied(await http(records(w.schoolId)), 401);
  });

  test('create is teacher + own-class gated; school/role scope precedes payload validation', async () => {
    const w = await world(), b = await world(ids.schoolB);
    for (const [session, body] of [[b.host, { studentId: 'junk' }], [w.guardian, { studentId: 'junk' }]]) {
      denied(await request(session, records(w.schoolId), body), 404, [], 'callers without teacher scope stay invisible for any payload');
    }
    denied(await request(w.host, records(w.schoolId), { studentId: 'junk' }), 400);
    denied(await request(w.host, records(w.schoolId), input(w, { extraField: 'x' })), 400);
    denied(await request(w.host, records(w.schoolId), input(w, { summary: '' })), 400);
    denied(await request(w.host, records(w.schoolId), input(w, { summary: '长'.repeat(501) })), 400);
    denied(await request(w.host, records(w.schoolId), input(w, { detail: '长'.repeat(1001) })), 400);
    denied(await request(w.host, records(w.schoolId), input(w, { kind: 'unknown' })), 400);
    denied(await request(w.guardian, records(w.schoolId), input(w)), 404, [], 'guardians never author records');
    denied(await request(w.host, records(w.schoolId), input(w, { studentId: w.outsideStudent })), 404, [], 'student must be in a class the caller teaches');
    denied(await request(w.host, records(ids.schoolB), input(w)), 404);
    const body = input(w);
    for (const idempotencyKey of [null, '', 'bad key!']) {
      denied(await http(records(w.schoolId), { session: w.host, method: 'POST', body, idempotencyKey }), 400);
    }
    const writeKey = key();
    const created = await post(w.host, records(w.schoolId), body, writeKey);
    const effects = await metadata(w, created.id);
    assert.deepEqual(await post(w.host, records(w.schoolId), body, writeKey), created, 'same key replays identically');
    assert.deepEqual(await metadata(w, created.id), effects, 'replay writes nothing');
    denied(await request(w.host, records(w.schoolId), { ...body, summary: secret('不同说明') }, { idempotencyKey: writeKey }), 409);
  });

  test('strict visibility: other same-school teachers and other guardians get 404 and empty lists', async () => {
    const w = await world(), b = await world(ids.schoolB);
    const created = await post(w.host, records(w.schoolId), input(w));
    const listed = await get(w.far, records(w.schoolId));
    assert.ok(!listed.items.some(item => item.id === created.id), 'the whole-school list never contains the record');
    denied(await http(records(w.schoolId, created.id), { session: w.far }), 404, [], 'a same-school teacher of another class is invisible');
    const farFiltered = await get(w.far, `${records(w.schoolId)}?studentId=${w.studentId}`);
    assert.deepEqual(farFiltered.items, [], 'the student filter never widens the audience');
    denied(await http(`${records(w.schoolId)}?studentId=junk`, { session: w.far }), 400);
    denied(await http(records(w.schoolId, created.id), { session: w.guardianB }), 404, [], 'a guardian of another child is invisible');
    denied(await http(records(w.schoolId, created.id), { session: b.host }), 404, [], 'cross-school teacher is invisible');
    denied(await http(records(b.schoolId, created.id), { session: b.host }), 404);
    denied(await http(records(w.schoolId, 'not-a-uuid'), { session: w.host }), 400);
    // SQL RLS shows the row to the audience only; a hidden row reads as empty,
    // never as an error, so the API assertion above is the real gate.
    const farRows = await scoped(w.far, w.schoolId, async client => client.query('SELECT id FROM core.health_life_records WHERE id=$1', [created.id]));
    assert.equal(farRows.rowCount, 0);
    assert.ok(!(await visibleIds(w.colleague, w.schoolId, w.studentId)).includes(created.id), 'clinic rows leave the class-teacher policy');
    assert.ok(!(await visibleIds(w.far, w.schoolId, w.studentId)).includes(created.id));
    assert.ok(!(await visibleIds(w.guardianB, w.schoolId, w.studentId)).includes(created.id));
    assert.ok((await visibleIds(w.guardian, w.schoolId, w.studentId)).includes(created.id));
    assert.ok(!(await visibleIds(b.host, b.schoolId, null)).includes(created.id), 'cross-school rows never appear');
  });

  test('a guardian sees exactly their own child, even inside one class', async () => {
    const w = await world();
    const forA = await post(w.host, records(w.schoolId), input(w));
    const forB = await post(w.host, records(w.schoolId), input(w, { studentId: w.studentB }));
    const listA = await get(w.guardian, records(w.schoolId));
    assert.deepEqual(listA.items.map(item => item.id), [forA.id], 'the guardian list is the own-child scope');
    denied(await http(records(w.schoolId, forB.id), { session: w.guardian }), 404, [], 'another family in the same class is invisible');
    assert.deepEqual(await visibleIds(w.guardian, w.schoolId, null), [forA.id]);
    assert.deepEqual(await visibleIds(w.guardianB, w.schoolId, null), [forB.id]);
    const teacherView = await get(w.colleague, records(w.schoolId));
    assert.ok([forA.id, forB.id].every(id => !teacherView.items.some(item => item.id === id)), 'clinic records stay outside the class-teacher list');
  });

  test('update is owner-only with optimistic versioning and replay-safe idempotency', async () => {
    const w = await world(), b = await world(ids.schoolB);
    const created = await post(w.host, records(w.schoolId), input(w));
    const summary = secret('更新后的最小必要说明'), detail = secret('更新后的交接细节');
    const body = { expectedVersion: created.version, kind: 'accommodation', summary, detail };
    const path = `${records(w.schoolId, created.id)}/update`;
    for (const session of [w.colleague, w.guardian, w.far, b.host]) denied(await request(session, path, body), 404, [], 'only the author writes');
    denied(await request(w.host, path, { ...body, expectedVersion: created.version + 1 }), 409);
    denied(await request(w.host, path, { ...body, expectedVersion: 0 }), 400);
    denied(await request(w.host, path, { ...body, summary: '' }), 400);
    const writeKey = key();
    const updated = await post(w.host, path, body, writeKey);
    assert.equal(updated.version, created.version + 1);
    assert.equal(updated.kind, 'accommodation');
    assert.equal(updated.summary, summary);
    assert.equal(updated.detail, detail);
    const effects = await metadata(w, created.id);
    assert.deepEqual(await post(w.host, path, body, writeKey), updated, 'same key and body replays');
    assert.deepEqual(await metadata(w, created.id), effects, 'replay writes nothing');
    denied(await request(w.host, path, { ...body, summary: secret('冲突说明') }, { idempotencyKey: writeKey }), 409);
    denied(await request(w.host, path, body), 409, [], 'the stale version conflicts instead of overwriting');
    assert.equal((await get(w.colleague, records(w.schoolId, created.id))).summary, summary, 'audience reads the new text');
  });

  test('close is owner-only, terminal, idempotent, and events carry metadata only', async () => {
    const w = await world();
    const detail = secret('交接细节不得进入事件');
    const created = await post(w.host, records(w.schoolId), input(w, { detail }));
    const updated = await post(w.host, `${records(w.schoolId, created.id)}/update`,
      { expectedVersion: created.version, kind: 'transport', summary: created.summary, detail });
    assert.equal(updated.version, 2);
    const closePath = `${records(w.schoolId, created.id)}/close`;
    denied(await request(w.colleague, closePath, { expectedVersion: updated.version }), 404);
    denied(await request(w.guardian, closePath, { expectedVersion: updated.version }), 404);
    denied(await request(w.host, closePath, { expectedVersion: updated.version + 1 }), 409);
    const closeKey = key();
    const closed = await post(w.host, closePath, { expectedVersion: updated.version }, closeKey);
    assert.equal(closed.status, 'closed');
    assert.equal(closed.version, 3);
    assert.equal(closed.canEdit, false);
    assert.deepEqual(await post(w.host, closePath, { expectedVersion: updated.version }, closeKey), closed, 'same key replays the closed view');
    denied(await request(w.host, closePath, { expectedVersion: closed.version }), 409, [], 'a closed record cannot close again');
    denied(await request(w.host, `${records(w.schoolId, created.id)}/update`,
      { expectedVersion: closed.version, kind: 'meal', summary: closed.summary }), 409, [], 'a closed record rejects updates');
    const guardianView = await get(w.guardian, records(w.schoolId, created.id));
    assert.equal(guardianView.status, 'closed');
    const effects = await metadata(w, created.id);
    assert.deepEqual(effects.outbox.map(event => event.event_type).sort(),
      ['health.record_closed', 'health.record_created', 'health.record_updated'].sort());
    assert.deepEqual(effects.audit_events.map(event => event.action).sort(),
      ['health.record_closed', 'health.record_created', 'health.record_updated'].sort());
    for (const row of [...effects.outbox, ...effects.audit_events]) {
      assert.ok(!JSON.stringify(row).includes(detail), 'summary/detail never travel through events');
      assert.ok(!JSON.stringify(row).includes(created.summary), 'summary never travels through events');
    }
    for (const event of effects.outbox) {
      assert.equal(event.aggregate_id, created.id);
      assert.deepEqual(Object.keys(event.payload).sort(), ['kind', 'recordId', 'status', 'version'], 'payload is identifiers, type and version only');
    }
    for (const row of effects.idempotency_keys) assert.deepEqual(Object.keys(row.result), ['id'], 'idempotency stores the id only');
    await drain();
    const queued = (await database('admin').query('SELECT id,status FROM core.outbox WHERE aggregate_id=$1', [created.id])).rows;
    assert.equal(queued.length, 3);
    assert.ok(queued.every(event => event.status === 'completed'), 'worker acknowledges every declared health event');
    assert.equal((await database('admin').query('SELECT count(*)::int AS n FROM core.inbox WHERE event_id=ANY($1::uuid[])', [queued.map(event => event.id)])).rows[0].n, 3);
  });

  test('RLS catalog: FORCE RLS, minimal app grants, no worker access, single definer write path', async () => {
    const w = await world();
    const created = await post(w.host, records(w.schoolId), input(w));
    const catalog = (await database('admin').query(`SELECT c.relname,c.relrowsecurity,c.relforcerowsecurity,
      has_table_privilege('stsf_worker',c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE') AS worker_any,
      has_table_privilege('stsf_app',c.oid,'SELECT') AS app_select,
      has_table_privilege('stsf_app',c.oid,'INSERT,UPDATE,DELETE,TRUNCATE') AS app_mutate
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='core' AND c.relname=$1`, [table])).rows;
    assert.equal(catalog.length, 1);
    const entry = catalog[0];
    assert.equal(entry.relrowsecurity, true);
    assert.equal(entry.relforcerowsecurity, true);
    assert.equal(entry.worker_any, false, 'the worker has no privilege on health records');
    assert.equal(entry.app_mutate, false, 'the command is the single write path');
    assert.equal(entry.app_select, true);
    const constraints = (await database('admin').query(`SELECT con.conname,
      ARRAY_TO_STRING(ARRAY(SELECT a.attname FROM unnest(con.conkey) AS k(attnum) JOIN pg_attribute a ON a.attrelid=con.conrelid AND a.attnum=k.attnum ORDER BY k.attnum), ',') AS local_columns,
      ARRAY_TO_STRING(ARRAY(SELECT a.attname FROM unnest(con.confkey) AS k(attnum) JOIN pg_attribute a ON a.attrelid=con.confrelid AND a.attnum=k.attnum ORDER BY k.attnum), ',') AS referenced_columns
      FROM pg_constraint con JOIN pg_class c ON c.oid=con.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='core' AND c.relname=$1 AND con.contype='f'`, [table])).rows;
    assert.equal(constraints.length, 2, 'student and owner tenant FKs');
    for (const fk of constraints) {
      assert.equal(fk.local_columns.split(',')[0], 'school_id', fk.conname);
      assert.equal(fk.referenced_columns.split(',')[0], 'school_id', fk.conname);
    }
    const functions = (await database('admin').query(`SELECT p.proname,p.prosecdef,p.proconfig,
      has_function_privilege('stsf_worker',p.oid,'EXECUTE') AS worker_execute,
      has_function_privilege('stsf_app',p.oid,'EXECUTE') AS app_execute
      FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
      WHERE n.nspname='core' AND p.proname IN ('health_life_command','health_life_context','health_life_emit','visible_health_record')`)).rows;
    assert.equal(functions.length, 4);
    for (const fn of functions) {
      assert.equal(fn.worker_execute, false, `${fn.proname} is never executable by the worker`);
      assert.ok(fn.proconfig.some(value => /^search_path=pg_catalog,\s*core$/.test(value)));
      if (['health_life_emit', 'visible_health_record'].includes(fn.proname)) assert.equal(fn.app_execute, false, `${fn.proname} stays private`);
      else { assert.equal(fn.app_execute, true); assert.equal(fn.prosecdef, true); }
    }
    await assert.rejects(scoped(w.host, w.schoolId, client => client.query('SELECT * FROM core.health_life_records'), 'worker'),
      error => error.code === '42501', 'the worker cannot read health records');
    await assert.rejects(scoped(w.host, w.schoolId, client => client.query(
      'SELECT core.health_life_command($1,$2,$3,$4,$5::jsonb,$6,$7)',
      [w.schoolId, 'close', created.id, 1, '{}', key(), 'health.record_closed']), 'worker'), error => error.code === '42501');
    for (const statement of ["UPDATE core.health_life_records SET summary='x' WHERE school_id=$1 AND id=$2",
      'DELETE FROM core.health_life_records WHERE school_id=$1 AND id=$2',
      `INSERT INTO core.health_life_records(school_id,id,student_id,kind,summary,owner_id) VALUES ($1,$2,$3,'meal','x',$4)`]) {
      await assert.rejects(scoped(w.host, w.schoolId, client => client.query(statement,
        statement.startsWith('INSERT') ? [w.schoolId, key(), w.studentId, w.host.user.id] : [w.schoolId, created.id])),
      error => error.code === '42501', 'no direct table write bypass exists');
    }
    // A row hidden by RLS reads as zero rows without an error; the command path
    // never relies on that, it locks and compares the version inside the definer.
    const hidden = await scoped(w.far, w.schoolId, client => client.query(
      'SELECT id FROM core.health_life_records WHERE school_id=$1 AND id=$2', [w.schoolId, created.id]));
    assert.equal(hidden.rowCount, 0);
  });

  test('audit failure rolls back business, outbox and idempotency atomically', async () => {
    const w = await world();
    const body = input(w);
    const created = await post(w.host, records(w.schoolId), body);
    const before = await metadata(w, created.id);
    const updateBody = { expectedVersion: created.version, kind: 'meal', summary: secret('回滚说明') };
    await auditFailure(w.schoolId, created.id, async () => {
      denied(await request(w.host, `${records(w.schoolId, created.id)}/update`, updateBody), 500, [updateBody.summary]);
      const after = await get(w.host, records(w.schoolId, created.id));
      assert.equal(after.version, created.version);
      assert.equal(after.kind, 'clinic');
    });
    assert.deepEqual(await metadata(w, created.id), before);
    const written = await post(w.host, `${records(w.schoolId, created.id)}/update`, updateBody);
    assert.equal(written.version, created.version + 1);
    assert.equal(written.kind, 'meal');
  });
});