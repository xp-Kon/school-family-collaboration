import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { after, describe, test } from 'node:test';
import {
  ids, key, school, http, denied, get, post, database, scoped, quote, drain, closeResources,
} from './d3-helpers.mjs';

// Independent acceptance for FR-01 academic terms and teaching groups. All
// actors, classes and students below are NEW synthetic rows in the runner's
// temporary cluster; nothing here repairs or reuses D1-D3 seed relationships.
const termsPath = (s, id) => `${school(s)}/academic-terms${id ? `/${id}` : ''}`;
const groupsPath = (s, id) => `${school(s)}/teaching-groups${id ? `/${id}` : ''}`;
const membersPath = (s, id) => `${groupsPath(s, id)}/members`;
const newTables = ['academic_terms', 'teaching_groups', 'teaching_group_members'];
const secret = label => `合成FR01-${label}-${key()}`;
const sha = value => createHash('sha256').update(value).digest('hex');
const request = (session, path, body, extra = {}) => http(path, { session, method: 'POST', body, ...extra });
const termBody = (startsOn = '2026-09-01', endsOn = '2027-01-31', name = secret('学期')) => ({ name, startsOn, endsOn });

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
    const classId = key(), classId2 = key();
    await client.query('INSERT INTO core.classes(school_id,id,name) VALUES ($1,$2,$3)', [schoolId, classId, secret('行政班')]);
    await client.query('INSERT INTO core.classes(school_id,id,name) VALUES ($1,$2,$3)', [schoolId, classId2, secret('另一行政班')]);
    const actors = [];
    async function actor(role) {
      const id = key(), displayName = secret(role), token = randomBytes(32).toString('hex');
      const csrfToken = createHmac('sha256', token).update('stsf:csrf:v1').digest('hex');
      await client.query('INSERT INTO auth.accounts(id,actor_key,display_name) VALUES ($1,$2,$3)', [id, `fr01-${id}`, displayName]);
      await client.query("INSERT INTO core.memberships(school_id,id,user_id,display_name,role,valid_from) VALUES ($1,$2,$2,$3,$4,now()-interval '1 day')", [schoolId, id, displayName, role]);
      await client.query("INSERT INTO auth.sessions(token_hash,account_id,csrf_hash,expires_at) VALUES ($1,$2,$3,now()+interval '2 hours')", [sha(token), id, sha(csrfToken)]);
      actors.push(id);
      return { user: { id, displayName }, csrfToken, cookie: `stsf_session=${token}`, tokenHash: sha(token) };
    }
    const teacher = await actor('teacher');
    const teacher2 = await actor('teacher');
    const guardian = await actor('guardian');
    const studentName = secret('学生'), studentOtherClassName = secret('走班学生');
    const studentId = key(), studentId2 = key(), studentOtherClass = key(), inactiveStudent = key();
    await client.query('INSERT INTO core.students(school_id,id,class_id,name) VALUES ($1,$2,$3,$4)', [schoolId, studentId, classId, studentName]);
    await client.query('INSERT INTO core.students(school_id,id,class_id,name) VALUES ($1,$2,$3,$4)', [schoolId, studentId2, classId, secret('学生二')]);
    await client.query('INSERT INTO core.students(school_id,id,class_id,name) VALUES ($1,$2,$3,$4)', [schoolId, studentOtherClass, classId2, studentOtherClassName]);
    await client.query('INSERT INTO core.students(school_id,id,class_id,name,active) VALUES ($1,$2,$3,$4,false)', [schoolId, inactiveStudent, classId, secret('离校学生')]);
    // P1-2 scope: a guardian only reads groups that contain their own child.
    await client.query("INSERT INTO core.guardian_links(school_id,id,guardian_id,student_id,verified,valid_from) VALUES ($1,$2,$3,$4,true,now()-interval '1 day')", [schoolId, key(), guardian.user.id, studentId]);
    return { schoolId, classId, classId2, teacher, teacher2, guardian, studentId, studentId2, studentOtherClass,
      studentName, studentOtherClassName, inactiveStudent, actorIds: actors };
  });
}

