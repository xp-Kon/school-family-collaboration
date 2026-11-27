import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { after, describe, test } from 'node:test';
import { ids, key, school, http, status, denied, get, post, database, closeResources } from './d3-helpers.mjs';

// Independent acceptance for page requirement §9 "我的今天": a read-only
// cross-object aggregate. All actors, classes, students and links below are NEW
// in the runner's temporary cluster; seed data is never repaired or modified.
const todayPath = schoolId => `/v1/my-today${schoolId ? `?schoolId=${schoolId}` : ''}`;
const sha = value => createHash('sha256').update(value).digest('hex');
const secret = label => `合成今天-${label}-${key()}`;
const request = (session, path, body, extra = {}) => http(path, { session, method: 'POST', body, ...extra });
const teacherSections = ['due_reminders', 'leave_approvals', 'my_open_items', 'upcoming_slots', 'privacy_requests', 'content_reports', 'aid_applications'];
const guardianSections = ['due_reminders', 'receipt_notices', 'upcoming_appointments', 'my_applications', 'leave_drafts'];

async function adminWork(schoolId, run) {
  const client = await database('admin').connect(); // helper validates the temporary cluster and API ports
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`stsf:school:${schoolId}`]);
    const result = await run(client);
    await client.query('COMMIT');
    return result;
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
}

async function world({ schoolId = ids.schoolA, children = 1, teaching = true } = {}) {
  return adminWork(schoolId, async client => {
    const classId = key();
    await client.query('INSERT INTO core.classes(school_id,id,name) VALUES ($1,$2,$3)', [schoolId, classId, secret('示例班级')]);
    async function actor(role) {
      const id = key(), displayName = secret(role), token = randomBytes(32).toString('hex');
      const csrfToken = createHmac('sha256', token).update('stsf:csrf:v1').digest('hex');
      await client.query('INSERT INTO auth.accounts(id,actor_key,display_name) VALUES ($1,$2,$3)', [id, `today-${id}`, displayName]);
      await client.query("INSERT INTO core.memberships(school_id,id,user_id,display_name,role,valid_from) VALUES ($1,$2,$2,$3,$4,now()-interval '1 day')", [schoolId, id, displayName, role]);
      await client.query("INSERT INTO auth.sessions(token_hash,account_id,csrf_hash,expires_at) VALUES ($1,$2,$3,now()+interval '2 hours')", [sha(token), id, sha(csrfToken)]);
      return { user: { id, displayName }, csrfToken, cookie: `stsf_session=${token}`, tokenHash: sha(token) };
    }
    const teacher = await actor('teacher');
    const guardian = await actor('guardian');
    if (teaching) await client.query("INSERT INTO core.teaching_assignments(school_id,teacher_id,class_id,valid_from) VALUES ($1,$2,$3,now()-interval '1 day')", [schoolId, teacher.user.id, classId]);
    // The seeded synthetic leave policy names reviewers per class.
    await client.query("INSERT INTO core.leave_policy_reviewers(school_id,policy_version,class_id,user_id,tier) VALUES ($1,'synthetic-leave-v1',$2,$3,'standard')", [schoolId, classId, teacher.user.id]);
    const studentIds = [];
    for (let index = 0; index < children; index += 1) {
      const studentId = key();
      await client.query('INSERT INTO core.students(school_id,id,class_id,name) VALUES ($1,$2,$3,$4)', [schoolId, studentId, classId, secret(`学生${index}`)]);
      await client.query("INSERT INTO core.guardian_links(school_id,id,guardian_id,student_id,verified,valid_from) VALUES ($1,$2,$3,$4,true,now()-interval '1 day')", [schoolId, key(), guardian.user.id, studentId]);
      studentIds.push(studentId);
    }
    return { schoolId, classId, teacher, guardian, studentIds };
  });
}

const view = (session, schoolId) => get(session, todayPath(schoolId));
const section = (payload, sectionKey) => {
  const found = payload.sections.filter(entry => entry.key === sectionKey);
  assert.equal(found.length, 1, `exactly one ${sectionKey} section`);
  return found[0];
};
const idsOf = entry => entry.items.map(item => item.id);

