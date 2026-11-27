import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import {
  ids, key, school, leaves, attendance, coreTables, http, status, denied, login, get, post,
  leaveInput, observation, pending, decide, database, scoped, quote, columns, rows, count,
  workerOnce, drain, advanceTargetBackoff, auditFailure, closeResources,
} from './d3-helpers.mjs';

// Independent contract acceptance. D1/D2 ran first and revoked guardian-a2.
// Never restore that relationship. Only the explicitly labelled AT-08 test races.
// Dates, 72h/720h authority, and 50 clients are synthetic parameters, not school rules.
describe('D3 independent UC-02 / AT-08 / AT-10 acceptance', { concurrency: false }, () => {
  let teacher, extended, otherTeacher, guardian, otherGuardian;
  before(async () => {
    teacher = await login('teacher-a');
    extended = await login('teacher-a2');
    otherTeacher = await login('teacher-b');
    guardian = await login('guardian-a');
    otherGuardian = await login('guardian-b');
    assert.equal(extended.user.id, '40000000-0000-4000-8000-000000000006');
  });
  after(closeResources);

  test('synthetic policy is versioned, tenant scoped, and explicit about both approval tiers', async () => {
    const policy = await get(guardian, `${school(ids.schoolA)}/leave-policy`);
    assert.equal(policy.version, 'synthetic-leave-v1');
    assert.equal(policy.synthetic, true);
    assert.equal(policy.timezone, 'Asia/Shanghai');
    assert.equal(Date.parse(policy.termStartsAt), Date.parse('2026-09-01T00:00:00+08:00'));
    assert.equal(Date.parse(policy.termEndsAt), Date.parse('2027-02-01T00:00:00+08:00'));
    assert.equal(policy.standardMaxHours, 72);
    assert.equal(policy.extendedMaxHours, 720);
    assert.ok(policy.explanation.length > 0);
    assert.equal(policy.approvers.find(actor => actor.userId === teacher.user.id)?.tier, 'standard');
    assert.equal(policy.approvers.find(actor => actor.userId === extended.user.id)?.tier, 'extended');
    denied(await http(`${school(ids.schoolB)}/leave-policy`, { session: teacher }), 404);
    denied(await http(`${school(ids.schoolA)}/leave-policy`), 401);
  });

  test('every D3 write rejects missing authentication, Origin, CSRF and idempotency without mutation', async () => {
    const draft = await post(guardian, leaves(ids.schoolA), leaveInput(ids.studentA, '2026-09-03'));
    const waiting = await pending(guardian, ids.schoolA, leaveInput(ids.studentA, '2026-09-04'));
    const record = await post(teacher, attendance(ids.schoolA), observation(ids.studentA, '2026-09-03'));
    const operations = [
      [guardian, leaves(ids.schoolA), leaveInput(ids.studentA, '2026-09-05')],
      [guardian, `${leaves(ids.schoolA, draft.id)}/submit`, { expectedVersion: draft.version }],
      [guardian, `${leaves(ids.schoolA, waiting.id)}/withdraw`, { expectedVersion: waiting.version }],
      [teacher, `${leaves(ids.schoolA, waiting.id)}/decisions`, { expectedVersion: waiting.version, action: 'approve', note: '合成审批' }],
      [teacher, attendance(ids.schoolA), observation(ids.studentA, '2026-09-05')],
      [teacher, `${attendance(ids.schoolA, record.id)}/events`, { expectedVersion: record.version, kind: 'arrived', occurredAt: '2026-09-03T09:00:00+08:00', source: '合成来源', note: '补充观察' }],
      [teacher, `${school(ids.schoolA)}/attendance-corrections`, { attendanceId: record.id, expectedVersion: record.version, kind: 'missing_record', reason: '合成核实', evidence: '合成依据' }],
    ];
    const before = [await count(guardian, ids.schoolA, 'leave_requests'), await count(teacher, ids.schoolA, 'attendance_records')];
    for (const [session, path, body] of operations) {
      denied(await http(path, { method: 'POST', body }), 401);
      for (const override of [{ origin: null }, { origin: 'null' }, { origin: 'https://attacker.invalid' }, { csrf: null }, { csrf: 'invalid' }, { csrf: otherGuardian.csrfToken }]) {
        denied(await http(path, { session, method: 'POST', body, ...override }), 403);
      }
      denied(await http(path, { session, method: 'POST', body, idempotencyKey: null }), 400);
      if ('expectedVersion' in body) {
        for (const expectedVersion of [0, -1, 1.5, '1', null, Number.MAX_SAFE_INTEGER + 1]) {
          denied(await http(path, { session, method: 'POST', body: { ...body, expectedVersion } }), 400);
        }
        denied(await http(path, { session, method: 'POST', body: { ...body, expectedVersion: body.expectedVersion + 1 } }), 409);
      }
    }
    assert.deepEqual([await count(guardian, ids.schoolA, 'leave_requests'), await count(teacher, ids.schoolA, 'attendance_records')], before);
    assert.equal((await get(guardian, leaves(ids.schoolA, draft.id))).version, draft.version);
    assert.equal((await get(guardian, leaves(ids.schoolA, waiting.id))).status, 'pending');
    assert.deepEqual(await get(teacher, attendance(ids.schoolA, record.id)), record);
  });

  test('draft → pending → decision is idempotent, private, versioned, and creates zero attendance', async () => {
    const body = leaveInput(ids.studentA);
    const createKey = key();
    const before = await count(guardian, ids.schoolA, 'leave_requests');
    const draft = await post(guardian, leaves(ids.schoolA), body, createKey);
    assert.equal(draft.status, 'draft');
    assert.equal(draft.reason, body.reason);
    assert.equal(draft.category, 'personal');
    assert.equal(draft.policyVersion, 'synthetic-leave-v1');
    assert.equal(draft.delivery.status, 'not_requested');
    assert.equal(await count(guardian, ids.schoolA, 'outbox', draft.id, 'worker'), 1, 'draft creation persists its business event without requesting delivery');
    assert.equal((await post(guardian, leaves(ids.schoolA), body, createKey)).id, draft.id);
    assert.equal(await count(guardian, ids.schoolA, 'leave_requests'), before + 1);
    denied(await http(leaves(ids.schoolA), { session: guardian, method: 'POST', body: { ...body, reason: 'changed' }, idempotencyKey: createKey }), 409);
    denied(await http(leaves(ids.schoolA, draft.id), { session: teacher }), 404, [body.reason]);
    assert.deepEqual(await rows(teacher, ids.schoolA, 'leave_requests', draft.id), [], 'teacher SQL cannot inspect unpublished drafts');
    assert.ok(!(await get(teacher, `${leaves(ids.schoolA)}?limit=50`)).items.some(item => item.id === draft.id));
    const submitKey = key();
    const submitBody = { expectedVersion: draft.version };
    const waiting = await post(guardian, `${leaves(ids.schoolA, draft.id)}/submit`, submitBody, submitKey);
    assert.equal(waiting.status, 'pending');
    assert.equal(waiting.version, draft.version + 1);
    assert.ok(waiting.submittedAt);
    assert.equal(waiting.delivery.status, 'queued');
    assert.equal((await post(guardian, `${leaves(ids.schoolA, draft.id)}/submit`, submitBody, submitKey)).id, draft.id);
    denied(await http(`${leaves(ids.schoolA, draft.id)}/submit`, { session: guardian, method: 'POST', body: { expectedVersion: waiting.version }, idempotencyKey: submitKey }), 409);
    for (const actor of [teacher, extended]) {
      const visible = await get(actor, leaves(ids.schoolA, draft.id));
      assert.equal(visible.reason, null);
      assert.equal(visible.category, null);
      assert.equal(visible.canDecide, true);
      assert.ok(!JSON.stringify(visible).includes(body.reason));
      await scoped(actor, ids.schoolA, async client => {
        assert.deepEqual((await client.query('SELECT * FROM core.leave_private_details')).rows, [], 'SQL RLS, not just response projection, hides all guardian reasons');
      });
      for (const table of ['leave_requests', 'leave_history', 'leave_deliveries']) {
        assert.ok(!JSON.stringify(await rows(actor, ids.schoolA, table, draft.id)).includes(body.reason), `${table} must not duplicate private text into teacher-visible storage`);
      }
    }
    assert.equal(await count(guardian, ids.schoolA, 'leave_private_details', draft.id), 1, 'positive SQL control: applicant can read their private row');
    const attendanceBefore = await rows(teacher, ids.schoolA, 'attendance_records');
    const decisionKey = key();
    const decisionBody = { expectedVersion: waiting.version, action: 'approve', note: `合成中性审批-${key()}` };
    const path = `${leaves(ids.schoolA, draft.id)}/decisions`;
    denied(await http(path, { session: guardian, method: 'POST', body: decisionBody }), [403, 404]);
    const approved = await post(teacher, path, decisionBody, decisionKey);
    assert.equal(approved.status, 'approved');
    assert.equal(approved.version, waiting.version + 1);
    assert.equal(approved.decidedBy, teacher.user.id);
    assert.ok(approved.decidedAt);
    const history = await rows(teacher, ids.schoolA, 'leave_history', draft.id);
    assert.equal((await post(teacher, path, decisionBody, decisionKey)).id, draft.id);
    assert.deepEqual(await rows(teacher, ids.schoolA, 'leave_history', draft.id), history);
    denied(await http(path, { session: teacher, method: 'POST', body: { ...decisionBody, action: 'reject' }, idempotencyKey: decisionKey }), 409);
    denied(await http(path, { session: extended, method: 'POST', body: decisionBody }), 409);
    denied(await http(path, { session: teacher, method: 'POST', body: { ...decisionBody, expectedVersion: approved.version } }), 409);
    assert.deepEqual(await rows(teacher, ids.schoolA, 'attendance_records'), attendanceBefore, 'approval never manufactures attendance');
    // Approved cancellation is a NEW, legal action, not another winner of AT-08.
    const withdrawPath = `${leaves(ids.schoolA, draft.id)}/withdraw`;
    const withdrawKey = key();
    const withdrawBody = { expectedVersion: approved.version };
    const canceled = await post(guardian, withdrawPath, withdrawBody, withdrawKey);
    assert.equal(canceled.status, 'withdrawn');
    assert.equal((await post(guardian, withdrawPath, withdrawBody, withdrawKey)).id, draft.id);
    denied(await http(withdrawPath, { session: guardian, method: 'POST', body: { expectedVersion: canceled.version }, idempotencyKey: withdrawKey }), 409);
    denied(await http(withdrawPath, { session: guardian, method: 'POST', body: withdrawBody }), 409);
    assert.equal(canceled.decidedBy, teacher.user.id);
    assert.equal(canceled.decidedAt, approved.decidedAt);
    assert.equal(await count(teacher, ids.schoolA, 'leave_history', draft.id), history.length + 1);
  });

  test('ISO offsets, real dates, ordering, term limits, bounded strings and strict versions are enforced', async () => {
    const before = await count(guardian, ids.schoolA, 'leave_requests');
    for (const override of [
      { startsAt: '2026-11-18T08:00:00' }, { startsAt: '2026-11-18' },
      { startsAt: '2026-11-31T08:00:00+08:00', endsAt: '2026-12-02T08:00:00+08:00' },
      { startsAt: '2027-02-29T08:00:00+08:00', endsAt: '2027-03-01T08:00:00+08:00' },
      { endsAt: '2026-11-18T08:00:00+08:00' }, { endsAt: '2026-11-18T07:00:00+08:00' },
      { startsAt: '2026-08-31T23:00:00+08:00', endsAt: '2026-09-01T01:00:00+08:00' },
      { startsAt: '2027-01-31T23:00:00+08:00', endsAt: '2027-02-01T01:00:00+08:00' },
      { startsAt: '2026-10-01T00:00:00+08:00', endsAt: '2026-10-31T00:00:01+08:00' },
      { studentId: 'bad-uuid' }, { reason: '' }, { reason: 'x'.repeat(60_001) },
      { category: 'diagnosis' }, { status: 'approved' }, { version: 99 }, { schoolId: ids.schoolB },
    ]) denied(await http(leaves(ids.schoolA), { session: guardian, method: 'POST', body: leaveInput(ids.studentA, '2026-11-18', override) }), 400);
    assert.equal(await count(guardian, ids.schoolA, 'leave_requests'), before);
    for (const interval of [
      { startsAt: '2027-01-31T23:00:00+08:00', endsAt: '2027-02-01T01:00:00+08:00' },
      { startsAt: '2026-10-01T00:00:00+08:00', endsAt: '2026-10-31T00:00:01+08:00' },
    ]) {
      const error = denied(await http(leaves(ids.schoolA), { session: guardian, method: 'POST', body: leaveInput(ids.studentA, '2026-11-18', interval) }), 400);
      assert.match(error.message, /联系|人工|manual|contact/i, 'unsupported policy intervals offer manual-contact guidance');
    }
    const draft = await post(guardian, leaves(ids.schoolA), leaveInput(ids.studentA, '2026-09-06'));
    for (const expectedVersion of [0, -1, 1.2, '1', null, Number.MAX_SAFE_INTEGER + 1]) {
      denied(await http(`${leaves(ids.schoolA, draft.id)}/submit`, { session: guardian, method: 'POST', body: { expectedVersion } }), 400);
    }
    denied(await http(`${leaves(ids.schoolA, draft.id)}/submit`, { session: guardian, method: 'POST', body: { expectedVersion: draft.version + 1 } }), 409);
    const crossDay = await pending(guardian, ids.schoolA, leaveInput(ids.studentA, '2026-11-22', { endsAt: '2026-11-24T08:00:00+08:00' }));
    assert.equal(crossDay.reviewTier, 'standard');
    assert.equal((await decide(teacher, crossDay)).status, 'approved');
    const boundary = await pending(guardian, ids.schoolA, leaveInput(ids.studentA2, '2026-12-01', { endsAt: '2026-12-04T08:00:00+08:00' }));
    assert.equal(boundary.reviewTier, 'standard');
    assert.equal((await decide(teacher, boundary)).status, 'approved');
    const long = await pending(guardian, ids.schoolA, leaveInput(ids.studentA, '2026-12-02', { endsAt: '2026-12-06T08:00:00+08:00' }));
    assert.equal(long.reviewTier, 'extended');
    assert.equal((await get(teacher, leaves(ids.schoolA, long.id))).canDecide, false);
    denied(await http(`${leaves(ids.schoolA, long.id)}/decisions`, { session: teacher, method: 'POST', body: { expectedVersion: long.version, action: 'approve', note: '无长假审批权限' } }), 403);
    assert.equal((await decide(extended, long)).status, 'approved');
    const maximum = await post(guardian, leaves(ids.schoolA), leaveInput(ids.studentA2, '2026-10-01', { endsAt: '2026-10-31T08:00:00+08:00' }));
    assert.equal(maximum.reviewTier, 'extended');
  });

  test('school, class, role and cursor boundaries hide objects and counts before pagination', async () => {
    const b1 = await pending(otherGuardian, ids.schoolB, leaveInput(ids.studentB, '2026-11-18'));
    await pending(otherGuardian, ids.schoolB, leaveInput(ids.studentB, '2026-11-19'));
    const bRecord = await post(otherTeacher, attendance(ids.schoolB), observation(ids.studentB, '2026-11-18'));
    await post(otherTeacher, attendance(ids.schoolB), observation(ids.studentB, '2026-11-19'));
    for (const actor of [teacher, extended, guardian]) {
      for (const path of [leaves(ids.schoolB), leaves(ids.schoolB, b1.id), leaves(ids.schoolA, b1.id), attendance(ids.schoolB), attendance(ids.schoolA, bRecord.id), `${school(ids.schoolB)}/attendance-summary?classId=${ids.classB}&date=2026-11-18`]) {
        denied(await http(path, { session: actor }), 404, [b1.reason, bRecord.source, bRecord.note].filter(Boolean));
      }
    }
    for (const studentId of [ids.studentB, ids.studentAOther]) {
      denied(await http(leaves(ids.schoolA), { session: guardian, method: 'POST', body: leaveInput(studentId) }), [403, 404]);
      denied(await http(attendance(ids.schoolA), { session: teacher, method: 'POST', body: observation(studentId) }), [403, 404]);
    }
    denied(await http(leaves(ids.schoolA), { session: teacher, method: 'POST', body: leaveInput(ids.studentA) }), [403, 404]);
    denied(await http(attendance(ids.schoolA), { session: guardian, method: 'POST', body: observation(ids.studentA) }), [403, 404]);
    denied(await http(`${school(ids.schoolA)}/attendance-summary?classId=${ids.classA}&date=2026-11-18`, { session: guardian }), [403, 404]);
    for (const classId of [ids.classAOther, ids.classB]) {
      for (const endpoint of ['attendance', 'attendance-summary']) denied(await http(`${school(ids.schoolA)}/${endpoint}?classId=${classId}&date=2026-11-18`, { session: teacher }), 404);
    }
    // The class filter is a capability check: an existing but untaught class is
    // invisible even when it holds no rows, and a guardian keeps the class of
    // their own linked student (no teaching relation required for that branch).
    const untaught = key();
    await database('admin').query('INSERT INTO core.classes(school_id,id,name) VALUES ($1,$2,$3)',
      [ids.schoolA, untaught, `合成未授课班级-${key()}`]);
    denied(await http(`${school(ids.schoolA)}/attendance?classId=${untaught}`, { session: teacher }), 404, [],
      'a teacher may only filter by a class they currently teach');
    const guardianFiltered = await get(guardian, `${attendance(ids.schoolA)}?classId=${ids.classA}`);
    assert.ok(guardianFiltered.items.every(item => item.classId === ids.classA), 'a guardian keeps filtering by their own child\'s class');
    for (const endpoint of ['leave-requests', 'attendance']) {
      const bPath = `${school(ids.schoolB)}/${endpoint}`;
      const aPath = `${school(ids.schoolA)}/${endpoint}`;
      const first = await get(otherTeacher, `${bPath}?limit=1`);
      assert.equal(first.items.length, 1);
      assert.ok(first.nextCursor);
      const second = await get(otherTeacher, `${bPath}?limit=1&cursor=${encodeURIComponent(first.nextCursor)}`);
      assert.equal(second.items.length, 1);
      assert.notEqual(first.items[0].id, second.items[0].id);
      denied(await http(`${aPath}?cursor=${encodeURIComponent(first.nextCursor)}`, { session: teacher }), 404);
      for (const limit of ['0', '-1', '51', '1.5', 'abc', '1e2']) denied(await http(`${aPath}?limit=${limit}`, { session: teacher }), 400);
      denied(await http(`${aPath}?cursor=invalid-cursor`, { session: teacher }), 400);
      denied(await http(`${aPath}/bad-uuid`, { session: teacher }), 400);
      assert.ok((await get(teacher, `${aPath}?limit=50`)).items.every(row => row.schoolId === ids.schoolA && row.classId === ids.classA));
    }
    for (const date of ['2026-11-31', '2026-02-29', '2026-2-01', 'not-date']) {
      for (const endpoint of ['attendance', 'attendance-summary']) denied(await http(`${school(ids.schoolA)}/${endpoint}?classId=${ids.classA}&date=${date}`, { session: teacher }), 400);
    }
    assert.deepEqual(await rows(teacher, ids.schoolA, 'leave_requests', b1.id), []);
    assert.deepEqual(await rows(teacher, ids.schoolA, 'attendance_records', bRecord.id), []);
    const bCount = await count(otherTeacher, ids.schoolB, 'attendance_records');
    const rejected = await decide(otherTeacher, b1, 'reject');
    assert.equal(rejected.status, 'rejected');
    assert.equal(rejected.version, b1.version + 1);
    assert.equal(rejected.decidedBy, otherTeacher.user.id);
    assert.equal(await count(otherTeacher, ids.schoolB, 'attendance_records'), bCount);
    denied(await http(`${leaves(ids.schoolB, b1.id)}/withdraw`, { session: otherGuardian, method: 'POST', body: { expectedVersion: rejected.version } }), 409);
  });

  test('another current guardian cannot see applicant data or bypass an invisible overlapping leave', async () => {
    // Add only NEW synthetic relationships in this isolated database, using the
    // known 001 schema. Never repair/re-enable the revoked guardian-a2 fixture.
    const admin = database('admin');
    const client = await admin.connect();
    try {
      await client.query('BEGIN');
      await client.query(`INSERT INTO core.memberships(school_id,id,user_id,display_name,role)
        VALUES ($1,$2,$3,$4,'guardian')`, [ids.schoolA, key(), otherGuardian.user.id, '合成D3第二申请人']);
      for (const studentId of [ids.studentA, ids.studentAOther]) {
        await client.query(`INSERT INTO core.guardian_links(school_id,id,guardian_id,student_id,verified)
          VALUES ($1,$2,$3,$4,true)`, [ids.schoolA, key(), otherGuardian.user.id, studentId]);
      }
      await client.query('COMMIT');
    } finally { try { await client.query('ROLLBACK'); } finally { client.release(); } }
    otherGuardian = await login('guardian-b');
    const hidden = await pending(otherGuardian, ids.schoolA, leaveInput(ids.studentA, '2026-11-26'));
    const otherClass = await pending(otherGuardian, ids.schoolA, leaveInput(ids.studentAOther, '2026-11-26'));
    for (const actor of [teacher, extended]) {
      denied(await http(leaves(ids.schoolA, otherClass.id), { session: actor }), 404);
      assert.deepEqual(await rows(actor, ids.schoolA, 'leave_requests', otherClass.id), []);
      assert.ok(!(await get(actor, `${leaves(ids.schoolA)}?limit=50`)).items.some(item => item.id === otherClass.id));
    }
    denied(await http(leaves(ids.schoolA, hidden.id), { session: guardian }), 404, [hidden.reason]);
    assert.deepEqual(await rows(guardian, ids.schoolA, 'leave_requests', hidden.id), []);
    assert.deepEqual(await rows(guardian, ids.schoolA, 'leave_private_details', hidden.id), []);
    assert.ok(!(await get(guardian, `${leaves(ids.schoolA)}?limit=50`)).items.some(item => item.id === hidden.id));
    const overlap = await post(guardian, leaves(ids.schoolA), leaveInput(ids.studentA, '2026-11-26', { startsAt: '2026-11-26T09:00:00+08:00' }));
    const path = `${leaves(ids.schoolA, overlap.id)}/submit`;
    denied(await http(path, { session: guardian, method: 'POST', body: { expectedVersion: overlap.version } }), 409, [hidden.reason, hidden.id]);
    const approved = await decide(teacher, hidden);
    const actual = await post(teacher, attendance(ids.schoolA), observation(ids.studentA, '2026-11-26'));
    assert.equal(actual.matchedLeaveId, hidden.id);
    assert.equal((await get(otherGuardian, attendance(ids.schoolA, actual.id))).matchedLeaveId, hidden.id);
    const guardianView = await get(guardian, attendance(ids.schoolA, actual.id));
    assert.equal(guardianView.matchedLeaveId, null);
    assert.ok(!JSON.stringify(guardianView).includes(hidden.id));
    await scoped(guardian, ids.schoolA, async client => {
      assert.equal((await client.query('SELECT core.matched_leave($1,$2) AS match', [ids.schoolA, actual.id])).rows[0].match, null);
    });
    denied(await http(path, { session: guardian, method: 'POST', body: { expectedVersion: overlap.version } }), 409, [hidden.reason, hidden.id]);
    assert.equal((await get(guardian, leaves(ids.schoolA, overlap.id))).status, 'draft');
    await post(otherGuardian, `${leaves(ids.schoolA, hidden.id)}/withdraw`, { expectedVersion: approved.version });
    assert.equal((await post(guardian, path, { expectedVersion: overlap.version })).status, 'pending');
    const adjacent = await pending(guardian, ids.schoolA, leaveInput(ids.studentA, '2026-11-26', { startsAt: '2026-11-26T12:00:00+08:00', endsAt: '2026-11-26T13:00:00+08:00' }));
    assert.equal(adjacent.status, 'pending', 'half-open adjacent intervals are not overlapping');
  });

  test('class transfer preserves applicant withdrawal and linked attendance without exposing the old class globally', async () => {
    const oldClass = key();
    const studentId = key();
    const className = `合成历史班级-${key()}`;
    const admin = database('admin');
    await admin.query('INSERT INTO core.classes(school_id,id,name) VALUES ($1,$2,$3)', [ids.schoolA, oldClass, className]);
    await admin.query('INSERT INTO core.teaching_assignments(school_id,teacher_id,class_id) VALUES ($1,$2,$3)', [ids.schoolA, teacher.user.id, oldClass]);
    await admin.query('INSERT INTO core.students(school_id,id,class_id,name) VALUES ($1,$2,$3,$4)', [ids.schoolA, studentId, oldClass, '合成转班学生']);
    await admin.query('INSERT INTO core.guardian_links(school_id,id,guardian_id,student_id,verified) VALUES ($1,$2,$3,$4,true)', [ids.schoolA, key(), guardian.user.id, studentId]);
    const request = await pending(guardian, ids.schoolA, leaveInput(studentId, '2026-12-24'));
    const actual = await post(teacher, attendance(ids.schoolA), observation(studentId, '2026-12-24'));
    await admin.query('UPDATE core.students SET class_id=$3 WHERE school_id=$1 AND id=$2', [ids.schoolA, studentId, ids.classAOther]);
    await scoped(guardian, ids.schoolA, async client => {
      assert.deepEqual((await client.query('SELECT * FROM core.classes WHERE school_id=$1 AND id=$2', [ids.schoolA, oldClass])).rows, []);
    });
    const retained = await get(guardian, leaves(ids.schoolA, request.id));
    assert.equal(retained.classId, oldClass);
    assert.equal(retained.className, className);
    assert.equal(retained.canWithdraw, true);
    assert.equal((await get(guardian, attendance(ids.schoolA, actual.id))).className, className);
    denied(await http(leaves(ids.schoolA, request.id), { session: teacher }), 404);
    denied(await http(attendance(ids.schoolA, actual.id), { session: teacher }), 404);
    for (const actor of [teacher, otherGuardian]) {
      await scoped(actor, ids.schoolA, async client => {
        assert.equal((await client.query('SELECT core.leave_class_name($1,$2) AS name', [ids.schoolA, request.id])).rows[0].name, null);
        assert.equal((await client.query('SELECT core.attendance_class_name($1,$2) AS name', [ids.schoolA, actual.id])).rows[0].name, null);
      });
    }
    const withdrawKey = key();
    const path = `${leaves(ids.schoolA, request.id)}/withdraw`;
    const withdrawn = await post(guardian, path, { expectedVersion: request.version }, withdrawKey);
    assert.equal(withdrawn.status, 'withdrawn');
    assert.equal(withdrawn.className, className);
    assert.equal((await post(guardian, path, { expectedVersion: request.version }, withdrawKey)).version, withdrawn.version);
    assert.equal((await get(guardian, attendance(ids.schoolA, actual.id))).kind, 'absent');
  });

  test('AT-08: 50 real concurrent clients compete with the SAME pending version; exactly one final effect', async () => {
    const request = await pending(guardian, ids.schoolA, leaveInput(ids.studentA, '2026-11-20'));
    const beforeHistory = await count(teacher, ids.schoolA, 'leave_history', request.id);
    const beforeAttendance = await count(teacher, ids.schoolA, 'attendance_records');
    // Distinct cookie sessions and idempotency keys, not 50 serial awaits or mocks.
    const clients = [];
    for (let index = 0; index < 50; index++) clients.push(await login(index % 3 === 2 ? 'guardian-a' : index % 3 === 0 ? 'teacher-a' : 'teacher-a2'));
    const requests = clients.map((session, index) => ({
      session, idempotencyKey: key(), method: 'POST',
      path: `${leaves(ids.schoolA, request.id)}/${index % 3 === 2 ? 'withdraw' : 'decisions'}`,
      body: index % 3 === 2 ? { expectedVersion: request.version } : { expectedVersion: request.version, action: index % 3 === 0 ? 'approve' : 'reject', note: '合成并发审批' },
    }));
    const results = await Promise.all(requests.map(({ path, ...options }) => http(path, options)));
    assert.equal(results.length, 50);
    const successful = results.map((result, index) => ({ result, index })).filter(({ result }) => [200, 201].includes(result.status));
    assert.equal(successful.length, 1, `expected one winner: ${results.map(result => result.status)}`);
    for (const result of results.filter(result => ![200, 201].includes(result.status))) denied(result, 409);
    const final = await get(teacher, leaves(ids.schoolA, request.id));
    assert.ok(['approved', 'rejected', 'withdrawn'].includes(final.status));
    assert.equal(final.version, request.version + 1);
    assert.equal(final.status, successful[0].result.data.status);
    assert.equal(await count(teacher, ids.schoolA, 'leave_history', request.id), beforeHistory + 1);
    const events = await rows(teacher, ids.schoolA, 'outbox', request.id, 'worker');
    assert.equal(events.filter(event => event.aggregate_version === final.version).length, 1, 'one final delivery event, not one per losing contender');
    assert.equal(await count(teacher, ids.schoolA, 'attendance_records'), beforeAttendance);
    const winner = requests[successful[0].index];
    assert.equal(status(await http(winner.path, winner)).id, request.id);
    assert.equal(await count(teacher, ids.schoolA, 'leave_history', request.id), beforeHistory + 1);
  });

  test('AT-10: actual absence creates owned verification; correction atomically updates current/history/followup/summary', async () => {
    const date = '2026-11-18';
    const body = observation(ids.studentA, date);
    const createKey = key();
    const record = await post(teacher, attendance(ids.schoolA), body, createKey);
    assert.equal(record.kind, 'absent');
    assert.equal(record.verification, 'pending');
    assert.equal(record.attendanceDate, date);
    assert.equal(record.matchedLeaveId, null, 'withdrawn leave is not an approved match');
    assert.equal(record.workItem?.status, 'open');
    assert.ok([teacher.user.id, extended.user.id].includes(record.workItem?.ownerId));
    assert.ok(record.workItem.nextAction.length > 0);
    assert.equal(record.followup?.status, 'draft');
    assert.equal(record.followup.attendanceVersion, record.version);
    assert.equal(record.history.length, 1);
    assert.equal(record.history[0].action, 'record');
    assert.equal(record.historyTruncated, false);
    assert.doesNotMatch(JSON.stringify(record), /逃学|心理问题|家庭失职|高风险/);
    for (const table of ['attendance_work_items', 'attendance_followups']) {
      const derivedId = table === 'attendance_work_items' ? record.workItem.id : record.followup.id;
      const stored = await rows(teacher, ids.schoolA, table, derivedId);
      assert.equal(stored.length, 1);
      assert.doesNotMatch(JSON.stringify(stored), /逃学|心理问题|家庭失职|高风险/, 'neutrality also applies to persisted derived drafts');
    }
    assert.equal((await post(teacher, attendance(ids.schoolA), body, createKey)).id, record.id);
    denied(await http(attendance(ids.schoolA), { session: teacher, method: 'POST', body: { ...body, note: 'changed' }, idempotencyKey: createKey }), 409);
    denied(await http(attendance(ids.schoolA), { session: extended, method: 'POST', body }), 409);
    const summaryPath = `${school(ids.schoolA)}/attendance-summary?classId=${ids.classA}&date=${date}`;
    assert.equal((await get(teacher, summaryPath)).counts.absent, 1);
    const correction = { attendanceId: record.id, expectedVersion: record.version, kind: 'missing_record', reason: `合成核实理由-${key()}`, evidence: `合成核实依据-${key()}` };
    const path = `${school(ids.schoolA)}/attendance-corrections`;
    for (const overrides of [{ reason: '' }, { evidence: '' }, { reason: undefined }, { evidence: undefined }, { expectedVersion: '1' }, { kind: 'truancy' }, { evidence: 'x'.repeat(60_001) }]) {
      denied(await http(path, { session: teacher, method: 'POST', body: { ...correction, ...overrides } }), 400);
    }
    denied(await http(path, { session: guardian, method: 'POST', body: correction }), [403, 404]);
    denied(await http(`${attendance(ids.schoolA, record.id)}/events`, { session: guardian, method: 'POST', body: { expectedVersion: record.version, kind: 'arrived', occurredAt: `${date}T09:00:00+08:00`, source: '合成', note: '无权写入' } }), [403, 404]);
    denied(await http(path, { session: otherTeacher, method: 'POST', body: correction }), 404);
    const notificationsBefore = await count(teacher, ids.schoolA, 'notifications');
    const correctionKey = key();
    const fixed = await post(extended, path, correction, correctionKey);
    assert.equal(fixed.id, record.id);
    assert.equal(fixed.kind, 'missing_record');
    assert.equal(fixed.verification, 'verified');
    assert.equal(fixed.version, record.version + 1);
    assert.equal(fixed.workItem?.id, record.workItem.id);
    assert.equal(fixed.workItem?.status, 'resolved');
    assert.equal(fixed.followup?.id, record.followup.id);
    assert.equal(fixed.followup?.status, 'invalidated');
    assert.equal(fixed.history.length, 2);
    assert.deepEqual(fixed.history.find(item => item.id === record.history[0].id), record.history[0]);
    const revision = fixed.history.find(item => item.action === 'correction');
    assert.equal(revision.reason, correction.reason);
    assert.equal(revision.evidence, correction.evidence);
    assert.equal(revision.kind, 'missing_record');
    assert.equal(fixed.occurredAt, record.occurredAt);
    assert.equal(fixed.source, record.source);
    // No worker, poll or grace period: all derived authoritative views agree on
    // the very next read, including the guardian's read-only attendance view.
    assert.deepEqual(await get(teacher, attendance(ids.schoolA, record.id)), fixed);
    const guardianView = await get(guardian, attendance(ids.schoolA, record.id));
    assert.equal(guardianView.kind, 'missing_record');
    const summary = await get(teacher, summaryPath);
    assert.equal(summary.timezone, 'Asia/Shanghai');
    assert.equal(summary.counts.absent, 0);
    assert.equal(summary.counts.missing_record, 1);
    assert.equal(summary.pending, 0);
    assert.equal(summary.total, 1);
    assert.equal((await post(extended, path, correction, correctionKey)).id, record.id);
    denied(await http(path, { session: extended, method: 'POST', body: { ...correction, reason: 'changed' }, idempotencyKey: correctionKey }), 409);
    denied(await http(path, { session: teacher, method: 'POST', body: correction }), 409);
    assert.equal(await count(teacher, ids.schoolA, 'attendance_revisions', record.id), 2);
    assert.equal(await count(teacher, ids.schoolA, 'attendance_records', record.id), 1);
    assert.equal(await count(teacher, ids.schoolA, 'notifications'), notificationsBefore, 'neutral draft does not publish an automatic notification');
  });

  test('AT-11: a teacher closes a neutral followup draft explicitly; closing is idempotent, audited and terminal', async () => {
    const date = '2026-11-23';
    const record = await post(teacher, attendance(ids.schoolA), observation(ids.studentA, date));
    assert.equal(record.followup?.status, 'draft');
    const closePath = `${attendance(ids.schoolA, record.id)}/followup-close`;
    const body = { expectedVersion: record.followup.version };
    const notificationsBefore = await count(teacher, ids.schoolA, 'notifications');
    const outboxBefore = await rows(teacher, ids.schoolA, 'outbox', record.id, 'worker');
    denied(await http(closePath, { session: guardian, method: 'POST', body }), [403, 404]);
    denied(await http(closePath, { session: otherTeacher, method: 'POST', body }), 404);
    denied(await http(closePath, { session: teacher, method: 'POST', body: { expectedVersion: record.followup.version + 1 } }), 409);
    for (const overrides of [{ expectedVersion: '1' }, { expectedVersion: 0 }, { expectedVersion: undefined }, { ...body, extra: true }]) {
      denied(await http(closePath, { session: teacher, method: 'POST', body: overrides }), 400);
    }
    assert.equal((await get(teacher, attendance(ids.schoolA, record.id))).followup?.status, 'draft', 'rejected attempts never close the draft');
    const closeKey = key();
    const closed = await post(teacher, closePath, body, closeKey);
    assert.equal(closed.id, record.id);
    assert.equal(closed.version, record.version, 'closing the draft never rewrites the authoritative attendance version');
    assert.equal(closed.followup?.id, record.followup.id);
    assert.equal(closed.followup?.status, 'closed');
    assert.equal(closed.followup?.attendanceVersion, record.version);
    assert.equal(closed.followup?.version, record.followup.version + 1);
    assert.equal(closed.history.length, 1, 'closing is not an attendance revision');
    assert.deepEqual(await post(teacher, closePath, body, closeKey), closed, 'same key and body replay the closed view');
    denied(await http(closePath, { session: teacher, method: 'POST', body: { expectedVersion: closed.followup.version }, idempotencyKey: closeKey }), 409);
    denied(await http(closePath, { session: teacher, method: 'POST', body: { expectedVersion: closed.followup.version } }), 409);
    const audit = await rows(teacher, ids.schoolA, 'audit_events', record.id);
    assert.equal(audit.filter(event => event.action === 'attendance.followup_closed').length, 1);
    assert.deepEqual(await rows(teacher, ids.schoolA, 'outbox', record.id, 'worker'), outboxBefore, 'closing enqueues no unsupported worker event');
    assert.equal(await count(teacher, ids.schoolA, 'notifications'), notificationsBefore, 'closing never sends a message');
    const correctionPath = `${school(ids.schoolA)}/attendance-corrections`;
    const fixed = await post(teacher, correctionPath, { attendanceId: record.id, expectedVersion: closed.version,
      kind: 'missing_record', reason: `合成关闭后核实-${key()}`, evidence: `合成关闭后依据-${key()}` });
    assert.equal(fixed.version, closed.version + 1);
    assert.equal(fixed.followup?.id, closed.followup.id);
    assert.equal(fixed.followup?.status, 'closed', 'a closed draft is terminal and is not invalidated by a later correction');
    assert.equal(fixed.followup?.version, closed.followup.version, 'a correction does not rewrite the closed draft');
    const stored = await rows(teacher, ids.schoolA, 'attendance_followups', record.id);
    assert.equal(stored.length, 1, 'no replacement draft is created for an already verified correction');
  });

  test('real arrived → later departed is distinct from contradictory/out-of-order observations and uses school-local date', async () => {
    const date = '2026-11-19';
    const arrived = await post(teacher, attendance(ids.schoolA), observation(ids.studentA, date, { kind: 'arrived', occurredAt: '2026-11-18T23:50:00Z' }));
    assert.equal(arrived.attendanceDate, date, 'UTC previous day becomes Shanghai next day');
    assert.equal(arrived.kind, 'arrived');
    assert.equal(arrived.verification, 'verified');
    const path = `${attendance(ids.schoolA, arrived.id)}/events`;
    const event = { expectedVersion: arrived.version, kind: 'departed', occurredAt: `${date}T11:30:00+08:00`, source: `合成离校来源-${key()}`, note: '独立观察到离校' };
    for (const overrides of [{ occurredAt: `${date}T11:30:00` }, { occurredAt: '2026-11-20T11:30:00+08:00' }, { source: '' }, { expectedVersion: 1.5 }, { slot: 'afternoon' }]) {
      denied(await http(path, { session: teacher, method: 'POST', body: { ...event, ...overrides } }), 400);
    }
    const eventKey = key();
    const departed = await post(teacher, path, event, eventKey);
    assert.equal(departed.kind, 'departed');
    assert.equal(departed.verification, 'verified');
    assert.equal(departed.history.length, 2);
    assert.equal((await post(teacher, path, event, eventKey)).id, arrived.id);
    denied(await http(path, { session: teacher, method: 'POST', body: { ...event, note: 'changed' }, idempotencyKey: eventKey }), 409);
    denied(await http(path, { session: teacher, method: 'POST', body: event }), 409);
    const conflict = await post(extended, path, { ...event, expectedVersion: departed.version, kind: 'absent', occurredAt: `${date}T12:00:00+08:00` });
    assert.equal(conflict.verification, 'pending');
    assert.equal(conflict.workItem?.status, 'open');
    const outOfOrder = await post(teacher, path, { ...event, expectedVersion: conflict.version, kind: 'arrived', occurredAt: `${date}T07:00:00+08:00` });
    assert.equal(outOfOrder.verification, 'pending');
    assert.equal(outOfOrder.history.length, 4);
    assert.ok(outOfOrder.history.some(revision => revision.id === arrived.history[0].id));
    assert.equal(await count(teacher, ids.schoolA, 'attendance_records', arrived.id), 1);
    const filtered = await get(teacher, `${attendance(ids.schoolA)}?date=${date}&classId=${ids.classA}`);
    assert.equal(filtered.items.filter(item => item.studentId === ids.studentA && item.slot === 'morning').length, 1);
    for (const override of [{ slot: 'night' }, { occurredAt: '2026-11-31T08:00:00+08:00' }, { source: '' }, { note: 'x'.repeat(60_001) }]) {
      denied(await http(attendance(ids.schoolA), { session: teacher, method: 'POST', body: observation(ids.studentA2, '2026-09-08', override) }), 400);
    }
    const matchedLeave = await pending(guardian, ids.schoolA, leaveInput(ids.studentA2, '2026-11-21'));
    await decide(teacher, matchedLeave);
    const matched = await post(teacher, attendance(ids.schoolA), observation(ids.studentA2, '2026-11-21'));
    assert.equal(matched.matchedLeaveId, matchedLeave.id);
    assert.equal(matched.kind, 'absent', 'even a matched approval does not infer an arrival');
    const leaveNow = await get(guardian, leaves(ids.schoolA, matchedLeave.id));
    await post(guardian, `${leaves(ids.schoolA, matchedLeave.id)}/withdraw`, { expectedVersion: leaveNow.version });
    const preserved = await get(teacher, attendance(ids.schoolA, matched.id));
    assert.equal(preserved.kind, 'absent');
    assert.equal(preserved.version, matched.version);
    assert.equal(preserved.matchedLeaveId, null);
  });

  test('recent attendance history is bounded at 50 but persisted provenance is never discarded', async () => {
    let record = await post(teacher, attendance(ids.schoolA), observation(ids.studentA2, '2026-09-10'));
    const original = record.history[0].id;
    for (let index = 0; index < 51; index++) {
      record = await post(teacher, `${school(ids.schoolA)}/attendance-corrections`, { attendanceId: record.id, expectedVersion: record.version,
        kind: index % 2 ? 'missing_record' : 'arrived', reason: `合成小规模历史边界-${index}`, evidence: `独立人工核实记录-${index}` });
    }
    assert.equal(record.history.length, 50);
    assert.equal(record.historyTruncated, true);
    assert.equal(new Set(record.history.map(revision => revision.id)).size, 50);
    assert.ok(record.history.some(revision => revision.version === record.version));
    const stored = await rows(teacher, ids.schoolA, 'attendance_revisions', record.id);
    assert.equal(stored.length, 52);
    assert.ok(stored.some(row => Object.values(row).includes(original)));
  });

  test('audit insert failure rolls back decision and correction with every dependent effect', async () => {
    const waiting = await pending(guardian, ids.schoolA, leaveInput(ids.studentA, '2026-09-12'));
    const decisionKey = key();
    const decisionBody = { expectedVersion: waiting.version, action: 'approve', note: '合成事务回滚验证' };
    const path = `${leaves(ids.schoolA, waiting.id)}/decisions`;
    const history = await rows(teacher, ids.schoolA, 'leave_history', waiting.id);
    const events = await rows(teacher, ids.schoolA, 'outbox', waiting.id, 'worker');
    await auditFailure(ids.schoolA, waiting.id, async () => {
      denied(await http(path, { session: teacher, method: 'POST', body: decisionBody, idempotencyKey: decisionKey }), 500, [decisionBody.note, 'synthetic D3 audit failure']);
      assert.equal((await get(teacher, leaves(ids.schoolA, waiting.id))).status, 'pending');
      assert.equal((await get(teacher, leaves(ids.schoolA, waiting.id))).version, waiting.version);
      assert.deepEqual(await rows(teacher, ids.schoolA, 'leave_history', waiting.id), history);
      assert.deepEqual(await rows(teacher, ids.schoolA, 'outbox', waiting.id, 'worker'), events);
    });
    assert.equal((await post(teacher, path, decisionBody, decisionKey)).status, 'approved', 'failed transaction must not poison the retry key');
    const record = await post(teacher, attendance(ids.schoolA), observation(ids.studentA2, '2026-09-12'));
    const correctionKey = key();
    const correction = { attendanceId: record.id, expectedVersion: record.version, kind: 'missing_record', reason: '合成核实', evidence: '合成依据' };
    const correctionPath = `${school(ids.schoolA)}/attendance-corrections`;
    const summaryPath = `${school(ids.schoolA)}/attendance-summary?classId=${ids.classA}&date=2026-09-12`;
    await auditFailure(ids.schoolA, record.id, async () => {
      denied(await http(correctionPath, { session: teacher, method: 'POST', body: correction, idempotencyKey: correctionKey }), 500);
      assert.deepEqual(await get(teacher, attendance(ids.schoolA, record.id)), record);
      assert.equal((await get(teacher, summaryPath)).counts.absent, 1);
      assert.equal(await count(teacher, ids.schoolA, 'attendance_revisions', record.id), 1);
    });
    assert.equal((await post(teacher, correctionPath, correction, correctionKey)).kind, 'missing_record');
  });

  test('every new core table forces RLS; non-owner runtime roles cannot read private text or bypass tenants', async () => {
    assert.equal((await database().query('SELECT current_user AS name')).rows[0].name, 'stsf_app');
    assert.equal((await database('worker').query('SELECT current_user AS name')).rows[0].name, 'stsf_worker');
    const roleRows = (await database().query(`SELECT rolname,rolsuper,rolbypassrls,rolcreatedb,rolcreaterole FROM pg_roles WHERE rolname IN ('stsf_app','stsf_worker')`)).rows;
    assert.equal(roleRows.length, 2);
    for (const role of roleRows) for (const field of ['rolsuper', 'rolbypassrls', 'rolcreatedb', 'rolcreaterole']) assert.equal(role[field], false);
    const catalog = (await database().query(`SELECT c.relname,c.relrowsecurity,c.relforcerowsecurity,owner.rolname AS owner
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_roles owner ON owner.oid=c.relowner
      WHERE n.nspname='core' AND c.relkind IN ('r','p')`)).rows;
    for (const table of coreTables) assert.ok(catalog.some(row => row.relname === table), `${table} must exist`);
    for (const table of catalog) {
      assert.equal(table.relrowsecurity, true, table.relname);
      assert.equal(table.relforcerowsecurity, true, table.relname);
      assert.ok(!['stsf_app', 'stsf_worker'].includes(table.owner));
    }
    for (const table of coreTables) {
      assert.deepEqual((await database().query(`SELECT school_id FROM core.${quote(table)}`)).rows, [], `${table}: missing context denies rows`);
      await scoped(teacher, ids.schoolA, async client => {
        assert.deepEqual((await client.query(`SELECT school_id FROM core.${quote(table)} WHERE school_id=$1`, [ids.schoolB])).rows, []);
      });
      const unsafe = (await database().query(`SELECT has_table_privilege('stsf_app',$1,'TRUNCATE') AS app,
        has_table_privilege('stsf_worker',$1,'TRUNCATE') AS worker`, [`core.${table}`])).rows[0];
      assert.deepEqual(unsafe, { app: false, worker: false });
    }
    // Catalog discovers free-text/JSON storage rather than requiring guessed
    // auxiliary column names. Only finite public state fields are exempted.
    const stateFields = new Set(['status', 'kind', 'slot', 'action', 'verification']);
    for (const table of ['leave_private_details', 'attendance_records', 'attendance_revisions']) {
      const sensitive = (await columns(table)).filter(column => /^(text|character varying|jsonb?)/.test(column.type) && !stateFields.has(column.name));
      assert.ok(sensitive.length > 0, `${table} has real stored details to protect`);
      for (const { name } of sensitive) {
        const privilege = (await database().query(`SELECT has_column_privilege('stsf_worker',$1,$2,'SELECT') AS allowed`, [`core.${table}`, name])).rows[0];
        assert.equal(privilege.allowed, false, `Worker must not select ${table}.${name}`);
        await assert.rejects(scoped(teacher, ids.schoolA, client => client.query(`SELECT ${quote(name)} FROM core.${quote(table)} LIMIT 0`), 'worker'), error => error.code === '42501');
      }
    }
    const uniqueKeys = (await database().query(`SELECT array_agg(a.attname::text ORDER BY k.ordinality) AS columns
      FROM pg_index i JOIN pg_class c ON c.oid=i.indrelid JOIN pg_namespace n ON n.oid=c.relnamespace
      CROSS JOIN LATERAL unnest(i.indkey) WITH ORDINALITY k(attnum,ordinality)
      JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum=k.attnum
      WHERE n.nspname='core' AND c.relname='attendance_records' AND i.indisunique AND i.indisvalid
      GROUP BY i.indexrelid`)).rows;
    assert.ok(uniqueKeys.some(row => row.columns.length === 4 && row.columns.includes('school_id') && row.columns.includes('student_id')
      && row.columns.some(name => /date|day/.test(name)) && row.columns.some(name => /slot|session/.test(name))), 'database enforces one current student/local-date/slot record');
    for (const table of ['leave_history', 'attendance_revisions']) {
      const privilege = (await database().query(`SELECT has_table_privilege('stsf_app',$1,'UPDATE') AS update,
        has_table_privilege('stsf_app',$1,'DELETE') AS delete`, [`core.${table}`])).rows[0];
      assert.deepEqual(privilege, { update: false, delete: false }, `${table} remains append-only`);
    }
    await assert.rejects(database().query('SELECT * FROM core.inbox LIMIT 0'), error => error.code === '42501');
    // Same pooled backend, no residual actor after rollback.
    assert.deepEqual((await database().query('SELECT * FROM core.leave_private_details')).rows, []);
    const constraints = (await database().query(`SELECT c.relname AS child,pg_get_constraintdef(k.oid) AS definition
      FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='core' AND k.contype='f' AND c.relname=ANY($1::text[])`, [coreTables])).rows;
    for (const table of coreTables.filter(table => table !== 'leave_policies')) {
      assert.ok(constraints.some(row => row.child === table && /FOREIGN KEY \(school_id,/.test(row.definition) && /REFERENCES core\.[^(]+\(school_id,/.test(row.definition)), `${table} has a composite tenant FK`);
    }
  });

  test('worker failures do not lose approvals; timeout stays unknown and explicit failures exhaust bounded retries', async () => {
    await drain();
    for (const [mode, date] of [['timeout', '2027-01-10'], ['fail', '2027-01-11']]) {
      const waiting = await pending(guardian, ids.schoolA, leaveInput(ids.studentA, date));
      const decisionKey = key();
      const approved = await decide(teacher, waiting, 'approve', decisionKey);
      const historyCount = await count(teacher, ids.schoolA, 'leave_history', waiting.id);
      assert.equal(approved.delivery.status, 'queued');
      await workerOnce(mode);
      let current = await get(teacher, leaves(ids.schoolA, waiting.id));
      assert.equal(current.status, 'approved');
      assert.equal(current.version, approved.version);
      assert.ok(current.delivery.attempts > 0);
      if (mode === 'timeout') {
        assert.equal(current.delivery.status, 'unknown');
        assert.equal(current.delivery.lastError, 'simulated_timeout');
        const attempts = current.delivery.attempts;
        await advanceTargetBackoff(teacher, ids.schoolA, waiting.id);
        await workerOnce();
        await workerOnce();
        current = await get(teacher, leaves(ids.schoolA, waiting.id));
        assert.equal(current.delivery.status, 'unknown');
        assert.equal(current.delivery.attempts, attempts, 'unknown outcome must not automatically send again');
      } else {
        for (let attempt = 0; attempt < 8 && current.delivery.status !== 'failed'; attempt++) {
          await advanceTargetBackoff(teacher, ids.schoolA, waiting.id);
          await workerOnce('fail');
          current = await get(teacher, leaves(ids.schoolA, waiting.id));
        }
        assert.equal(current.delivery.status, 'failed');
        assert.equal(current.delivery.lastError, 'simulated_failure');
        assert.ok(current.delivery.attempts > 1 && current.delivery.attempts <= 8, 'finite retry bound');
        const attempts = current.delivery.attempts;
        await advanceTargetBackoff(teacher, ids.schoolA, waiting.id);
        await workerOnce();
        assert.equal((await get(teacher, leaves(ids.schoolA, waiting.id))).delivery.attempts, attempts);
      }
      assert.equal((await decide(teacher, waiting, 'approve', decisionKey)).id, approved.id);
      assert.equal(await count(teacher, ids.schoolA, 'leave_history', waiting.id), historyCount);
      assert.equal((await get(teacher, leaves(ids.schoolA, waiting.id))).status, 'approved');
    }
  });

  test('duplicate and out-of-order deliveries cannot regress current version; outbox/audit/idempotency store no free text', async () => {
    await drain();
    const input = leaveInput(ids.studentA, '2027-01-12');
    const waiting = await pending(guardian, ids.schoolA, input);
    const decisionNote = `合成敏感审批标记-${key()}`;
    const approved = await post(teacher, `${leaves(ids.schoolA, waiting.id)}/decisions`, { expectedVersion: waiting.version, action: 'approve', note: decisionNote });
    await drain();
    const delivered = await get(teacher, leaves(ids.schoolA, waiting.id));
    assert.equal(delivered.delivery.status, 'accepted');
    const events = await rows(teacher, ids.schoolA, 'outbox', waiting.id, 'worker');
    assert.equal(events.filter(event => event.aggregate_version === waiting.version || event.aggregate_version === approved.version).length, 2);
    const old = events.find(event => event.aggregate_version === waiting.version);
    const current = events.find(event => event.aggregate_version === approved.version);
    assert.ok(old && current);
    const deliveries = await rows(teacher, ids.schoolA, 'leave_deliveries', waiting.id);
    assert.equal(deliveries.length, 2, 'separate per-version delivery rows');
    assert.equal(deliveries.filter(row => Object.values(row).includes('suppressed')).length, 1, 'old submitted version was suppressed');
    assert.equal(deliveries.filter(row => Object.values(row).includes('accepted')).length, 1);
    const inboxBefore = await count(teacher, ids.schoolA, 'inbox', undefined, 'worker');
    // Re-deliver the same completed event through the existing Worker role's
    // queue UPDATE privilege; no grants, owner connection, or fake callbacks.
    await scoped(teacher, ids.schoolA, client => client.query(`UPDATE core.outbox SET status='pending',available_at=clock_timestamp(),completed_at=NULL
      WHERE school_id=$1 AND id=$2`, [ids.schoolA, current.id]), 'worker', true);
    await drain();
    assert.equal(await count(teacher, ids.schoolA, 'inbox', undefined, 'worker'), inboxBefore);
    assert.deepEqual((await get(teacher, leaves(ids.schoolA, waiting.id))).delivery, delivered.delivery);
    const duplicateId = key();
    // A NEW envelope with an OLD aggregate version arrives after the latest one.
    // The app already has this narrowly scoped outbox INSERT permission in 001.
    await scoped(guardian, ids.schoolA, client => client.query(`INSERT INTO core.outbox(school_id,id,actor_id,event_type,aggregate_id,aggregate_version,payload)
      SELECT school_id,$3,actor_id,event_type,aggregate_id,aggregate_version,payload FROM core.outbox WHERE school_id=$1 AND id=$2`, [ids.schoolA, old.id, duplicateId]), 'app', true);
    await drain();
    assert.equal(await count(teacher, ids.schoolA, 'inbox', duplicateId, 'worker'), 1);
    const stable = await get(teacher, leaves(ids.schoolA, waiting.id));
    assert.equal(stable.status, 'approved');
    assert.equal(stable.version, approved.version);
    assert.deepEqual(stable.delivery, delivered.delivery);
    assert.equal(await count(teacher, ids.schoolA, 'leave_deliveries', waiting.id), 2);
    for (const actor of [guardian, teacher, extended]) {
      const audit = await rows(actor, ids.schoolA, 'audit_events');
      const outbox = await rows(actor, ids.schoolA, 'outbox');
      const cache = await rows(actor, ids.schoolA, 'idempotency_keys');
      const raw = JSON.stringify([...audit, ...outbox, ...cache]);
      for (const secret of [input.reason, decisionNote, guardian.user.displayName]) assert.ok(!raw.includes(secret), 'metadata/cache must not copy private bodies or rendered views');
      assert.doesNotMatch(raw, /合成观察来源-|合成观察说明-|合成核实理由-|合成核实依据-/);
    }
  });

  test('LAST: revoke only guardian-a/studentA; stale replay and pending recipient lose authority, extended teacher remains valid', async () => {
    await drain();
    const createKey = key();
    const body = leaveInput(ids.studentA, '2027-01-15');
    const draft = await post(guardian, leaves(ids.schoolA), body, createKey);
    const submitKey = key();
    const submitBody = { expectedVersion: draft.version };
    const waiting = await post(guardian, `${leaves(ids.schoolA, draft.id)}/submit`, submitBody, submitKey);
    const approved = await decide(extended, waiting);
    assert.equal(approved.delivery.status, 'queued');
    const childRecord = await post(teacher, attendance(ids.schoolA), observation(ids.studentA, '2027-01-15'));
    const context = await get(guardian, `${school(ids.schoolA)}/context`);
    const own = context.relationships.filter(link => link.studentId === ids.studentA && link.active && link.guardianName === guardian.user.displayName);
    assert.equal(own.length, 1);
    await post(teacher, `${school(ids.schoolA)}/relationships/${own[0].id}/revoke`, { expectedVersion: own[0].version, reason: '合成D3末尾撤权，不恢复D1-D2撤权' });
    for (const session of [guardian, await login('guardian-a')]) {
      denied(await http(leaves(ids.schoolA, draft.id), { session }), 404, [body.reason]);
      denied(await http(attendance(ids.schoolA, childRecord.id), { session }), 404);
      denied(await http(leaves(ids.schoolA), { session, method: 'POST', body, idempotencyKey: createKey }), [403, 404]);
      denied(await http(`${leaves(ids.schoolA, draft.id)}/submit`, { session, method: 'POST', body: submitBody, idempotencyKey: submitKey }), [403, 404]);
      denied(await http(`${leaves(ids.schoolA, draft.id)}/withdraw`, { session, method: 'POST', body: { expectedVersion: approved.version } }), [403, 404]);
      assert.ok((await get(session, `${leaves(ids.schoolA)}?limit=50`)).items.every(item => item.studentId !== ids.studentA));
      assert.ok((await get(session, `${attendance(ids.schoolA)}?limit=50`)).items.every(item => item.studentId !== ids.studentA));
      assert.deepEqual(await rows(session, ids.schoolA, 'leave_private_details', draft.id), []);
    }
    await drain();
    const after = await get(extended, leaves(ids.schoolA, draft.id));
    assert.equal(after.status, 'approved', 'business approval survives recipient revocation');
    assert.equal(after.version, approved.version);
    assert.equal(after.delivery.status, 'suppressed');
    assert.equal((await get(extended, attendance(ids.schoolA, childRecord.id))).id, childRecord.id);
    const stillLinked = await get(guardian, `${school(ids.schoolA)}/context`);
    assert.ok(stillLinked.students.some(student => student.id === ids.studentA2));
    assert.ok(!stillLinked.students.some(student => student.id === ids.studentA));
  });
});
