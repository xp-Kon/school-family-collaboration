import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { after, describe, test } from 'node:test';
import { homeworkEvents, homeworkPolicy } from '../../dist/packages/contracts/src/index.js';
import { ids, key, school, http, denied, get, post, database, scoped, quote, drain, closeResources } from './d3-helpers.mjs';

// Independent acceptance for FR-07 homework calendar, private feedback and the
// first IN-04 burden-conflict slice. Every actor, class and student below is
// created in the runner's temporary cluster; seeded D1-D3 relationships are
// never repaired or reused.
const assignments = (s, id) => `${school(s)}/homework-assignments${id ? `/${id}` : ''}`;
const feedback = (s, id, studentId) => `${assignments(s, id)}/feedback${studentId ? `?studentId=${studentId}` : ''}`;
const burden = (s, classId, from, to) => `${school(s)}/homework-burden?classId=${classId}&dateFrom=${from}&dateTo=${to}`;
const newTables = ['homework_assignments', 'homework_feedback'];
const secret = label => `合成FR07-${label}-${key()}`;
const sha = value => createHash('sha256').update(value).digest('hex');
const request = (session, path, body, extra = {}) => http(path, { session, method: 'POST', body, ...extra });

async function adminWork(schoolId, run) {
  const client = await database('admin').connect(); // d3 helper validates the temporary cluster + API ports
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
    await client.query('INSERT INTO core.classes(school_id,id,name) VALUES ($1,$2,$3),($1,$4,$5)',
      [schoolId, classId, secret('示例班级'), otherClassId, secret('另一班级')]);
    const actors = [];
    async function actor(role) {
      const id = key(), displayName = secret(role), token = randomBytes(32).toString('hex');
      const csrfToken = createHmac('sha256', token).update('stsf:csrf:v1').digest('hex');
      await client.query('INSERT INTO auth.accounts(id,actor_key,display_name) VALUES ($1,$2,$3)', [id, `fr07-${id}`, displayName]);
      await client.query("INSERT INTO core.memberships(school_id,id,user_id,display_name,role,valid_from) VALUES ($1,$2,$2,$3,$4,now()-interval '1 day')", [schoolId, id, displayName, role]);
      await client.query("INSERT INTO auth.sessions(token_hash,account_id,csrf_hash,expires_at) VALUES ($1,$2,$3,now()+interval '2 hours')", [sha(token), id, sha(csrfToken)]);
      const session = { user: { id, displayName }, csrfToken, cookie: `stsf_session=${token}`, tokenHash: sha(token) };
      actors.push(id);
      return session;
    }
    const teacher = await actor('teacher'), teacher2 = await actor('teacher'), teacherOther = await actor('teacher');
    const guardian1 = await actor('guardian'), guardian2 = await actor('guardian'), guardianOther = await actor('guardian');
    for (const [t, c] of [[teacher, classId], [teacher2, classId], [teacherOther, otherClassId]]) {
      await client.query("INSERT INTO core.teaching_assignments(school_id,teacher_id,class_id,valid_from) VALUES ($1,$2,$3,now()-interval '1 day')", [schoolId, t.user.id, c]);
    }
    const student1 = key(), student2 = key(), studentOther = key();
    await client.query('INSERT INTO core.students(school_id,id,class_id,name) VALUES ($1,$2,$3,$4),($1,$5,$3,$6),($1,$7,$8,$9)',
      [schoolId, student1, classId, secret('学生一'), student2, secret('学生二'), studentOther, otherClassId, secret('别班学生')]);
    for (const [g, s] of [[guardian1, student1], [guardian2, student2], [guardianOther, studentOther]]) {
      await client.query("INSERT INTO core.guardian_links(school_id,id,guardian_id,student_id,verified,valid_from) VALUES ($1,$2,$3,$4,true,now()-interval '1 day')",
        [schoolId, key(), g.user.id, s]);
    }
    return { schoolId, classId, otherClassId, teacher, teacher2, teacherOther, guardian1, guardian2, guardianOther,
      student1, student2, studentOther, actorIds: actors };
  });
}
const assignmentInput = (w, overrides = {}) => ({ classId: w.classId, subject: secret('数学'),
  title: secret('练习册第 3 页'), dueFrom: '2026-11-10', dueTo: '2026-11-11', minutesMin: 30, minutesMax: 45, ...overrides });