async function sqlRows(actor, schoolId, table) {
  assert.ok(newTables.includes(table));
  return scoped(actor, schoolId, async client =>
    (await client.query(`SELECT to_jsonb(t) AS row FROM core.${quote(table)} t`)).rows.map(row => row.row));
}

async function metadata(w, aggregateIds) {
  const result = {};
  for (const table of ['audit_events', 'outbox', 'idempotency_keys']) {
    const clause = table === 'idempotency_keys' ? 'actor_id=ANY($1::uuid[])' : 'aggregate_id=ANY($1::uuid[])';
    result[table] = (await database('admin').query(
      `SELECT to_jsonb(t) AS row FROM core.${quote(table)} t WHERE ${clause} ORDER BY to_jsonb(t)::text`,
      [table === 'idempotency_keys' ? w.actorIds : aggregateIds])).rows.map(row => row.row);
  }
  return result;
}

describe('D4 independent FR-01 academic terms and teaching groups', { concurrency: false }, () => {
  after(closeResources);

  test('term calendar rejects overlaps inside one school, allows touching boundaries and archives by version', async () => {
    const w = await world();
    const base = { name: secret('2026 秋季学期'), startsOn: '2026-09-01', endsOn: '2027-01-31' };
    denied(await request(w.guardian, termsPath(w.schoolId), base), 404, [base.name], 'guardians never write the calendar');
    const term = await post(w.teacher, termsPath(w.schoolId), base);
    assert.equal(term.state, 'active');
    assert.equal(term.version, 1);
    assert.equal(term.startsOn, '2026-09-01');
    assert.equal(term.endsOn, '2027-01-31');
    assert.equal(term.canArchive, true);
    denied(await request(w.teacher, termsPath(w.schoolId),
      { name: secret('重叠学期'), startsOn: '2027-01-15', endsOn: '2027-03-01' }), 409, [], 'a real range overlap conflicts');
    const touching = await post(w.teacher, termsPath(w.schoolId),
      { name: secret('边界相接学期'), startsOn: '2027-01-31', endsOn: '2027-06-30' });
    assert.equal(touching.startsOn, '2027-01-31', 'a term may start exactly when the previous one ends');
    denied(await request(w.teacher, termsPath(w.schoolId),
      { name: secret('倒置学期'), startsOn: '2027-03-01', endsOn: '2027-03-01' }), 400, [], 'ends_on must be strictly later');
    const archived = await post(w.teacher, `${termsPath(w.schoolId, term.id)}/archive`, { expectedVersion: term.version });
    assert.equal(archived.state, 'archived');
    assert.equal(archived.version, term.version + 1);
    assert.equal(archived.canArchive, false);
    denied(await request(w.teacher, termsPath(w.schoolId),
      { name: secret('归档后仍重叠'), startsOn: '2026-10-01', endsOn: '2026-11-30' }), 409, [], 'archived terms still own their dates');
    const listed = await get(w.guardian, termsPath(w.schoolId));
    const mine = listed.items.filter(item => [term.id, touching.id].includes(item.id));
    assert.deepEqual(mine.map(item => item.state).sort(), ['active', 'archived']);
    assert.ok(mine.every(item => item.canArchive === false), 'guardians read the calendar but cannot archive');
    denied(await request(w.guardian, `${termsPath(w.schoolId, term.id)}/archive`, { expectedVersion: archived.version }), 404);
  });

  test('teaching group roster accepts a student from a different administrative class (走班)', async () => {
    const w = await world(), other = await world(ids.schoolB);
    const term = await post(w.teacher, termsPath(w.schoolId), termBody('2028-09-01', '2029-01-31'));
    denied(await request(w.guardian, groupsPath(w.schoolId), { termId: term.id, name: secret('监护人组'), subject: secret('数学') }),
      404, [], 'guardians never create groups');
    const group = await post(w.teacher, groupsPath(w.schoolId), { termId: term.id, name: secret('分层数学班'), subject: secret('数学') });
    assert.equal(group.termId, term.id);
    assert.equal(group.termName, term.name);
    assert.equal(group.teacherId, w.teacher.user.id, 'the creator is always the group teacher');
    assert.equal(group.teacherName, w.teacher.user.displayName);
    assert.equal(group.version, 1);
    assert.equal(group.memberCount, 0);
    assert.equal(group.canManage, true);
    const added = await post(w.teacher, membersPath(w.schoolId, group.id),
      { studentIds: [w.studentOtherClass, w.studentId] });
    assert.equal(added.memberCount, 2);
    assert.equal(added.version, 2);
    const crossClass = added.members.find(member => member.studentId === w.studentOtherClass);
    assert.equal(crossClass.classId, w.classId2, 'the roster does not move the student out of their administrative class');
    assert.equal(crossClass.studentName, w.studentOtherClassName);
    assert.ok(added.members.every(member => member.studentName && member.classId && member.addedAt));
    denied(await request(w.teacher, membersPath(w.schoolId, group.id), { studentIds: [other.studentId] }),
      404, [], 'a cross-school student is invisible to the roster');
    denied(await request(w.teacher, membersPath(w.schoolId, group.id), { studentIds: [w.inactiveStudent] }),
      404, [], 'an inactive student cannot join');
    denied(await request(w.teacher, membersPath(w.schoolId, group.id), { studentIds: [] }), 400);
    denied(await request(w.teacher, membersPath(w.schoolId, group.id), { studentIds: ['not-a-uuid'] }), 400);
    denied(await request(w.teacher, membersPath(w.schoolId, group.id),
      { studentIds: Array.from({ length: 51 }, () => key()) }), 400, [], 'the batch is bounded at 50');
    assert.equal((await get(w.teacher, `${groupsPath(w.schoolId)}?termId=${term.id}`)).items[0].memberCount, 2,
      'rejected batches leave the roster untouched');
    const asGuardian = await get(w.guardian, `${groupsPath(w.schoolId)}?termId=${term.id}`);
    assert.equal(asGuardian.items.length, 1);
    assert.deepEqual(asGuardian.items[0].members.map(member => member.studentId), [w.studentId],
      'P1-2: a guardian sees only their own child roster row');
    assert.equal(asGuardian.items[0].canManage, false);
  });

  test('member batches deduplicate and repeated add/remove calls are no-ops', async () => {
    const w = await world();
    const term = await post(w.teacher, termsPath(w.schoolId), termBody('2029-09-01', '2030-01-31'));
    const group = await post(w.teacher, groupsPath(w.schoolId), { termId: term.id, name: secret('社团班'), subject: secret('综合') });
    const first = await post(w.teacher, membersPath(w.schoolId, group.id),
      { studentIds: [w.studentId, w.studentId, w.studentId2] });
    assert.equal(first.memberCount, 2, 'duplicate ids inside one batch collapse to one membership');
    assert.equal(first.version, 2);
    const repeated = await post(w.teacher, membersPath(w.schoolId, group.id),
      { studentIds: [w.studentId2, w.studentId, w.studentId] });
    assert.equal(repeated.memberCount, 2);
    assert.equal(repeated.version, first.version, 're-adding existing members changes nothing');
    const removed = await post(w.teacher, `${membersPath(w.schoolId, group.id)}/remove`, { studentIds: [w.studentId2, w.studentId2] });
    assert.equal(removed.memberCount, 1);
    assert.equal(removed.version, first.version + 1);
    const repeatRemove = await post(w.teacher, `${membersPath(w.schoolId, group.id)}/remove`, { studentIds: [w.studentId2] });
    assert.equal(repeatRemove.memberCount, 1);
    assert.equal(repeatRemove.version, removed.version, 'removing a non-member is an idempotent success');
    const nonMemberRemove = await post(w.teacher, `${membersPath(w.schoolId, group.id)}/remove`, { studentIds: [w.studentOtherClass] });
    assert.equal(nonMemberRemove.version, removed.version, 'a valid but never-added student is a no-op too');
    assert.deepEqual(nonMemberRemove.members.map(member => member.studentId), [w.studentId]);
  });

  test('a teacher manages only their own group; same-school teachers still share the read list', async () => {
    const w = await world();
    const term = await post(w.teacher, termsPath(w.schoolId), termBody('2030-09-01', '2031-01-31'));
    const own = await post(w.teacher, groupsPath(w.schoolId), { termId: term.id, name: secret('甲老师组'), subject: secret('语文') });
    const other = await post(w.teacher2, groupsPath(w.schoolId), { termId: term.id, name: secret('乙老师组'), subject: secret('数学') });
    assert.equal(other.teacherId, w.teacher2.user.id);
    denied(await request(w.teacher2, membersPath(w.schoolId, own.id), { studentIds: [w.studentId] }),
      404, [], 'another teacher group is invisible for writes');
    denied(await request(w.teacher2, `${membersPath(w.schoolId, own.id)}/remove`, { studentIds: [w.studentId] }), 404);
    const list = await get(w.teacher, `${groupsPath(w.schoolId)}?termId=${term.id}`);
    assert.ok(list.items.some(group => group.id === other.id), 'the school-wide group list is readable by every teacher');
    assert.equal(list.items.find(group => group.id === own.id).canManage, true);
    assert.equal(list.items.find(group => group.id === other.id).canManage, false);
    const otherAdded = await post(w.teacher2, membersPath(w.schoolId, other.id), { studentIds: [w.studentId] });
    assert.equal(otherAdded.canManage, true);
    assert.equal(otherAdded.memberCount, 1);
    assert.equal((await get(w.teacher2, `${groupsPath(w.schoolId)}?termId=${term.id}`)).items.find(group => group.id === own.id).canManage, false);
  });

  test('cross-school callers and cross-school identifiers stay uniformly invisible', async () => {
    const a = await world(), b = await world(ids.schoolB);
    const termA = await post(a.teacher, termsPath(a.schoolId), termBody('2031-09-01', '2032-01-31'));
    const termB = await post(b.teacher, termsPath(b.schoolId), termBody('2031-09-01', '2032-01-31'));
    denied(await http(termsPath(a.schoolId), { session: b.teacher }), 404, [termA.name]);
    denied(await http(groupsPath(a.schoolId), { session: b.teacher }), 404);
    denied(await request(b.teacher, termsPath(a.schoolId), termBody()), 404);
    denied(await request(b.teacher, groupsPath(a.schoolId), { termId: termA.id, name: secret('越权组'), subject: secret('数学') }), 404);
    denied(await request(a.teacher, groupsPath(a.schoolId), { termId: termB.id, name: secret('他校学期组'), subject: secret('数学') }),
      404, [termB.name], 'another school term is invisible as a group scope');
    const groupB = await post(b.teacher, groupsPath(b.schoolId), { termId: termB.id, name: secret('乙校组'), subject: secret('科学') });
    denied(await request(a.teacher, membersPath(a.schoolId, groupB.id), { studentIds: [a.studentId] }), 404);
    denied(await request(a.teacher, `${membersPath(a.schoolId, groupB.id)}/remove`, { studentIds: [a.studentId] }), 404);
    const filtered = await get(b.teacher, `${groupsPath(b.schoolId)}?termId=${termA.id}`);
    assert.deepEqual(filtered.items, [], 'a term outside the school filters to nothing');
    const teacherTermsA = await sqlRows(a.teacher, a.schoolId, 'academic_terms');
    assert.ok(teacherTermsA.some(row => row.id === termA.id));
    assert.ok(!teacherTermsA.some(row => row.id === termB.id), 'SQL RLS keeps the other tenant out');
    const teacherTermsB = await sqlRows(b.teacher, b.schoolId, 'academic_terms');
    assert.ok(teacherTermsB.some(row => row.id === termB.id));
    assert.ok(!teacherTermsB.some(row => row.id === termA.id));
    assert.deepEqual(await sqlRows(b.teacher, b.schoolId, 'teaching_group_members'), [], 'the other school roster stays invisible');
  });

  test('optimistic versions and idempotency keys guard every academic write', async () => {
    const w = await world();
    const createKey = key();
    const base = termBody('2032-09-01', '2033-01-31');
    const term = await post(w.teacher, termsPath(w.schoolId), base, createKey);
    const created = await metadata(w, [term.id]);
    assert.deepEqual(await post(w.teacher, termsPath(w.schoolId), base, createKey), term, 'same key replays identically');
    assert.deepEqual(await metadata(w, [term.id]), created, 'the replay writes nothing');
    denied(await request(w.teacher, termsPath(w.schoolId), { ...base, name: secret('不同正文') }, { idempotencyKey: createKey }), 409);
    for (const idempotencyKey of [null, '', 'x'.repeat(129)]) {
      denied(await request(w.teacher, termsPath(w.schoolId), termBody(), { idempotencyKey }), 400, [], 'malformed keys fail closed');
    }
    const groupKey = key();
    const group = await post(w.teacher, groupsPath(w.schoolId), { termId: term.id, name: secret('幂等组'), subject: secret('数学') }, groupKey);
    assert.deepEqual(await post(w.teacher, groupsPath(w.schoolId), { termId: term.id, name: group.name, subject: group.subject }, groupKey), group);
    denied(await request(w.teacher, groupsPath(w.schoolId), { termId: term.id, name: secret('换名组'), subject: group.subject }, { idempotencyKey: groupKey }), 409);
    const archiveKey = key();
    const archived = await post(w.teacher, `${termsPath(w.schoolId, term.id)}/archive`, { expectedVersion: term.version }, archiveKey);
    const archivedMeta = await metadata(w, [term.id]);
    assert.deepEqual(await post(w.teacher, `${termsPath(w.schoolId, term.id)}/archive`, { expectedVersion: term.version }, archiveKey), archived);
    assert.deepEqual(await metadata(w, [term.id]), archivedMeta);
    denied(await request(w.teacher, `${termsPath(w.schoolId, term.id)}/archive`,
      { expectedVersion: term.version + 1 }, { idempotencyKey: archiveKey }), 409, [], 'same key with another body conflicts');
    denied(await request(w.teacher, `${termsPath(w.schoolId, term.id)}/archive`, { expectedVersion: 0 }), 400);
    denied(await request(w.teacher, `${termsPath(w.schoolId, term.id)}/archive`, { expectedVersion: '1' }), 400);
    const fresh = await post(w.teacher, termsPath(w.schoolId), termBody('2033-02-01', '2033-06-30'));
    denied(await request(w.teacher, `${termsPath(w.schoolId, fresh.id)}/archive`, { expectedVersion: fresh.version + 1 }), 409, [], 'a stale version conflicts');
    denied(await request(w.teacher, `${termsPath(w.schoolId, fresh.id)}/archive`, { expectedVersion: fresh.version - 1 }), 400);
    const addKey = key();
    const added = await post(w.teacher, membersPath(w.schoolId, group.id), { studentIds: [w.studentId, w.studentId2] }, addKey);
    const addMeta = await metadata(w, [group.id]);
    assert.deepEqual(await post(w.teacher, membersPath(w.schoolId, group.id), { studentIds: [w.studentId, w.studentId2] }, addKey), added);
    assert.deepEqual(await metadata(w, [group.id]), addMeta, 'a member replay writes nothing');
    denied(await request(w.teacher, membersPath(w.schoolId, group.id), { studentIds: [w.studentId] }, { idempotencyKey: addKey }), 409);
  });

  test('new tables FORCE RLS with tenant FKs; the command is the single write path and events stay metadata-only', async () => {
    const w = await world();
    const term = await post(w.teacher, termsPath(w.schoolId), termBody('2033-09-01', '2034-01-31'));
    const group = await post(w.teacher, groupsPath(w.schoolId), { termId: term.id, name: secret('审计组'), subject: secret('信息科技') });
    const added = await post(w.teacher, membersPath(w.schoolId, group.id), { studentIds: [w.studentId, w.studentId2] });
    const removed = await post(w.teacher, `${membersPath(w.schoolId, group.id)}/remove`, { studentIds: [w.studentId] });
    assert.equal(added.version, 2);
    assert.equal(removed.version, 3);
    const catalog = (await database('admin').query(`SELECT c.relname,c.relrowsecurity,c.relforcerowsecurity,
      has_table_privilege('stsf_worker',c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE') AS worker_any,
      has_table_privilege('stsf_app',c.oid,'UPDATE,DELETE,TRUNCATE') AS app_mutate,
      has_table_privilege('stsf_app',c.oid,'INSERT') AS app_insert
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='core' AND c.relname=ANY($1::text[])`,
      [newTables])).rows;
    assert.equal(catalog.length, newTables.length);
    for (const table of catalog) {
      assert.equal(table.relrowsecurity, true);
      assert.equal(table.relforcerowsecurity, true);
      assert.equal(table.worker_any, false, `${table.relname} is fully invisible to the worker`);
      assert.equal(table.app_mutate, false, `${table.relname} has no direct mutation grant`);
      assert.equal(table.app_insert, false, `${table.relname} writes only through the command`);
    }
    const constraints = (await database('admin').query(`SELECT c.relname,con.conname,
      ARRAY_TO_STRING(ARRAY(SELECT a.attname FROM unnest(con.conkey) AS k(attnum) JOIN pg_attribute a ON a.attrelid=con.conrelid AND a.attnum=k.attnum ORDER BY k.attnum), ',') AS local_columns,
      ARRAY_TO_STRING(ARRAY(SELECT a.attname FROM unnest(con.confkey) AS k(attnum) JOIN pg_attribute a ON a.attrelid=con.conrelid AND a.attnum=k.attnum ORDER BY k.attnum), ',') AS referenced_columns
      FROM pg_constraint con JOIN pg_class c ON c.oid=con.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='core' AND c.relname=ANY($1::text[]) AND con.contype='f'`, [newTables])).rows;
    assert.equal(constraints.length, 5, 'terms(1) + groups(2) + members(2) composite tenant foreign keys');
    for (const fk of constraints) {
      assert.equal(fk.local_columns.split(',')[0], 'school_id', fk.conname);
      assert.equal(fk.referenced_columns.split(',')[0], 'school_id', fk.conname);
    }
    const functions = (await database('admin').query(`SELECT p.proname,p.prosecdef,p.proconfig,
      has_function_privilege('stsf_worker',p.oid,'EXECUTE') AS worker_execute,
      has_function_privilege('stsf_app',p.oid,'EXECUTE') AS app_execute
      FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
      WHERE n.nspname='core' AND p.proname IN ('academic_command','academic_emit','teaching_group_context','teaching_group_members_context')`)).rows;
    assert.equal(functions.length, 4);
    for (const fn of functions) {
      assert.equal(fn.worker_execute, false);
      assert.ok(fn.proconfig.some(value => /^search_path=pg_catalog,\s*core$/.test(value)));
    }
    for (const name of ['academic_command', 'teaching_group_context', 'teaching_group_members_context']) {
      const fn = functions.find(entry => entry.proname === name);
      assert.equal(fn.app_execute, true);
      assert.equal(fn.prosecdef, true);
    }
    assert.equal(functions.find(fn => fn.proname === 'academic_emit').app_execute, false, 'the emit helper stays private');
    await assert.rejects(scoped(w.teacher, w.schoolId, client => client.query(
      "UPDATE core.academic_terms SET name='x' WHERE school_id=$1 AND id=$2", [w.schoolId, term.id])),
      error => error.code === '42501', 'no direct term write bypass exists');
    await assert.rejects(scoped(w.teacher, w.schoolId, client => client.query(
      "INSERT INTO core.teaching_group_members(school_id,id,group_id,student_id) VALUES ($1,$2,$3,$4)",
      [w.schoolId, key(), group.id, w.studentOtherClass])), error => error.code === '42501');
    await assert.rejects(scoped(w.teacher, w.schoolId, client => client.query('DELETE FROM core.teaching_group_members')),
      error => error.code === '42501');
    await assert.rejects(scoped(w.teacher, w.schoolId, client => client.query(
      'SELECT core.academic_command($1,$2,$3,$4,$5::jsonb,$6,$7)',
      [w.schoolId, 'term_create', key(), 0, '{}', key(), 'academic.term_created']), 'worker'),
      error => error.code === '42501', 'the worker cannot invoke the command');
    const effects = await metadata(w, [term.id, group.id]);
    assert.deepEqual(effects.outbox.map(event => event.event_type).sort(), [
      'academic.group_created', 'academic.group_member_added', 'academic.group_member_removed', 'academic.term_created'].sort());
    assert.deepEqual(effects.audit_events.map(event => event.action).sort(),
      effects.outbox.map(event => event.event_type).sort());
    const versions = new Map(effects.audit_events.map(event => [event.action, event.aggregate_version]));
    assert.equal(versions.get('academic.term_created'), 1);
    assert.equal(versions.get('academic.group_created'), 1);
    assert.equal(versions.get('academic.group_member_added'), 2);
    assert.equal(versions.get('academic.group_member_removed'), 3);
    assert.ok(effects.audit_events.every(event => typeof event.request_id === 'string' && event.request_id.length === 36));
    for (const value of Object.values(effects).flat()) {
      const text = JSON.stringify(value);
      for (const secretText of [term.name, group.name, group.subject, w.studentName, w.studentOtherClassName]) {
        assert.ok(!text.includes(secretText), 'audit/outbox/idempotency stay metadata-only');
      }
    }
    assert.equal(effects.idempotency_keys.length, 4, 'one key row per meaningful academic write');
    await drain();
    const queued = (await database('admin').query(
      'SELECT status FROM core.outbox WHERE aggregate_id=ANY($1::uuid[])', [[term.id, group.id]])).rows;
    assert.equal(queued.length, 4);
    assert.ok(queued.every(event => event.status === 'completed'), 'worker acknowledges every declared academic event');
    assert.equal((await database('admin').query(
      `SELECT count(*)::int AS n FROM core.inbox WHERE event_id IN
        (SELECT id FROM core.outbox WHERE aggregate_id=ANY($1::uuid[]))`, [[term.id, group.id]])).rows[0].n, 4);
    assert.ok((await sqlRows(w.guardian, w.schoolId, 'academic_terms')).some(row => row.id === term.id),
      'members read the calendar through RLS');
    assert.ok(!(await sqlRows(w.guardian, w.schoolId, 'teaching_groups')).some(row => row.id === group.id),
      'P1-2: a group without the guardian child is hidden by RLS');
    assert.equal((await sqlRows(w.guardian, w.schoolId, 'teaching_group_members')).filter(row => row.group_id === group.id).length, 0,
      'P1-2: another child roster row is hidden by RLS');
  });

  test('archived terms reject new groups, duplicate group names conflict and unknown fields fail closed', async () => {
    const w = await world();
    const termA = await post(w.teacher, termsPath(w.schoolId), termBody('2034-09-01', '2035-01-31'));
    const termB = await post(w.teacher, termsPath(w.schoolId), termBody('2035-01-31', '2035-06-30'));
    const name = secret('同名教学班');
    const group = await post(w.teacher, groupsPath(w.schoolId), { termId: termB.id, name, subject: secret('数学') });
    denied(await request(w.teacher, groupsPath(w.schoolId), { termId: termB.id, name, subject: secret('另一科目') }),
      409, [], 'a duplicate name inside one term conflicts');
    const sameNameOtherTerm = await post(w.teacher, groupsPath(w.schoolId), { termId: termA.id, name, subject: secret('数学') });
    assert.equal(sameNameOtherTerm.name, name);
    denied(await request(w.teacher, groupsPath(w.schoolId),
      { termId: termB.id, name: secret('越权教师'), subject: secret('数学'), teacherId: w.teacher2.user.id }), 400, [], 'the creator is never caller-supplied');
    denied(await request(w.teacher, groupsPath(w.schoolId), { termId: termB.id, name: secret('缺科目') }), 400);
    const archived = await post(w.teacher, `${termsPath(w.schoolId, termB.id)}/archive`, { expectedVersion: termB.version });
    assert.equal(archived.state, 'archived');
    denied(await request(w.teacher, groupsPath(w.schoolId), { termId: termB.id, name: secret('归档后新组'), subject: secret('数学') }),
      409, [], 'an archived term accepts no new groups');
    assert.equal((await get(w.teacher, `${groupsPath(w.schoolId)}?termId=${termB.id}`)).items.length, 1, 'existing groups stay readable');
    denied(await request(w.teacher, groupsPath(w.schoolId), { termId: key(), name: secret('未知学期'), subject: secret('数学') }),
      404, [], 'an unknown term id is invisible');
    assert.ok(group.id);
  });
});