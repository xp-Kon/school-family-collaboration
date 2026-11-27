import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { after, describe, test } from 'node:test';
import {
  ids, key, school, http, denied, get, post, database, scoped, quote,
  drain, closeResources,
} from './d3-helpers.mjs';

// Independent acceptance for FR-10 growth records. All actors, classes,
// students and links below are NEW, in the runner's temporary cluster. Entries
// are append-only facts; no composite personality score, rank or label exists.
const entries = (s, id) => `${school(s)}/growth-entries${id ? `/${id}` : ''}`;
const table = 'growth_entries';
const kinds = ['work', 'participation', 'student_voice', 'teacher_feedback', 'stage_review'];
const secret = label => `合成成长-${label}-${key()}`;
const at = '2027-03-01T10:00:00+08:00';
const request = (session, path, body, extra = {}) => http(path, { session, method: 'POST', body, ...extra });
const input = (w, overrides = {}) => ({ studentId: w.studentId, kind: 'work',
  title: secret('作品标题'), text: secret('作品说明'), occurredAt: at, ...overrides });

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
      await client.query('INSERT INTO auth.accounts(id,actor_key,display_name) VALUES ($1,$2,$3)', [id, `d4g-${id}`, displayName]);
      await client.query("INSERT INTO core.memberships(school_id,id,user_id,display_name,role,valid_from) VALUES ($1,$2,$2,$3,$4,now()-interval '1 day')", [schoolId, id, displayName, role]);
      await client.query("INSERT INTO auth.sessions(token_hash,account_id,csrf_hash,expires_at) VALUES ($1,$2,$3,now()+interval '2 hours')", [createHash('sha256').update(token).digest('hex'), id, createHash('sha256').update(csrfToken).digest('hex')]);
      actorIds.push(id);
      return { user: { id, displayName }, csrfToken, cookie: `stsf_session=${token}` };
    }
    const host = await actor('teacher'), colleague = await actor('teacher'), far = await actor('teacher');
    for (const teacher of [host, colleague]) {
      await client.query("INSERT INTO core.teaching_assignments(school_id,teacher_id,class_id,valid_from) VALUES ($1,$2,$3,now()-interval '1 day')", [schoolId, teacher.user.id, classId]);
    }
    await client.query("INSERT INTO core.teaching_assignments(school_id,teacher_id,class_id,valid_from) VALUES ($1,$2,$3,now()-interval '1 day')", [schoolId, far.user.id, otherClassId]);
    const studentId = key(), studentOtherId = key(), studentName = secret('学生');
    await client.query('INSERT INTO core.students(school_id,id,class_id,name) VALUES ($1,$2,$3,$4)', [schoolId, studentId, classId, studentName]);
    await client.query('INSERT INTO core.students(school_id,id,class_id,name) VALUES ($1,$2,$3,$4)', [schoolId, studentOtherId, otherClassId, secret('他班学生')]);
    const guardians = [];
    for (let i = 0; i < 2; i++) {
      const guardian = await actor('guardian');
      await client.query("INSERT INTO core.guardian_links(school_id,id,guardian_id,student_id,verified,valid_from) VALUES ($1,$2,$3,$4,true,now()-interval '1 day')", [schoolId, key(), guardian.user.id, studentId]);
      guardians.push(guardian);
    }
    const stranger = await actor('guardian');
    return { schoolId, classId, otherClassId, host, colleague, far, stranger, guardian: guardians[0], guardian2: guardians[1],
      studentId, studentOtherId, studentName, actorIds };
  });
}
async function sqlRows(session, schoolId) {
  return scoped(session, schoolId, async client => (await client.query(`SELECT to_jsonb(t) AS row FROM core.${quote(table)} t`)).rows.map(row => row.row));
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

describe('D4 independent FR-10 growth records', { concurrency: false }, () => {
  after(closeResources);

  test('append-only lifecycle: five kinds are recorded, filtered reads and metadata stay clean', async () => {
    const w = await world();
    const views = [], bodies = [];
    for (const kind of kinds) {
      const body = input(w, { kind, ...(kind === 'student_voice' ? { studentVoiceNote: secret('学生本人适龄表达') } : {}) });
      const view = await post(w.host, entries(w.schoolId), body);
      assert.equal(view.kind, kind);
      assert.equal(view.version, 1);
      assert.equal(view.studentId, w.studentId);
      assert.equal(view.studentName, w.studentName);
      assert.equal(view.recordedBy, w.host.user.id);
      assert.equal(view.recordedByName, w.host.user.displayName);
      assert.equal(view.occurredAt, new Date(at).toISOString());
      bodies.push(body);
      views.push(view);
    }
    const first = await get(w.guardian, entries(w.schoolId, views[0].id));
    assert.deepEqual(first, views[0]);
    assert.equal(first.studentVoiceNote, null, 'non student_voice entries carry no student wording');
    const guardianView = await get(w.guardian, entries(w.schoolId, views[2].id));
    assert.ok(guardianView.studentVoiceNote, 'the student voice entry keeps its age-appropriate wording');

    const byStudent = await get(w.guardian, `${entries(w.schoolId)}?studentId=${w.studentId}`);
    assert.deepEqual(byStudent.items.map(item => item.id).sort(), views.map(item => item.id).sort());
    assert.equal(byStudent.nextCursor, null);
    const byClass = await get(w.colleague, `${entries(w.schoolId)}?classId=${w.classId}`);
    assert.deepEqual(byClass.items.map(item => item.id).sort(), views.map(item => item.id).sort());

    const seen = [];
    let cursor = null;
    for (let page = 0; page < 4; page++) {
      const query = `${entries(w.schoolId)}?studentId=${w.studentId}&limit=2${cursor ? `&cursor=${cursor}` : ''}`;
      const result = await get(w.guardian, query);
      assert.ok(result.items.length <= 2, 'page size is bounded');
      seen.push(...result.items.map(item => item.id));
      cursor = result.nextCursor;
      if (!cursor) break;
    }
    assert.deepEqual(seen.sort(), views.map(item => item.id).sort(), 'cursor pagination visits every entry exactly once');

    const effects = await metadata(w, views[0].id);
    assert.equal(effects.audit_events.length, 1, 'one append writes one audit event');
    assert.equal(effects.audit_events[0].action, 'growth.entry_recorded');
    assert.ok(effects.audit_events[0].request_id, 'audit metadata carries the request id');
    assert.deepEqual(effects.outbox.map(event => event.event_type), ['growth.entry_recorded']);
    assert.deepEqual(effects.outbox[0].payload, {}, 'outbox payload stays empty metadata');
    for (const value of Object.values(effects).flat()) {
      const serialized = JSON.stringify(value);
      for (const body of bodies) {
        assert.ok(!serialized.includes(body.title), 'entry title never travels through audit/outbox/idempotency');
        assert.ok(!serialized.includes(body.text), 'entry text never travels through audit/outbox/idempotency');
      }
    }
    await drain();
    const queued = (await database('admin').query('SELECT status FROM core.outbox WHERE aggregate_id=$1', [views[0].id])).rows;
    assert.deepEqual(queued.map(event => event.status), ['completed'], 'worker acknowledges the declared growth event');
  });

  test('guardian records only the linked child’s own voice, with the required student wording', async () => {
    const w = await world();
    const note = secret('学生本人适龄表达');
    const own = await post(w.guardian, entries(w.schoolId), input(w, { kind: 'student_voice', studentVoiceNote: note }));
    assert.equal(own.kind, 'student_voice');
    assert.equal(own.studentVoiceNote, note);
    assert.equal(own.recordedBy, w.guardian.user.id);
    const coGuardian = await get(w.guardian2, entries(w.schoolId, own.id));
    assert.equal(coGuardian.id, own.id, 'the co-guardian of the same child may read the entry');
    for (const kind of ['work', 'participation', 'teacher_feedback', 'stage_review']) {
      const title = secret('监护人越权标题');
      denied(await request(w.guardian, entries(w.schoolId), input(w, { kind, title })), 404, [title],
        'a guardian may not record anything but the student voice');
    }
    denied(await request(w.guardian, entries(w.schoolId), input(w, { kind: 'student_voice' })), 404, [],
      'the student voice entry requires the age-appropriate student wording');
    denied(await request(w.guardian, entries(w.schoolId), input(w, { studentId: w.studentOtherId, kind: 'student_voice', studentVoiceNote: note })), 404, [note],
      'an unlinked child is invisible');
    denied(await request(w.guardian, entries(w.schoolId), input(w, { studentVoiceNote: note })), 400, [],
      'wording is rejected on kinds other than student_voice');
    await assert.rejects(scoped(w.guardian, w.schoolId, client => client.query(`INSERT INTO core.growth_entries
      (school_id,id,student_id,class_id,kind,title,text,occurred_at,recorded_by)
      VALUES ($1,gen_random_uuid(),$2,$3,'work','x','y',now(),$4)`, [w.schoolId, w.studentId, w.classId, w.guardian.user.id])),
      error => error.code === '42501', 'the insert policy also blocks a guardian writing another kind in SQL');
    const rows = await sqlRows(w.guardian, w.schoolId);
    assert.ok(rows.length >= 1 && rows.every(row => row.student_id === w.studentId), 'SQL RLS shows only the linked child');
  });

  test('same-school teachers outside the class get the uniform invisible result', async () => {
    const w = await world();
    const view = await post(w.host, entries(w.schoolId), input(w));
    denied(await http(entries(w.schoolId, view.id), { session: w.far }), 404, [view.title], 'a teacher of another class cannot read the entry');
    denied(await request(w.far, entries(w.schoolId), input(w)), 404, [w.studentName], 'a teacher of another class cannot record for the student');
    const farList = await get(w.far, `${entries(w.schoolId)}?studentId=${w.studentId}`);
    assert.deepEqual(farList.items, [], 'the class scope filters the list before pagination');
    assert.deepEqual(await sqlRows(w.far, w.schoolId), [], 'SQL RLS shows no rows outside the taught classes');
    assert.equal((await sqlRows(w.colleague, w.schoolId)).length, 1, 'a colleague teaching the class sees the entry');
    const colleagueView = await post(w.colleague, entries(w.schoolId), input(w));
    assert.equal(colleagueView.recordedBy, w.colleague.user.id);
    denied(await request(w.stranger, entries(w.schoolId), input(w, { kind: 'student_voice', studentVoiceNote: secret('无关表达') })), 404);
  });

  test('cross-school ids and callers never disclose entries', async () => {
    const w = await world(), other = await world(ids.schoolB);
    const view = await post(w.host, entries(w.schoolId), input(w));
    const otherView = await post(other.host, entries(other.schoolId), input(other, { studentId: other.studentId }));
    denied(await http(entries(other.schoolId, view.id), { session: other.host }), 404, [view.title], 'a foreign entry id is invisible');
    denied(await http(entries(w.schoolId, otherView.id), { session: w.host }), 404, [otherView.title], 'the other school id is invisible');
    denied(await http(entries(w.schoolId), { session: other.host }), 404, [], 'a foreign teacher cannot list this school');
    denied(await request(other.host, entries(w.schoolId), input(w)), 404, [w.studentName], 'a foreign teacher cannot append here');
    denied(await request(w.host, entries(w.schoolId), input(w, { studentId: other.studentId })), 404, [other.studentName], 'a foreign student is invisible');
    assert.deepEqual((await get(w.host, `${entries(w.schoolId)}?studentId=${other.studentId}`)).items, []);
    assert.deepEqual(await sqlRows(other.host, w.schoolId), [], 'cross-school RLS keeps the foreign tenant out despite the query');
  });

  test('history has no update or delete surface: routes and SQL privileges both reject', async () => {
    const w = await world();
    const view = await post(w.host, entries(w.schoolId), input(w));
    for (const method of ['PATCH', 'PUT', 'DELETE']) {
      denied(await http(entries(w.schoolId, view.id), { session: w.host, method, body: { title: secret('改写') } }), 404, [],
        `${method} has no route at all`);
    }
    denied(await request(w.host, entries(w.schoolId, view.id), { title: secret('改写') }), 404, [], 'no append-only child route exists');
    await assert.rejects(scoped(w.host, w.schoolId, client => client.query(
      "UPDATE core.growth_entries SET title='x' WHERE school_id=$1 AND id=$2", [w.schoolId, view.id])),
      error => error.code === '42501', 'the app role has no UPDATE grant');
    await assert.rejects(scoped(w.host, w.schoolId, client => client.query(
      'DELETE FROM core.growth_entries WHERE school_id=$1 AND id=$2', [w.schoolId, view.id])),
      error => error.code === '42501', 'the app role has no DELETE grant');
    const current = await get(w.host, entries(w.schoolId, view.id));
    assert.deepEqual(current, view, 'the original entry is unchanged');
  });

  test('schema and payload expose no numeric score, rank or label field', async () => {
    const w = await world();
    const view = await post(w.host, entries(w.schoolId), input(w));
    const catalog = (await database('admin').query(`SELECT a.attname AS name, format_type(a.atttypid,a.atttypmod) AS type
      FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='core' AND c.relname=$1 AND a.attnum>0 AND NOT a.attisdropped ORDER BY a.attnum`, [table])).rows;
    assert.deepEqual(catalog.map(column => column.name).sort(),
      ['class_id', 'created_at', 'id', 'kind', 'occurred_at', 'recorded_by', 'school_id', 'student_id',
        'student_voice_note', 'text', 'title', 'version'].sort());
    for (const column of catalog) {
      assert.ok(!/score|rating|rank|level|label|grade|point|personality|tag/i.test(column.name), `${column.name} is not a scoring field`);
    }
    assert.deepEqual(catalog.filter(column => /int|numeric|real|double/.test(column.type)).map(column => column.name), ['version'],
      'the only numeric column is the fixed append version');
    const numeric = Object.entries(view).filter(([, value]) => typeof value === 'number');
    assert.deepEqual(numeric.map(([name]) => name), ['version']);
    for (const name of Object.keys(view)) assert.ok(!/score|rating|rank|level|label|grade|point/i.test(name), name);
    assert.equal(view.version, 1);
  });

  test('idempotency replays identically and rejects a changed body or malformed key', async () => {
    const w = await world();
    const body = input(w), idempotencyKey = key();
    const first = await post(w.host, entries(w.schoolId), body, idempotencyKey);
    const effects = await metadata(w, first.id);
    assert.deepEqual(await post(w.host, entries(w.schoolId), body, idempotencyKey), first, 'same key replays the same view');
    assert.deepEqual(await metadata(w, first.id), effects, 'replay writes nothing');
    denied(await request(w.host, entries(w.schoolId), { ...body, title: secret('不同标题') }, { idempotencyKey }), 409, [],
      'the same key with a different body conflicts');
    for (const bad of [null, '', 'x'.repeat(129)]) {
      denied(await request(w.host, entries(w.schoolId), input(w), { idempotencyKey: bad }), 400, [], 'malformed keys fail closed');
    }
    assert.deepEqual(await metadata(w, first.id), effects, 'denials have zero side effects');
  });

  test('catalog: FORCE RLS, minimal grants, private context, composite tenant FKs', async () => {
    const w = await world();
    const view = await post(w.host, entries(w.schoolId), input(w));
    const catalog = (await database('admin').query(`SELECT c.relrowsecurity,c.relforcerowsecurity,
      has_table_privilege('stsf_worker',c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE') AS worker_any,
      has_table_privilege('stsf_app',c.oid,'SELECT') AS app_select,
      has_table_privilege('stsf_app',c.oid,'INSERT') AS app_insert,
      has_table_privilege('stsf_app',c.oid,'UPDATE,DELETE,TRUNCATE') AS app_mutate
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='core' AND c.relname=$1`, [table])).rows[0];
    assert.equal(catalog.relrowsecurity, true);
    assert.equal(catalog.relforcerowsecurity, true);
    assert.equal(catalog.worker_any, false, 'the worker cannot even select growth entries');
    assert.equal(catalog.app_select, true);
    assert.equal(catalog.app_insert, true);
    assert.equal(catalog.app_mutate, false, 'append-only is enforced by the grant catalog');

    const policies = (await database('admin').query(`SELECT polname,polcmd,polroles::regrole[]::text[] AS roles,
      pg_get_expr(polqual,polrelid) AS using_expr, pg_get_expr(polwithcheck,polrelid) AS check_expr
      FROM pg_policy WHERE polrelid='core.growth_entries'::regclass ORDER BY polname`)).rows;
    assert.deepEqual(policies.map(policy => [policy.polname, policy.polcmd]), [['growth_entries_append', 'a'], ['growth_entries_read', 'r']]);
    assert.ok(policies.every(policy => policy.roles.includes('stsf_app')));
    assert.ok(policies.find(policy => policy.polcmd === 'r').using_expr.includes('teaches'), 'reads inline the teaching predicate');
    assert.ok(policies.find(policy => policy.polcmd === 'r').using_expr.includes('linked'), 'reads inline the guardianship predicate');
    assert.ok(policies.find(policy => policy.polcmd === 'a').check_expr.includes("'student_voice'"), 'guardian appends are limited to student voice');

    const constraints = (await database('admin').query(`SELECT con.conname,
      ARRAY_TO_STRING(ARRAY(SELECT a.attname FROM unnest(con.conkey) AS k(attnum) JOIN pg_attribute a ON a.attrelid=con.conrelid AND a.attnum=k.attnum ORDER BY k.attnum), ',') AS local_columns
      FROM pg_constraint con JOIN pg_class c ON c.oid=con.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='core' AND c.relname=$1 AND con.contype='f'`, [table])).rows;
    assert.equal(constraints.length, 3);
    for (const fk of constraints) assert.equal(fk.local_columns.split(',')[0], 'school_id', fk.conname);

    const fn = (await database('admin').query(`SELECT p.prosecdef,p.proconfig,
      has_function_privilege('stsf_worker',p.oid,'EXECUTE') AS worker_execute,
      has_function_privilege('stsf_app',p.oid,'EXECUTE') AS app_execute
      FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='core' AND p.proname='growth_entry_context'`)).rows[0];
    assert.equal(fn.prosecdef, true);
    assert.equal(fn.app_execute, true);
    assert.equal(fn.worker_execute, false);
    assert.ok(fn.proconfig.some(value => /^search_path=pg_catalog,\s*core$/.test(value)));

    await assert.rejects(scoped(w.host, w.schoolId, client => client.query('SELECT * FROM core.growth_entries'), 'worker'),
      error => error.code === '42501', 'the worker has no growth access');
    await assert.rejects(scoped(w.guardian, w.schoolId, client => client.query(`INSERT INTO core.growth_entries
      (school_id,id,student_id,class_id,kind,title,text,occurred_at,recorded_by)
      VALUES ($1,gen_random_uuid(),$2,$3,'work','x','y',now(),$4)`, [w.schoolId, w.studentId, w.classId, w.guardian.user.id])),
      error => error.code === '42501', 'no direct bypass exists for a guardian');

    denied(await request(w.host, entries(w.schoolId), input(w, { title: 'x'.repeat(201) })), 400, [], 'bounds are rejected before any effect');
    const rows = await sqlRows(w.host, w.schoolId);
    assert.deepEqual(rows.map(row => row.id), [view.id], 'rejected appends leave nothing behind');
  });
});