const create = (w, body, actor = w.teacher, idempotencyKey = key()) => post(actor, assignments(w.schoolId), body, idempotencyKey);
const record = (w, id, body, actor = w.teacher, idempotencyKey = key()) => post(actor, feedback(w.schoolId, id), body, idempotencyKey);
async function metadata(w, aggregateId) {
  const result = {};
  for (const table of ['audit_events', 'outbox', 'idempotency_keys']) {
    const clause = table === 'idempotency_keys' ? 'actor_id=ANY($1::uuid[])' : 'aggregate_id=$1';
    result[table] = (await database('admin').query(`SELECT to_jsonb(t) AS row FROM core.${quote(table)} t WHERE ${clause} ORDER BY to_jsonb(t)::text`,
      [table === 'idempotency_keys' ? w.actorIds : aggregateId])).rows.map(row => row.row);
  }
  return result;
}

describe('D4 independent FR-07 homework and burden', { concurrency: false }, () => {
  after(closeResources);

  test('calendar lifecycle: create, list by class and window, withdraw by the owner only', async () => {
    const w = await world();
    const input = assignmentInput(w);
    const view = await create(w, input);
    assert.equal(view.status, 'published');
    assert.equal(view.version, 1);
    assert.equal(view.className.length > 0, true);
    assert.equal(view.ownerId, w.teacher.user.id);
    assert.equal(view.canWithdraw, true);
    assert.ok(view.createdAt);
    const listed = await get(w.teacher2, `${assignments(w.schoolId)}?classId=${w.classId}&from=2026-11-01&to=2026-11-30`);
    const mine = listed.items.find(item => item.id === view.id);
    assert.equal(mine.subject, input.subject, 'a teacher of the same class sees the calendar row');
    assert.equal(mine.canWithdraw, false, 'a co-teacher may read but not withdraw another teacher work');
    const other = await get(w.teacherOther, `${assignments(w.schoolId)}?classId=${w.otherClassId}`);
    assert.ok(!other.items.some(item => item.id === view.id), 'another class calendar stays separate');
    const windowMiss = await get(w.teacher, `${assignments(w.schoolId)}?classId=${w.classId}&from=2026-12-01&to=2026-12-31`);
    assert.deepEqual(windowMiss.items, [], 'the suggested completion window filters the calendar');
    const guardianView = await get(w.guardian1, `${assignments(w.schoolId)}?classId=${w.classId}`);
    assert.ok(guardianView.items.some(item => item.id === view.id), 'a guardian sees the own child class calendar');
    denied(await http(`${assignments(w.schoolId)}?classId=${w.otherClassId}`, { session: w.guardian1 }), 404, [],
      'a guardian cannot read another class calendar');
    denied(await request(w.teacher2, `${assignments(w.schoolId, view.id)}/withdraw`, { expectedVersion: view.version }), 404, [],
      'only the creator teacher may withdraw the assignment');
    const withdrawn = await post(w.teacher, `${assignments(w.schoolId, view.id)}/withdraw`, { expectedVersion: view.version });
    assert.equal(withdrawn.status, 'withdrawn');
    assert.equal(withdrawn.version, view.version + 1);
    assert.equal(withdrawn.canWithdraw, false);
    denied(await request(w.teacher, `${assignments(w.schoolId, view.id)}/withdraw`, { expectedVersion: view.version }), 409);
    denied(await request(w.teacher, `${assignments(w.schoolId, view.id)}/withdraw`, { expectedVersion: withdrawn.version }), 409,
      [], 'a withdrawn assignment rejects further transitions');
    const after = await get(w.teacher, `${assignments(w.schoolId)}?classId=${w.classId}`);
    assert.equal(after.items.find(item => item.id === view.id).status, 'withdrawn');
    const burdenView = await get(w.teacher, burden(w.schoolId, w.classId, '2026-11-10', '2026-11-11'));
    assert.ok(burdenView.days.every(day => day.sources.length === 0), 'withdrawn work stops contributing burden');
  });

  test('daily burden is deterministic, thresholded by the versioned policy and traceable to assignments', async () => {
    const w = await world();
    const math = await create(w, assignmentInput(w, { subject: '数学', dueFrom: '2026-11-10', dueTo: '2026-11-11', minutesMin: 30, minutesMax: 45 }));
    const chinese = await create(w, assignmentInput(w, { subject: '语文', dueFrom: '2026-11-11', dueTo: '2026-11-12', minutesMin: 50, minutesMax: 70 }));
    await create(w, assignmentInput(w, { subject: '科学', dueFrom: '2026-11-12', dueTo: '2026-11-14', minutesMin: 100, minutesMax: 200 }));
    const heavy = await create(w, assignmentInput(w, { subject: '英语', dueFrom: '2026-11-11', dueTo: '2026-11-12', minutesMin: 200, minutesMax: 300 }));
    const pulled = await create(w, assignmentInput(w, { subject: '美术', dueFrom: '2026-11-11', dueTo: '2026-11-12', minutesMin: 60, minutesMax: 60 }));
    await post(w.teacher, `${assignments(w.schoolId, pulled.id)}/withdraw`, { expectedVersion: pulled.version });
    const first = await get(w.teacher, burden(w.schoolId, w.classId, '2026-11-09', '2026-11-13'));
    const second = await get(w.guardian1, burden(w.schoolId, w.classId, '2026-11-09', '2026-11-13'));
    assert.deepEqual(second, first, 'same class, range and policy version produce the identical burden view');
    assert.equal(first.timezone, 'Asia/Shanghai');
    assert.equal(first.policyVersion, homeworkPolicy.version);
    assert.equal(first.thresholdMinutes, homeworkPolicy.dailyMinutesThreshold);
    assert.deepEqual(first.days.map(day => day.date), ['2026-11-09', '2026-11-10', '2026-11-11', '2026-11-12', '2026-11-13']);
    const byDate = Object.fromEntries(first.days.map(day => [day.date, day]));
    // math 30..45 over two days -> 15/15 and 23/22; chinese 50..70 -> 25/25 and 35/35;
    // science 100..200 over three days -> 34/33/33 and 67/67/66; withdrawn art adds nothing.
    assert.deepEqual([byDate['2026-11-10'].minutesMin, byDate['2026-11-10'].minutesMax], [15, 23]);
    assert.deepEqual([byDate['2026-11-11'].minutesMin, byDate['2026-11-11'].minutesMax], [15 + 25 + 100, 22 + 35 + 150]);
    assert.deepEqual([byDate['2026-11-12'].minutesMin, byDate['2026-11-12'].minutesMax], [25 + 34 + 100, 35 + 67 + 150]);
    assert.deepEqual([byDate['2026-11-13'].minutesMin, byDate['2026-11-13'].minutesMax], [33, 67]);
    assert.equal(byDate['2026-11-10'].overThreshold, false);
    assert.equal(byDate['2026-11-11'].overThreshold, true, 'the aggregated minimum exceeds the synthetic 120-minute daily threshold');
    assert.equal(byDate['2026-11-12'].overThreshold, true);
    assert.equal(byDate['2026-11-13'].overThreshold, false);
    assert.deepEqual(byDate['2026-11-11'].sources.map(source => source.assignmentId).sort(), [math.id, chinese.id, heavy.id].sort(),
      'each conflicting day traces back to its source assignments');
    assert.deepEqual(byDate['2026-11-11'].sources.map(source => source.subject).sort(), ['数学', '语文', '英语'].sort());
    const trimmed = await get(w.teacher, burden(w.schoolId, w.classId, '2026-11-12', '2026-11-12'));
    assert.deepEqual(trimmed.days.map(day => [day.date, day.minutesMin]), [['2026-11-12', byDate['2026-11-12'].minutesMin]],
      'a narrower range keeps the same per-day definition');
    denied(await http(burden(w.schoolId, w.classId, '2026-11-13', '2026-11-12'), { session: w.teacher }), 400);
    denied(await http(burden(w.schoolId, w.classId, '2026-01-01', '2026-12-31'), { session: w.teacher }), 400);
    denied(await http(burden(w.schoolId, w.otherClassId, '2026-11-09', '2026-11-13'), { session: w.guardian1 }), 404);
    denied(await http(burden(w.schoolId, w.classId, '2026-11-09', '2026-11-13'), { session: w.guardianOther }), 404);
  });

  test('private feedback is visible only to its author, the class teacher and the linked guardian of that child', async () => {
    const w = await world();
    const assignment = await create(w, assignmentInput(w));
    const text1 = secret('学生一的口算需要放慢速度');
    const text2 = secret('学生二的阅读表达有进步');
    const first = await record(w, assignment.id, { studentId: w.student1, text: text1 });
    const second = await record(w, assignment.id, { studentId: w.student2, text: text2 }, w.teacher2);
    assert.equal(first.studentName.length > 0, true);
    assert.equal(first.authorId, w.teacher.user.id);
    assert.equal(second.authorId, w.teacher2.user.id);
    const own1 = await get(w.guardian1, feedback(w.schoolId, assignment.id));
    assert.deepEqual(own1.items.map(item => item.id), [first.id], 'a guardian sees only the own child feedback');
    assert.deepEqual(own1.items.map(item => item.text), [text1]);
    const own2 = await get(w.guardian2, feedback(w.schoolId, assignment.id));
    assert.deepEqual(own2.items.map(item => item.text), [text2]);
    denied(await http(feedback(w.schoolId, assignment.id, w.student2), { session: w.guardian1 }), 404, [text2],
      'asking for another child is uniformly invisible and carries no feedback text');
    denied(await http(feedback(w.schoolId, assignment.id, w.student1), { session: w.guardian2 }), 404, [text1]);
    const teacherView = await get(w.teacher2, feedback(w.schoolId, assignment.id));
    assert.deepEqual(teacherView.items.map(item => item.id).sort(), [first.id, second.id].sort(),
      'a teacher of the class sees the private feedback of that class');
    denied(await http(feedback(w.schoolId, assignment.id, w.studentOther), { session: w.teacher }), 404, [],
      'a student outside the assignment class is invisible');
    denied(await request(w.guardian1, feedback(w.schoolId, assignment.id), { studentId: w.student1, text: secret('代写反馈') }), 404, [],
      'guardians can never author feedback');
    denied(await request(w.teacherOther, feedback(w.schoolId, assignment.id), { studentId: w.studentOther, text: secret('别班反馈') }), 404, [],
      'a teacher of another class cannot write feedback for this assignment');
    denied(await http(feedback(w.schoolId, key()), { session: w.teacher }), 404, [], 'unknown assignments stay invisible');
  });

  test('school scope walls the calendar, burden and feedback for every role', async () => {
    const w = await world(), other = await world(ids.schoolB);
    const assignment = await create(w, assignmentInput(w));
    const otherAssignment = await create(other, assignmentInput(other), other.teacher);
    denied(await http(`${assignments(other.schoolId)}?classId=${other.classId}`, { session: w.teacher }), 404, [],
      'a school A teacher cannot list school B homework');
    denied(await request(other.teacher, assignments(w.schoolId), assignmentInput(w)), 404, []);
    denied(await http(feedback(w.schoolId, assignment.id), { session: other.teacher }), 404, []);
    denied(await request(other.teacher, `${assignments(w.schoolId, assignment.id)}/withdraw`, { expectedVersion: 1 }), 404, []);
    denied(await http(burden(w.schoolId, w.classId, '2026-11-10', '2026-11-11'), { session: other.teacher }), 404, []);
    denied(await http(`${assignments(w.schoolId)}?classId=${other.classId}`, { session: w.teacher }), 404, [],
      'a class id from another school is invisible');
    denied(await http(feedback(w.schoolId, otherAssignment.id), { session: w.guardian1 }), 404, []);
    const foreignId = await create(w, assignmentInput(w, { classId: w.classId }));
    denied(await http(`${assignments(other.schoolId, foreignId.id)}/feedback`, { session: other.teacher }), 404, []);
  });

  test('optimistic lock, ownership and request-shape checks guard every write', async () => {
    const w = await world();
    const assignment = await create(w, assignmentInput(w));
    denied(await request(w.teacher, `${assignments(w.schoolId, assignment.id)}/withdraw`, { expectedVersion: assignment.version + 1 }), 409, [],
      'a stale expected version conflicts');
    denied(await request(w.teacher, `${assignments(w.schoolId, assignment.id)}/withdraw`, { expectedVersion: 0 }), 400);
    denied(await request(w.teacher, `${assignments(w.schoolId, assignment.id)}/withdraw`, { expectedVersion: '1' }), 400);
    denied(await request(w.teacher, `${assignments(w.schoolId, key())}/withdraw`, { expectedVersion: 1 }), 404);
    denied(await request(w.teacher, assignments(w.schoolId), assignmentInput(w, { dueFrom: '2026-11-11', dueTo: '2026-11-11' })), 400);
    denied(await request(w.teacher, assignments(w.schoolId), assignmentInput(w, { dueFrom: '2026-11-12', dueTo: '2026-11-11' })), 400);
    denied(await request(w.teacher, assignments(w.schoolId), assignmentInput(w, { minutesMin: 4 })), 400);
    denied(await request(w.teacher, assignments(w.schoolId), assignmentInput(w, { minutesMin: 601 })), 400);
    denied(await request(w.teacher, assignments(w.schoolId), assignmentInput(w, { minutesMin: 60, minutesMax: 30 })), 400);
    denied(await request(w.teacher, assignments(w.schoolId), { ...assignmentInput(w), unexpected: 'x' }), 400);
    denied(await request(w.guardian1, assignments(w.schoolId), assignmentInput(w)), 404, [], 'guardians cannot publish homework');
    denied(await request(w.teacher, assignments(w.schoolId), assignmentInput(w, { classId: w.otherClassId })), 404, [],
      'a teacher cannot publish homework for a class they do not teach');
    const still = await get(w.teacher, `${assignments(w.schoolId)}?classId=${w.classId}`);
    assert.equal(still.items.find(item => item.id === assignment.id).status, 'published', 'denied writes leave the assignment untouched');
    const withdrawn = await post(w.teacher, `${assignments(w.schoolId, assignment.id)}/withdraw`, { expectedVersion: assignment.version });
    denied(await request(w.teacher, feedback(w.schoolId, assignment.id), { studentId: w.student1, text: secret('撤回后补充') }), 404, [],
      'a withdrawn assignment rejects new feedback');
    assert.equal(withdrawn.version, assignment.version + 1);
  });

  test('idempotent replays are identical and conflicting payloads never create a second record', async () => {
    const w = await world();
    const createKey = key();
    const input = assignmentInput(w);
    const assignment = await create(w, input, w.teacher, createKey);
    const before = await metadata(w, assignment.id);
    assert.deepEqual(await create(w, input, w.teacher, createKey), assignment, 'same key and body replay the stored result');
    assert.deepEqual(await metadata(w, assignment.id), before, 'a replay writes nothing');
    denied(await request(w.teacher, assignments(w.schoolId), { ...input, title: secret('不同标题') }, { idempotencyKey: createKey }), 409);
    for (const idempotencyKey of [null, '', 'x'.repeat(129)]) {
      denied(await request(w.teacher, assignments(w.schoolId), input, { idempotencyKey }), 400, [],
        'a missing or malformed key fails closed before effects');
      denied(await request(w.teacher, feedback(w.schoolId, assignment.id), { studentId: w.student1, text: secret('反馈') }, { idempotencyKey }), 400);
    }
    const text = secret('第一次私密反馈');
    const feedbackKey = key();
    const one = await record(w, assignment.id, { studentId: w.student1, text }, w.teacher, feedbackKey);
    const after = await metadata(w, assignment.id);
    assert.deepEqual(await record(w, assignment.id, { studentId: w.student1, text }, w.teacher, feedbackKey), one, 'feedback replay is identical');
    assert.deepEqual(await metadata(w, assignment.id), after, 'feedback replay writes nothing');
    denied(await request(w.teacher, feedback(w.schoolId, assignment.id), { studentId: w.student1, text: secret('改动后的反馈') },
      { idempotencyKey: feedbackKey }), 409);
    denied(await request(w.teacher, feedback(w.schoolId, assignment.id), { studentId: w.student1, text: secret('另一种说法') }), 409, [],
      'a second feedback for the same child conflicts instead of overwriting');
    const sameText = await record(w, assignment.id, { studentId: w.student1, text });
    assert.equal(sameText.id, one.id, 'an identical record resolves to the existing private feedback');
    assert.equal((await database('admin').query('SELECT count(*)::int AS n FROM core.homework_feedback WHERE school_id=$1 AND assignment_id=$2',
      [w.schoolId, assignment.id])).rows[0].n, 1);
    const counts = await metadata(w, assignment.id);
    assert.equal(counts.audit_events.length, 2, 'one creation and one feedback event; replays add nothing');
    assert.deepEqual(counts.outbox.map(event => event.event_type).sort(), ['homework.assignment_created', 'homework.feedback_recorded']);
  });

  test('new tables FORCE RLS with composite tenant FKs; the command is the only teacher write path', async () => {
    const w = await world();
    const assignment = await create(w, assignmentInput(w));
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
      assert.equal(table.worker_any, false, `${table.relname} stays fully invisible to the worker`);
      assert.equal(table.app_mutate, false, `${table.relname} grants no direct mutation`);
      assert.equal(table.app_insert, false, `${table.relname} writes only through the command`);
      assert.equal(table.app_select, true);
    }
    const constraints = (await database('admin').query(`SELECT c.relname,con.conname,
      ARRAY_TO_STRING(ARRAY(SELECT a.attname FROM unnest(con.conkey) AS k(attnum) JOIN pg_attribute a ON a.attrelid=con.conrelid AND a.attnum=k.attnum ORDER BY k.attnum), ',') AS local_columns,
      ARRAY_TO_STRING(ARRAY(SELECT a.attname FROM unnest(con.confkey) AS k(attnum) JOIN pg_attribute a ON a.attrelid=con.conrelid AND a.attnum=k.attnum ORDER BY k.attnum), ',') AS referenced_columns
      FROM pg_constraint con JOIN pg_class c ON c.oid=con.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='core' AND c.relname=ANY($1::text[]) AND con.contype='f'`, [newTables])).rows;
    assert.equal(constraints.length, 5);
    for (const fk of constraints) {
      assert.equal(fk.local_columns.split(',')[0], 'school_id', fk.conname);
      assert.equal(fk.referenced_columns.split(',')[0], 'school_id', fk.conname);
    }
    const functions = (await database('admin').query(`SELECT p.proname,p.prosecdef,p.proconfig,
      has_function_privilege('stsf_worker',p.oid,'EXECUTE') AS worker_execute,
      has_function_privilege('stsf_app',p.oid,'EXECUTE') AS app_execute
      FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='core'
      AND p.proname IN ('homework_command','homework_emit','homework_assignment_context','homework_feedback_context')`)).rows;
    assert.equal(functions.length, 4);
    for (const fn of functions) {
      assert.equal(fn.worker_execute, false);
      assert.ok(fn.proconfig.some(value => /^search_path=pg_catalog,\s*core$/.test(value)));
    }
    for (const name of ['homework_command', 'homework_assignment_context', 'homework_feedback_context']) {
      const fn = functions.find(entry => entry.proname === name);
      assert.equal(fn.app_execute, true);
      assert.equal(fn.prosecdef, true);
    }
    assert.equal(functions.find(fn => fn.proname === 'homework_emit').app_execute, false, 'the emit helper stays private');
    await assert.rejects(scoped(w.teacher, w.schoolId, client => client.query(
      'SELECT core.homework_command($1,$2,$3,$4,$5::jsonb,$6,$7)',
      [w.schoolId, 'withdraw_assignment', assignment.id, 1, '{}', key(), 'homework.assignment_withdrawn']), 'worker'),
      error => error.code === '42501', 'the worker cannot invoke the command');
    for (const [statement, values] of [
      ["UPDATE core.homework_assignments SET title='x' WHERE school_id=$1 AND id=$2", [w.schoolId, assignment.id]],
      ["INSERT INTO core.homework_feedback(school_id,id,assignment_id,student_id,author_id,text) VALUES ($1,gen_random_uuid(),$2,$3,$4,'x')",
        [w.schoolId, assignment.id, w.student1, w.teacher.user.id]],
      ['DELETE FROM core.homework_feedback', []],
    ]) {
      await assert.rejects(scoped(w.teacher, w.schoolId, client => client.query(statement, values), 'app'),
        error => error.code === '42501', 'no direct table-write bypass exists');
    }
  });

  test('audit and outbox records stay metadata-only and the worker acknowledges every declared homework event', async () => {
    const w = await world();
    const input = assignmentInput(w);
    const assignment = await create(w, input);
    const text = secret('仅供本人与监护人查看的反馈正文');
    await record(w, assignment.id, { studentId: w.student1, text });
    await post(w.teacher, `${assignments(w.schoolId, assignment.id)}/withdraw`, { expectedVersion: assignment.version });
    const effects = await metadata(w, assignment.id);
    assert.deepEqual(effects.audit_events.map(row => row.action).sort(),
      ['homework.assignment_created', 'homework.assignment_withdrawn', 'homework.feedback_recorded'].sort());
    assert.deepEqual(effects.outbox.map(row => row.event_type).sort(), [...homeworkEvents].sort(),
      'every declared homework event is actually emitted');
    for (const value of Object.values(effects).flat()) {
      assert.ok(!JSON.stringify(value).includes(input.title), 'assignment titles never travel through audit, outbox or idempotency');
      assert.ok(!JSON.stringify(value).includes(input.subject), 'subjects stay out of metadata');
      assert.ok(!JSON.stringify(value).includes(text), 'private feedback text never travels through events');
    }
    assert.ok(effects.outbox.every(row => JSON.stringify(row.payload) === '{}'), 'event payloads remain empty');
    assert.ok(effects.audit_events.every(row => row.request_id), 'audit rows carry the request id');
    await drain();
    const queued = (await database('admin').query('SELECT status FROM core.outbox WHERE aggregate_id=$1', [assignment.id])).rows;
    assert.equal(queued.length, 3);
    assert.ok(queued.every(event => event.status === 'completed'), 'the worker acknowledges all homework event types');
    assert.equal((await database('admin').query(
      'SELECT count(*)::int AS n FROM core.inbox WHERE event_id IN (SELECT id FROM core.outbox WHERE aggregate_id=$1)', [assignment.id])).rows[0].n, 3);
  });

  test('same-school teachers keep separate class calendars; guardians read only the linked class feedback', async () => {
    const w = await world();
    const mine = await create(w, assignmentInput(w, { classId: w.classId }));
    const foreign = await create(w, assignmentInput(w, { classId: w.otherClassId }), w.teacherOther);
    const ownList = await get(w.teacher, `${assignments(w.schoolId)}?classId=${w.classId}`);
    assert.ok(ownList.items.some(item => item.id === mine.id));
    assert.ok(!ownList.items.some(item => item.id === foreign.id), 'a calendar never mixes another class');
    const otherList = await get(w.teacherOther, `${assignments(w.schoolId)}?classId=${w.otherClassId}`);
    assert.deepEqual(otherList.items.map(item => item.id), [foreign.id]);
    const foreignFeedback = await record(w, foreign.id, { studentId: w.studentOther, text: secret('别班的私密反馈') }, w.teacherOther);
    denied(await http(feedback(w.schoolId, foreign.id), { session: w.guardian1 }), 404, [foreignFeedback.text],
      'the own-class guardian cannot read another class feedback');
    const rows = await scoped(w.guardian1, w.schoolId, async client => (await client.query(
      'SELECT to_jsonb(t) AS row FROM core.homework_feedback t')).rows.map(row => row.row));
    assert.deepEqual(rows, [], 'RLS shows a guardian no feedback before one exists for the own child');
    await record(w, mine.id, { studentId: w.student1, text: secret('本班私密反馈') });
    const visible = await scoped(w.guardian1, w.schoolId, async client => (await client.query(
      'SELECT to_jsonb(t) AS row FROM core.homework_feedback t')).rows.map(row => row.row));
    assert.equal(visible.length, 1, 'SQL RLS narrows guardian feedback to the linked child');
    assert.equal(visible[0].student_id, w.student1);
  });
});