import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { after, describe, test } from 'node:test';
import {
  integrationAdapterVersions, integrationBoundary, integrationLimits, integrationPolicy,
} from '../../dist/packages/contracts/src/integrations.js';
import { ids, key, school, http, denied, get, post, database, closeResources } from './d3-helpers.mjs';

// Independent acceptance for the synthetic read-only SIS/LMS adapter surface.
// All actors, classes and students are created in the runner's temporary
// cluster; seeded relationships are never reused. Reads must be metadata-only
// and leave no audit, outbox or idempotency trace.
const integrations = s => `${school(s)}/integrations`;
const statusPath = s => `${integrations(s)}/status`;
const rosterPath = (s, classId) => `${integrations(s)}/sis/roster?classId=${classId}`;
const feedPath = (s, classId, from, to) => `${integrations(s)}/lms/assignments?classId=${classId}&from=${from}&to=${to}`;
const assignments = s => `${school(s)}/homework-assignments`;
const secret = label => `合成D22-${label}-${key()}`;
const sha = value => createHash('sha256').update(value).digest('hex');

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
    const classId = key(), otherClassId = key();
    await client.query('INSERT INTO core.classes(school_id,id,name) VALUES ($1,$2,$3),($1,$4,$5)',
      [schoolId, classId, secret('班级'), otherClassId, secret('另一班级')]);
    async function actor(role) {
      const id = key(), displayName = secret(role), token = randomBytes(32).toString('hex');
      const csrfToken = createHmac('sha256', token).update('stsf:csrf:v1').digest('hex');
      await client.query('INSERT INTO auth.accounts(id,actor_key,display_name) VALUES ($1,$2,$3)', [id, `d22-${id}`, displayName]);
      await client.query("INSERT INTO core.memberships(school_id,id,user_id,display_name,role,valid_from) VALUES ($1,$2,$2,$3,$4,now()-interval '1 day')",
        [schoolId, id, displayName, role]);
      await client.query("INSERT INTO auth.sessions(token_hash,account_id,csrf_hash,expires_at) VALUES ($1,$2,$3,now()+interval '2 hours')",
        [sha(token), id, sha(csrfToken)]);
      return { user: { id, displayName }, csrfToken, cookie: `stsf_session=${token}`, tokenHash: sha(token) };
    }
    const teacher = await actor('teacher'), otherTeacher = await actor('teacher'), guardian = await actor('guardian');
    for (const [actorSession, target] of [[teacher, classId], [otherTeacher, otherClassId]]) {
      await client.query("INSERT INTO core.teaching_assignments(school_id,teacher_id,class_id,valid_from) VALUES ($1,$2,$3,now()-interval '1 day')",
        [schoolId, actorSession.user.id, target]);
    }
    const student1 = key(), student2 = key(), otherStudent = key();
    await client.query('INSERT INTO core.students(school_id,id,class_id,name,active) VALUES ($1,$2,$3,$4,true),($1,$5,$3,$6,false),($1,$7,$8,$9,true)',
      [schoolId, student1, classId, secret('学生一'), student2, secret('休学学生'), otherStudent, otherClassId, secret('别班学生')]);
    await client.query("INSERT INTO core.guardian_links(school_id,id,guardian_id,student_id,verified,valid_from) VALUES ($1,$2,$3,$4,true,now()-interval '1 day')",
      [schoolId, key(), guardian.user.id, student1]);
    return { schoolId, classId, otherClassId, teacher, otherTeacher, guardian, student1, student2, otherStudent };
  });
}

const assignmentBody = (w, overrides = {}) => ({
  classId: w.classId, subject: secret('数学'), title: secret('练习册第 3 页'), body: secret('仅限教师的作业正文'),
  dueFrom: '2026-11-10', dueTo: '2026-11-11', minutesMin: 30, minutesMax: 45, ...overrides,
});
const createAssignment = (w, body, actor = w.teacher) => post(actor, assignments(w.schoolId), body);
const withdrawAssignment = (w, created, actor = w.teacher) => post(actor,
  `${assignments(w.schoolId)}/${created.id}/withdraw`, { expectedVersion: created.version });
async function effects(schoolId) {
  const tables = ['audit_events', 'outbox', 'idempotency_keys'];
  const result = {};
  for (const table of tables) {
    result[table] = (await database('admin').query(`SELECT count(*)::int AS n FROM core.${table} WHERE school_id=$1`, [schoolId])).rows[0].n;
  }
  return result;
}