async function publishNotice(w, overrides = {}) {
  const draft = await post(w.teacher, `${school(w.schoolId)}/notifications`, {
    title: secret('回执通知标题'), body: secret('回执通知正文'), kind: 'receipt', classId: w.classId,
    dueAt: '2027-01-10T18:00:00+08:00', ...overrides,
  });
  const notice = await post(w.teacher, `${school(w.schoolId)}/notifications/${draft.id}/publish`, { expectedVersion: draft.version });
  assert.equal(notice.status, 'published');
  return notice;
}

async function fixture(w, { withReport = true } = {}) {
  const notice = await publishNotice(w);
  const leaveReason = secret('请假私密原因');
  const draft = await post(w.guardian, `${school(w.schoolId)}/leave-requests`, {
    studentId: w.studentIds[0], startsAt: '2027-01-05T08:00:00+08:00', endsAt: '2027-01-05T12:00:00+08:00',
    category: 'personal', reason: leaveReason,
  });
  assert.equal(draft.status, 'draft');
  const pendingLeave = await post(w.guardian, `${school(w.schoolId)}/leave-requests/${draft.id}/submit`,
    { expectedVersion: draft.version });
  assert.equal(pendingLeave.status, 'pending');
  const secondDraft = w.studentIds[1] ? await post(w.guardian, `${school(w.schoolId)}/leave-requests`, {
    studentId: w.studentIds[1], startsAt: '2027-01-06T08:00:00+08:00', endsAt: '2027-01-06T12:00:00+08:00',
    category: 'other', reason: secret('第二子女请假原因'),
  }) : null;
  // The booking command refuses a second overlapping appointment for the same
  // guardian, so each child gets their own slot.
  const slots = [], appointments = [];
  for (const [index, studentId] of w.studentIds.entries()) {
    const day = String(12 + index).padStart(2, '0');
    slots.push(await post(w.teacher, `${school(w.schoolId)}/appointment-slots`, {
      classId: w.classId, startsAt: `2027-01-${day}T09:00:00+08:00`, endsAt: `2027-01-${day}T10:00:00+08:00`, capacity: 10,
    }));
    appointments.push(await post(w.guardian, `${school(w.schoolId)}/appointments`,
      { slotId: slots[index].id, expectedVersion: slots[index].version, studentId, topic: secret('预约主题'), channel: 'in_person' }));
  }
  const privacyDetails = secret('权利申请详情');
  const privacyRequest = await post(w.guardian, `${school(w.schoolId)}/privacy-requests`,
    { type: 'access', studentId: w.studentIds[0], details: privacyDetails });
  const aidSummary = secret('资助申请摘要');
  const aidDetails = secret('资助家庭说明');
  const aidApplication = await post(w.guardian, `${school(w.schoolId)}/aid-applications`, {
    studentId: w.studentIds[0], category: 'meal', summary: aidSummary, details: aidDetails,
    checklist: [{ item: '在读情况', state: 'declared' }],
  });
  const reportReason = secret('举报理由');
  const report = withReport ? await post(w.guardian, `${school(w.schoolId)}/notifications/${notice.id}/report`, { reason: reportReason }) : null;
  const workItem = await post(w.teacher, `${school(w.schoolId)}/work-items`, {
    title: secret('未关闭事项标题'), classId: w.classId, nextAction: secret('下一步行动'),
    dueAt: '2027-01-20T18:00:00+08:00',
  });
  return { notice, draft, pendingLeave, secondDraft, slot: slots[0], slots, appointments, privacyRequest, aidApplication, report, workItem,
    sensitive: [leaveReason, privacyDetails, aidSummary, aidDetails, reportReason,
      '回执通知正文', '第二子女请假原因', '下一步行动'] };
}

function assertMetadataOnly(payload, sensitive) {
  const text = JSON.stringify(payload);
  for (const value of sensitive) assert.ok(!text.includes(value), `aggregate never carries business text: ${value}`);
  for (const entry of payload.sections) {
    for (const item of entry.items) {
      assert.deepEqual(Object.keys(item).sort(), ['dueAt', 'id', 'kind', 'status', 'title']);
      assert.equal(typeof item.title, 'string');
      assert.equal(item.dueAt === null || typeof item.dueAt === 'string', true);
    }
  }
}

