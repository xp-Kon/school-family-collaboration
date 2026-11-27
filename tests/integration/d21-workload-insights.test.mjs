import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { after, describe, test } from 'node:test';
import { workloadInsightsPolicy } from '../../dist/packages/contracts/src/workloadInsights.js';
import { ids, key, school, http, denied, get, post, database, login, closeResources } from './d3-helpers.mjs';

// Independent acceptance for FR-15 workload insight aggregates and the IN-05
// rule sandbox. Every actor, class, student and link below is NEW in the
// runner's temporary cluster; the D1-D3 seed world is never repaired.
const insightsPath = (s, windowDays = 7) => `${school(s)}/workload-insights?windowDays=${windowDays}`;
const budgetPath = (s, classId) => `${school(s)}/workload-budgets/${classId}`;
const conflictsPath = s => `${school(s)}/workload-conflicts`;
const confirmPath = (s, id) => `${conflictsPath(s)}/${id}/confirm`;
const sandboxPath = s => `${school(s)}/admin/rules/sandbox`;
const assignmentsPath = s => `${school(s)}/homework-assignments`;
const secret = label => `合成WI-${label}-${key()}`;
const sha = value => createHash('sha256').update(value).digest('hex');
const request = (session, path, body, extra = {}) => http(path, { session, method: 'POST', body, ...extra });
const schoolDay = (offset = 0) => new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
}).format(new Date(Date.now() + offset * 86_400_000));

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
    const classId = key(), className = secret('班级');
    const smallClassId = key(), smallClassName = secret('小班');
    await client.query('INSERT INTO core.classes(school_id,id,name) VALUES ($1,$2,$3)', [schoolId, classId, className]);
    await client.query('INSERT INTO core.classes(school_id,id,name) VALUES ($1,$2,$3)', [schoolId, smallClassId, smallClassName]);
    async function actor(role) {
      const id = key(), displayName = secret(role), token = randomBytes(32).toString('hex');
      const csrfToken = createHmac('sha256', token).update('stsf:csrf:v1').digest('hex');
      await client.query('INSERT INTO auth.accounts(id,actor_key,display_name) VALUES ($1,$2,$3)', [id, `wi-${id}`, displayName]);
      await client.query("INSERT INTO core.memberships(school_id,id,user_id,display_name,role,valid_from) VALUES ($1,$2,$2,$3,$4,now()-interval '1 day')", [schoolId, id, displayName, role]);
      await client.query("INSERT INTO auth.sessions(token_hash,account_id,csrf_hash,expires_at) VALUES ($1,$2,$3,now()+interval '2 hours')", [sha(token), id, sha(csrfToken)]);
      return { user: { id, displayName }, csrfToken, cookie: `stsf_session=${token}` };
    }
    const teacherA = await actor('teacher');
    const teacherB = await actor('teacher');
    const guardian = await actor('guardian');
    for (const teacher of [teacherA, teacherB]) {
      await client.query("INSERT INTO core.teaching_assignments(school_id,teacher_id,class_id,valid_from) VALUES ($1,$2,$3,now()-interval '1 day')",
        [schoolId, teacher.user.id, classId]);
    }
    // The small class is visible to the first teacher, so it is suppressed
    // rather than hidden: a count, never a name.
    await client.query("INSERT INTO core.teaching_assignments(school_id,teacher_id,class_id,valid_from) VALUES ($1,$2,$3,now()-interval '1 day')",
      [schoolId, teacherA.user.id, smallClassId]);
    let guardianStudentId = null;
    for (let index = 0; index < 5; index += 1) {
      const studentId = key();
      await client.query('INSERT INTO core.students(school_id,id,class_id,name) VALUES ($1,$2,$3,$4)',
        [schoolId, studentId, classId, secret(`学生${index}`)]);
      if (index === 0) guardianStudentId = studentId;
    }
    // A class below the cohort threshold: it must only contribute a count.
    for (let index = 0; index < 3; index += 1) {
      await client.query('INSERT INTO core.students(school_id,id,class_id,name) VALUES ($1,$2,$3,$4)',
        [schoolId, key(), smallClassId, secret(`小班学生${index}`)]);
    }
    await client.query("INSERT INTO core.guardian_links(school_id,id,guardian_id,student_id,verified,valid_from) VALUES ($1,$2,$3,$4,true,now()-interval '1 day')",
      [schoolId, key(), guardian.user.id, guardianStudentId]);
    return { schoolId, classId, className, smallClassId, smallClassName, teacherA, teacherB, guardian };
  });
}