describe('D22 synthetic read-only SIS/LMS adapter surface', { concurrency: false }, () => {
  after(closeResources);

  test('status is readable by every current member and exposes the versioned policy boundary', async () => {
    const w = await world();
    const viaGuardian = await get(w.guardian, statusPath(w.schoolId));
    assert.deepEqual(Object.keys(viaGuardian).sort(), ['available', 'boundary', 'policy']);
    assert.deepEqual(viaGuardian.policy, integrationPolicy);
    assert.deepEqual(Object.keys(viaGuardian.policy).sort(), ['notice', 'synthetic', 'version']);
    assert.equal(viaGuardian.policy.version, 'synthetic-integrations-v1');
    assert.equal(viaGuardian.policy.synthetic, true);
    assert.deepEqual(viaGuardian.available, { sis: true, lms: true });
    assert.deepEqual(viaGuardian.boundary, integrationBoundary);
    assert.ok(viaGuardian.boundary.length >= 5);
    assert.ok(viaGuardian.boundary.every(line => typeof line === 'string' && line.length > 0));
    assert.deepEqual(await get(w.teacher, statusPath(w.schoolId)), viaGuardian, 'the policy view is identity-independent inside a school');
    await world(ids.schoolB);
    denied(await http(statusPath(ids.schoolB), { session: w.teacher }), 404, [],
      'a school A member cannot read the school B status');
  });

  test('SIS roster is class-teacher scoped, includes the active flag and never carries guardian data', async () => {
    const w = await world();
    const roster = await get(w.teacher, rosterPath(w.schoolId, w.classId));
    assert.deepEqual(Object.keys(roster).sort(), ['adapterVersion', 'classId', 'className', 'generatedAt', 'schoolId', 'students']);
    assert.equal(roster.adapterVersion, integrationAdapterVersions.sis);
    assert.equal(roster.schoolId, w.schoolId);
    assert.equal(roster.classId, w.classId);
    assert.equal(typeof roster.className, 'string');
    assert.ok(roster.className.length > 0);
    assert.ok(Number.isFinite(Date.parse(roster.generatedAt)));
    assert.equal(roster.students.length, 2, 'only the requested class, including the inactive student');
    assert.deepEqual(roster.students.map(row => row.studentId).sort(), [w.student1, w.student2].sort());
    for (const student of roster.students) {
      assert.deepEqual(Object.keys(student).sort(), ['active', 'name', 'studentId']);
    }
    assert.equal(roster.students.find(row => row.studentId === w.student1).active, true);
    assert.equal(roster.students.find(row => row.studentId === w.student2).active, false);
    assert.ok(!roster.students.some(row => row.studentId === w.otherStudent), 'another class never appears');
    const text = JSON.stringify(roster).toLowerCase();
    for (const forbidden of ['guardian', 'contact', 'phone', 'email', 'health', '地址', '监护人', '联系方式', '健康']) {
      assert.ok(!text.includes(forbidden), `roster must not contain ${forbidden}`);
    }
    assert.ok(!JSON.stringify(roster).includes(w.guardian.user.displayName), 'guardian names stay outside the adapter');

    denied(await http(rosterPath(w.schoolId, w.classId), { session: w.otherTeacher }), 404, [], 'a non-teacher of the class sees nothing');
    denied(await http(rosterPath(w.schoolId, w.classId), { session: w.guardian }), 404, [], 'guardians never receive the class roster');
    denied(await http(rosterPath(w.schoolId, w.otherClassId), { session: w.teacher }), 404, [], 'a teacher cannot read a class they do not teach');
    denied(await http(rosterPath(ids.schoolB, w.classId), { session: w.teacher }), 404, [], 'cross-school status is invisible');
    const other = await world(ids.schoolB);
    denied(await http(rosterPath(w.schoolId, other.classId), { session: w.teacher }), 404, [], 'a class id from another school is invisible');
    denied(await http(rosterPath(w.schoolId, key()), { session: w.teacher }), 404, [], 'an unknown class id is uniformly invisible');
    denied(await http(`${integrations(w.schoolId)}/sis/roster`, { session: w.teacher }), 400, [], 'classId is required');
    denied(await http(`${integrations(w.schoolId)}/sis/roster?classId=not-a-uuid`, { session: w.teacher }), 400);
  });

  test('LMS feed returns published metadata only, bounded to 60 days with ordered dates', async () => {
    const w = await world();
    const bodyText = secret('正文绝不进入适配响应');
    const published = await createAssignment(w, assignmentBody(w, { body: bodyText }));
    const withdrawn = await createAssignment(w, assignmentBody(w, { title: secret('已撤回作业') }));
    await withdrawAssignment(w, withdrawn);
    const foreign = await createAssignment(w, assignmentBody(w, { classId: w.otherClassId }), w.otherTeacher);

    const feed = await get(w.teacher, feedPath(w.schoolId, w.classId, '2026-11-01', '2026-11-30'));
    assert.deepEqual(Object.keys(feed).sort(), ['adapterVersion', 'assignments', 'classId', 'from', 'generatedAt', 'schoolId', 'to']);
    assert.equal(feed.adapterVersion, integrationAdapterVersions.lms);
    assert.equal(feed.schoolId, w.schoolId);
    assert.equal(feed.classId, w.classId);
    assert.equal(feed.from, '2026-11-01');
    assert.equal(feed.to, '2026-11-30');
    assert.ok(Number.isFinite(Date.parse(feed.generatedAt)));
    assert.deepEqual(feed.assignments.map(item => item.assignmentId), [published.id], 'withdrawn and other-class work never appear');
    const item = feed.assignments[0];
    assert.deepEqual(Object.keys(item).sort(),
      ['assignmentId', 'classId', 'dueFrom', 'dueTo', 'minutesMax', 'minutesMin', 'status', 'subject', 'title']);
    assert.equal(item.classId, w.classId);
    assert.equal(item.subject, published.subject);
    assert.equal(item.title, published.title);
    assert.equal(item.status, 'published');
    assert.equal(item.dueFrom, published.dueFrom);
    assert.equal(item.dueTo, published.dueTo);
    assert.equal(item.minutesMin, published.minutesMin);
    assert.equal(item.minutesMax, published.minutesMax);
    const text = JSON.stringify(feed);
    assert.ok(!text.includes(bodyText), 'homework body text never leaves the adapter');
    for (const id of [w.student1, w.student2, w.otherStudent]) assert.ok(!text.includes(id), 'student identifiers never travel with the feed');
    for (const forbidden of ['score', 'feedback', 'body', 'studentName', 'guardian']) {
      assert.ok(!text.toLowerCase().includes(forbidden), `feed must not contain ${forbidden}`);
    }

    const exact = await get(w.teacher, feedPath(w.schoolId, w.classId, '2026-10-15', '2026-12-13'));
    assert.ok(exact.assignments.some(entry => entry.assignmentId === published.id),
      'an inclusive 60-day window is accepted');
    denied(await http(feedPath(w.schoolId, w.classId, '2026-10-14', '2026-12-13'), { session: w.teacher }), 400, [],
      'a 61-day window is rejected');
    denied(await http(feedPath(w.schoolId, w.classId, '2026-11-20', '2026-11-10'), { session: w.teacher }), 400, [],
      'from must not be after to');
    denied(await http(feedPath(w.schoolId, w.classId, '2026-02-30', '2026-03-01'), { session: w.teacher }), 400, [],
      'impossible calendar dates are rejected');
    denied(await http(`${integrations(w.schoolId)}/lms/assignments?classId=${w.classId}&from=2026-11-01`, { session: w.teacher }), 400);
    denied(await http(feedPath(w.schoolId, w.classId, '2026-11-01', '2026-11-30'), { session: w.otherTeacher }), 404);
    denied(await http(feedPath(w.schoolId, w.classId, '2026-11-01', '2026-11-30'), { session: w.guardian }), 404);
    denied(await http(feedPath(ids.schoolB, w.classId, '2026-11-01', '2026-11-30'), { session: w.teacher }), 404);
    const other = await world(ids.schoolB);
    denied(await http(feedPath(w.schoolId, other.classId, '2026-11-01', '2026-11-30'), { session: w.teacher }), 404);
    assert.equal(foreign.id.length > 0, true);
  });

  test('adapter reads create no audit, outbox or idempotency rows', async () => {
    const w = await world();
    const created = await createAssignment(w, assignmentBody(w));
    const before = await effects(w.schoolId);
    await get(w.guardian, statusPath(w.schoolId));
    await get(w.teacher, rosterPath(w.schoolId, w.classId));
    await get(w.teacher, feedPath(w.schoolId, w.classId, '2026-11-01', '2026-11-30'));
    await http(rosterPath(w.schoolId, w.classId), { session: w.guardian });
    assert.deepEqual(await effects(w.schoolId), before, 'GET-only adapters leave no write-side trace');
    assert.equal(created.status, 'published');
    assert.equal(integrationLimits.maxWindowDays, 60);
  });
});