describe('D4 independent §9 my today aggregate', { concurrency: false }, () => {
  after(closeResources);

  test('no pending work yields empty available sections, never an invented zero', async () => {
    const w = await world();
    const guardianView = await view(w.guardian);
    assert.equal(guardianView.role, 'guardian');
    assert.deepEqual(guardianView.sections.map(entry => entry.key), guardianSections);
    for (const entry of guardianView.sections) {
      assert.equal(entry.unavailable, false, `${entry.key} is answerable`);
      assert.equal(entry.truncated, false);
      assert.deepEqual(entry.items, [], `${entry.key} is honestly empty`);
    }
    const teacherView = await view(w.teacher);
    assert.equal(teacherView.role, 'teacher');
    assert.deepEqual(teacherView.sections.map(entry => entry.key), teacherSections);
    for (const sectionKey of ['leave_approvals', 'my_open_items', 'upcoming_slots']) {
      const entry = section(teacherView, sectionKey);
      assert.equal(entry.unavailable, false);
      assert.deepEqual(entry.items, []);
    }
    for (const entry of teacherView.sections) assert.equal(entry.unavailable, false);
  });

  test('teacher sections aggregate real approvals, own work, slots and pending worklists', async () => {
    const w = await world({ children: 2 });
    const data = await fixture(w);
    const payload = await view(w.teacher);
    assert.equal(payload.role, 'teacher');
    assert.deepEqual(payload.sections.map(entry => entry.key), teacherSections);
    const approvals = section(payload, 'leave_approvals');
    assert.equal(approvals.unavailable, false);
    assert.ok(idsOf(approvals).includes(data.pendingLeave.id), 'pending leave reaches the reviewer');
    assert.ok(!idsOf(approvals).includes(data.secondDraft.id), 'a guardian draft is not an approval task');
    assert.equal(approvals.items.find(item => item.id === data.pendingLeave.id).status, 'pending');
    assert.ok(idsOf(section(payload, 'my_open_items')).includes(data.workItem.id));
    assert.ok(idsOf(section(payload, 'upcoming_slots')).includes(data.slot.id));
    assert.ok(idsOf(section(payload, 'privacy_requests')).includes(data.privacyRequest.id));
    assert.ok(idsOf(section(payload, 'content_reports')).includes(data.report.id));
    assert.ok(idsOf(section(payload, 'aid_applications')).includes(data.aidApplication.id));
    const slotItem = section(payload, 'upcoming_slots').items.find(item => item.id === data.slot.id);
    assert.equal(slotItem.dueAt, '2027-01-12T01:00:00.000Z', 'dueAt is the slot start as ISO time');
    assert.ok(!idsOf(section(payload, 'my_open_items')).includes(data.secondDraft.id));
    assertMetadataOnly(payload, data.sensitive);
    assert.ok(!JSON.stringify(payload).includes(data.secondDraft.id), 'the teacher worklist never leaks a private draft id');
  });

  test('guardian sections cover per-child receipts, appointments, aggregated applications and drafts', async () => {
    const w = await world({ children: 2 });
    const data = await fixture(w);
    const payload = await view(w.guardian);
    assert.equal(payload.role, 'guardian');
    assert.deepEqual(payload.sections.map(entry => entry.key), guardianSections);
    const receipts = section(payload, 'receipt_notices');
    assert.equal(receipts.unavailable, false);
    assert.deepEqual(idsOf(receipts), [data.notice.id, data.notice.id], 'one pending receipt per child');
    assert.ok(receipts.items.every(item => item.status === 'pending_receipt' && item.dueAt === '2027-01-10T10:00:00.000Z'));
    assert.deepEqual(idsOf(section(payload, 'upcoming_appointments')).sort(),
      data.appointments.map(entry => entry.id).sort());
    const applications = section(payload, 'my_applications');
    assert.deepEqual(idsOf(applications).sort(), [data.privacyRequest.id, data.aidApplication.id, data.report.id].sort());
    assert.deepEqual(section(payload, 'leave_drafts').items.map(item => item.id), [data.secondDraft.id]);
    assertMetadataOnly(payload, data.sensitive);
    // A recorded receipt removes exactly that child's pending item.
    const responded = await post(w.guardian, `${school(w.schoolId)}/notifications/${data.notice.id}/responses`, {
      expectedVersion: data.notice.version, contentVersion: data.notice.contentVersion,
      studentId: w.studentIds[0], type: 'received', channel: 'online',
    });
    assert.ok(responded.recipients.some(row => row.studentId === w.studentIds[0] && row.receivedAt));
    const after = await view(w.guardian);
    assert.deepEqual(idsOf(section(after, 'receipt_notices')), [data.notice.id], 'the second child still owes a receipt');
  });

  test('multi-child families keep one item per child instead of collapsing them', async () => {
    const w = await world({ children: 2 });
    const data = await fixture(w, { withReport: false });
    const payload = await view(w.guardian);
    assert.deepEqual(idsOf(section(payload, 'leave_drafts')).sort(), [data.secondDraft.id].sort());
    assert.deepEqual(idsOf(section(payload, 'upcoming_appointments')).sort(),
      data.appointments.map(entry => entry.id).sort());
    assert.equal(new Set(data.appointments.map(entry => entry.studentId)).size, 2, 'two distinct children booked');
    assert.equal(section(payload, 'receipt_notices').items.length, 2);
  });

  test('cross-school callers and unknown schools stay uniformly invisible', async () => {
    const a = await world({ schoolId: ids.schoolA });
    const b = await world({ schoolId: ids.schoolB });
    denied(await http(todayPath(ids.schoolB), { session: a.teacher }), 404, [], 'school A teacher cannot aggregate school B');
    denied(await http(todayPath(ids.schoolA), { session: b.guardian }), 404, [], 'school B guardian cannot aggregate school A');
    denied(await http(todayPath(key()), { session: a.guardian }), 404, [], 'unknown school ids are invisible');
    const own = await view(b.teacher);
    assert.equal(own.role, 'teacher');
    assert.deepEqual(own.sections.map(entry => entry.key), teacherSections);
    const local = await view(b.guardian, ids.schoolB);
    assert.deepEqual(local.sections.map(entry => entry.key), guardianSections);
  });

  test('revoking current authorization degrades every guardian section without leaking counts', async () => {
    const w = await world({ children: 2 });
    const data = await fixture(w);
    const before = await view(w.guardian);
    assert.ok(JSON.stringify(before).includes(data.secondDraft.id), 'authorized sections are populated before revocation');
    await adminWork(w.schoolId, async client => {
      await client.query('UPDATE core.guardian_links SET active=false,revoked_at=clock_timestamp() WHERE school_id=$1 AND guardian_id=$2',
        [w.schoolId, w.guardian.user.id]);
    });
    const after = await view(w.guardian);
    for (const entry of after.sections) {
      assert.ok(entry.unavailable === true || entry.items.length === 0, `${entry.key} never keeps stale rows`);
      if (entry.unavailable) assert.deepEqual(entry.items, []);
    }
    const text = JSON.stringify(after);
    for (const id of [data.notice.id, data.draft.id, ...data.appointments.map(entry => entry.id),
      data.privacyRequest.id, data.aidApplication.id, data.report.id]) {
      assert.ok(!text.includes(id), 'no revoked item id leaks through the aggregate');
    }
  });

  test('the aggregate writes nothing: audit, outbox and idempotency stay unchanged', async () => {
    const w = await world({ children: 2 });
    await fixture(w);
    const counts = async () => {
      const result = {};
      for (const table of ['audit_events', 'outbox']) {
        result[table] = (await database('admin').query(`SELECT count(*)::int AS count FROM core.${table} WHERE school_id=$1`,
          [w.schoolId])).rows[0].count;
      }
      result.idempotency_keys = (await database('admin').query(
        'SELECT count(*)::int AS count FROM core.idempotency_keys WHERE actor_id=$1', [w.guardian.user.id])).rows[0].count;
      return result;
    };
    const before = await counts();
    await view(w.teacher);
    await view(w.guardian);
    await view(w.guardian, w.schoolId);
    assert.deepEqual(await counts(), before, 'reads never emit audit/outbox/idempotency rows');
  });

  test('malformed query parameters are request-shape errors and unauthenticated reads are rejected', async () => {
    const w = await world();
    denied(await http(todayPath('not-a-uuid'), { session: w.guardian }), 400);
    denied(await http(`${todayPath()}?limit=5`, { session: w.guardian }), 400);
    denied(await http('/v1/my-today?schoolId=', { session: w.guardian }), 400);
    denied(await http('/v1/my-today', {}), 401);
    const ok = await view(w.guardian);
    assert.equal(ok.role, 'guardian');
  });
});