const publish = (w, subject) => post(w.teacherA, assignmentsPath(w.schoolId), {
  classId: w.classId, subject, title: secret('作业'),
  dueFrom: schoolDay(0), dueTo: schoolDay(1), minutesMin: 300, minutesMax: 300,
});

describe('D21 workload insights, budget, double review and rule sandbox', { concurrency: false }, () => {
  after(closeResources);

  test('aggregates, budgets, double-reviewed conflicts and a non-applied sandbox', async () => {
    const w = await world();
    const first = await publish(w, '数学');
    const second = await publish(w, '语文');
    assert.equal(first.status, 'published');
    assert.equal(second.status, 'published');

    // A budget is created at version 0, bumped at the expected version, and a
    // same-body replay with the same idempotency key is a no-op.
    const budgetKey = key();
    const created = await http(budgetPath(w.schoolId, w.classId), {
      session: w.teacherA, method: 'PUT', body: { expectedVersion: 0, weeklyMinutes: 300 }, idempotencyKey: budgetKey,
    });
    assert.equal(created.status, 200, JSON.stringify(created.data));
    assert.equal(created.data.version, 1);
    assert.equal(created.data.weeklyMinutes, 300);
    assert.equal(created.data.referenceOnly, true);
    assert.equal(created.data.className, w.className);
    const replay = await http(budgetPath(w.schoolId, w.classId), {
      session: w.teacherA, method: 'PUT', body: { expectedVersion: 0, weeklyMinutes: 300 }, idempotencyKey: budgetKey,
    });
    assert.equal(replay.status, 200);
    assert.equal(replay.data.version, 1, 'the same idempotency key replays without a new version');

    const updated = await http(budgetPath(w.schoolId, w.classId), {
      session: w.teacherA, method: 'PUT', body: { expectedVersion: 1, weeklyMinutes: 400 },
    });
    assert.equal(updated.status, 200, JSON.stringify(updated.data));
    assert.equal(updated.data.version, 2);
    assert.equal(updated.data.weeklyMinutes, 400);
    denied(await http(budgetPath(w.schoolId, w.classId), {
      session: w.teacherA, method: 'PUT', body: { expectedVersion: 1, weeklyMinutes: 450 },
    }), 409);
    denied(await http(budgetPath(w.schoolId, w.classId), {
      session: w.guardian, method: 'PUT', body: { expectedVersion: 2, weeklyMinutes: 450 },
    }), 404);

    // Opening uses the first teacher; that same teacher can never confirm.
    const opened = await post(w.teacherA, conflictsPath(w.schoolId), {
      classId: w.classId, conflictDate: schoolDay(0), note: secret('冲突说明'),
    });
    assert.equal(opened.state, 'open');
    assert.equal(opened.version, 1);
    assert.equal(opened.canConfirm, false);
    assert.equal(opened.doubleReviewRequired, true);
    denied(await request(w.teacherA, confirmPath(w.schoolId, opened.id), { expectedVersion: opened.version }), [400, 409]);
    const confirmed = await post(w.teacherB, confirmPath(w.schoolId, opened.id), { expectedVersion: opened.version });
    assert.equal(confirmed.state, 'confirmed');
    assert.equal(confirmed.version, 2);
    assert.equal(confirmed.confirmedBy, w.teacherB.user.id);
    assert.ok(confirmed.confirmedAt);
    denied(await request(w.teacherB, confirmPath(w.schoolId, opened.id), { expectedVersion: confirmed.version }), 409);

    const insights = await get(w.teacherA, insightsPath(w.schoolId, 7));
    assert.equal(insights.policyVersion, workloadInsightsPolicy.version);
    assert.equal(insights.thresholdMinutes, 120);
    const visible = insights.classes.find(entry => entry.classId === w.classId);
    assert.ok(visible, 'the class with five students stays visible');
    assert.equal(visible.studentCount, 5);
    assert.equal(visible.assignmentCount, 2);
    assert.equal(visible.subjectCount, 2);
    assert.equal(visible.conflictDayCount, 2, 'both due days exceed the threshold on the lower bound');
    assert.ok(visible.minutesMinAvgPerDay > 0 && visible.minutesMaxAvgPerDay >= visible.minutesMinAvgPerDay);
    assert.ok(insights.suppressedClassCount >= 1, 'the small class is suppressed into a count');
    assert.ok(!JSON.stringify(insights).includes(w.smallClassName), 'a suppressed class name never appears');
    assert.equal(insights.conflictGraph.thresholdMinutes, 120);
    assert.ok(insights.conflictGraph.edges.length >= 1);
    assert.ok(insights.conflictGraph.edges.every(edge => edge.minutesMin > 120));
    assert.ok(insights.conflictGraph.classes.some(item => item.classId === w.classId));
    assert.equal(insights.budgets.find(entry => entry.classId === w.classId).weeklyMinutes, 400);
    assert.equal(insights.reviews.find(entry => entry.id === opened.id).state, 'confirmed');
    assert.ok(insights.notices.budget.includes('协商参考'));

    denied(await http(insightsPath(w.schoolId, 7), { session: w.guardian }), 404);

    // Cross-school invisibility via the seeded teacher-b session.
    const crossSchool = await login('teacher-b');
    denied(await http(insightsPath(w.schoolId, 7), { session: crossSchool }), 404);
    denied(await http(insightsPath(ids.schoolB, 7), { session: w.teacherA }), 404);

    // Sandbox: low threshold finds affected class-days but writes nothing.
    const versionsBefore = await database('admin').query(
      'SELECT id,version FROM core.homework_assignments WHERE school_id=$1 AND class_id=$2 ORDER BY id', [w.schoolId, w.classId]);
    const reviewsBefore = await database('admin').query(
      'SELECT count(*)::int AS count FROM core.workload_conflict_reviews WHERE school_id=$1 AND class_id=$2', [w.schoolId, w.classId]);
    const simulated = await post(w.teacherA, sandboxPath(w.schoolId), { thresholdMinutes: 30, windowDays: 7 });
    assert.equal(simulated.simulated, true);
    assert.equal(simulated.applied, false);
    assert.ok(simulated.affectedClassDays >= 2);
    assert.ok(simulated.classesAffected >= 1);
    assert.ok(simulated.sample.length >= 1 && simulated.sample.length <= 10);
    const sampleRow = simulated.sample.find(row => row.classId === w.classId);
    assert.ok(sampleRow, 'the published homework appears in the simulated sample');
    assert.ok(sampleRow.minutesMin >= 30);
    assert.equal(simulated.notice, workloadInsightsPolicy.sandboxNotice);
    const versionsAfter = await database('admin').query(
      'SELECT id,version FROM core.homework_assignments WHERE school_id=$1 AND class_id=$2 ORDER BY id', [w.schoolId, w.classId]);
    const reviewsAfter = await database('admin').query(
      'SELECT count(*)::int AS count FROM core.workload_conflict_reviews WHERE school_id=$1 AND class_id=$2', [w.schoolId, w.classId]);
    assert.deepEqual(versionsAfter.rows, versionsBefore.rows, 'the sandbox never rewrites assignments');
    assert.equal(reviewsAfter.rows[0].count, reviewsBefore.rows[0].count, 'the sandbox opens no review');
    denied(await request(w.guardian, sandboxPath(w.schoolId), { thresholdMinutes: 30, windowDays: 7 }), 404);
    denied(await request(w.teacherA, sandboxPath(w.schoolId), { thresholdMinutes: 5, windowDays: 7 }), 400);
  });
});