import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { after, describe, test } from 'node:test';
import { ids, key, school, http, denied, get, post, database, closeResources } from './d3-helpers.mjs';

// Independent acceptance for the second privacy-scope pass (backend-review
// P0-1 preview, P1-1..P1-4, P2-2, P2-7). Every actor, class, student, link and
// notice below is NEW in the runner's temporary cluster.
const changesPath = (s, id) => `${school(s)}/relationship-changes${id ? `/${id}` : ''}`;
const previewPath = (s, query) => `${school(s)}/relationship-changes/preview?${new URLSearchParams(query)}`;
const groupsPath = (s, id) => `${school(s)}/teaching-groups${id ? `/${id}` : ''}`;
const requestsPath = (s, id) => `${school(s)}/privacy-requests${id ? `/${id}` : ''}`;
const applications = (s, id) => `${school(s)}/aid-applications${id ? `/${id}` : ''}`;
const reportsPath = (s, id) => `${school(s)}/content-reports${id ? `/${id}` : ''}`;
const reportNotice = (s, noticeId) => `${school(s)}/notifications/${noticeId}/report`;
const secret = label => `合成D6S-${label}-${key()}`;
const sha = value => createHash('sha256').update(value).digest('hex');
const pastEffective = () => new Date(Date.now() - 1000).toISOString();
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
    const classId = key(), otherClassId = key();
    for (const [id, name] of [[classId, secret('原班级')], [otherClassId, secret('其他班级')]]) {
      await client.query('INSERT INTO core.classes(school_id,id,name) VALUES ($1,$2,$3)', [schoolId, id, name]);
    }
    const actors = [];
    async function actor(role) {
      const id = key(), displayName = secret(role), token = randomBytes(32).toString('hex');
      const csrfToken = createHmac('sha256', token).update('stsf:csrf:v1').digest('hex');
      await client.query('INSERT INTO auth.accounts(id,actor_key,display_name) VALUES ($1,$2,$3)', [id, `d6s-${id}`, displayName]);
      await client.query("INSERT INTO core.memberships(school_id,id,user_id,display_name,role,valid_from) VALUES ($1,$2,$2,$3,$4,now()-interval '1 day')", [schoolId, id, displayName, role]);
      await client.query("INSERT INTO auth.sessions(token_hash,account_id,csrf_hash,expires_at) VALUES ($1,$2,$3,now()+interval '2 hours')", [sha(token), id, sha(csrfToken)]);
      const session = { user: { id, displayName }, csrfToken, cookie: `stsf_session=${token}`, tokenHash: sha(token) };
      actors.push(id);
      return session;
    }
    const owner = await actor('teacher');
    const reviewer = await actor('teacher');
    const colleague = await actor('teacher');
    const outsider = await actor('teacher');
    const guardian1 = await actor('guardian');
    const guardian2 = await actor('guardian');
    const guardian3 = await actor('guardian');
    for (const teacher of [owner, reviewer, colleague]) {
      await client.query("INSERT INTO core.teaching_assignments(school_id,teacher_id,class_id,valid_from) VALUES ($1,$2,$3,now()-interval '1 day')", [schoolId, teacher.user.id, classId]);
    }
    await client.query("INSERT INTO core.teaching_assignments(school_id,teacher_id,class_id,valid_from) VALUES ($1,$2,$3,now()-interval '1 day')", [schoolId, outsider.user.id, otherClassId]);
    const student1 = key(), student2 = key();
    for (const [id, name] of [[student1, secret('学生甲')], [student2, secret('学生乙')]]) {
      await client.query('INSERT INTO core.students(school_id,id,class_id,name) VALUES ($1,$2,$3,$4)', [schoolId, id, classId, name]);
    }
    for (const [guardian, student] of [[guardian1, student1], [guardian2, student2]]) {
      await client.query("INSERT INTO core.guardian_links(school_id,id,guardian_id,student_id,verified,valid_from) VALUES ($1,$2,$3,$4,true,now()-interval '1 day')", [schoolId, key(), guardian.user.id, student]);
    }
    return { schoolId, classId, otherClassId, owner, reviewer, colleague, outsider,
      guardian1, guardian2, guardian3, student1, student2, actorIds: actors };
  });
}

async function publishNotice(w) {
  const draft = await post(w.owner, `${school(w.schoolId)}/notifications`, {
    title: secret('通知标题'), body: secret('通知正文'), kind: 'information', classId: w.classId, dueAt: null,
  });
  const published = await post(w.owner, `${school(w.schoolId)}/notifications/${draft.id}/publish`, { expectedVersion: draft.version });
  assert.equal(published.status, 'published');
  return published;
}
const submitPrivacy = async (w, guardian, type = 'access') => {
  const created = await post(guardian, `${school(w.schoolId)}/privacy-requests`,
    { type, studentId: w.student1, details: secret('权利申请详情') });
  return get(guardian, requestsPath(w.schoolId, created.id));
};
const submitAid = async (w, guardian) => {
  const created = await post(guardian, `${school(w.schoolId)}/aid-applications`,
    { studentId: w.student1, category: 'meal', summary: secret('资助申请摘要'), details: secret('资助家庭说明'),
      checklist: [{ item: '在读情况', state: 'declared' }] });
  return get(guardian, applications(w.schoolId, created.id));
};
let termYear = 2040;
async function termAndGroup(w) {
  const year = termYear; termYear += 1;
  const term = await post(w.owner, `${school(w.schoolId)}/academic-terms`,
    { name: secret('学期'), startsOn: `${year}-09-01`, endsOn: `${year + 1}-01-31` });
  const group = await post(w.owner, groupsPath(w.schoolId), { termId: term.id, name: secret('教学班组'), subject: secret('数学') });
  await post(w.owner, `${groupsPath(w.schoolId, group.id)}/members`, { studentIds: [w.student1, w.student2] });
  return { term, group };
}

describe('D6 review scope fixes', { concurrency: false }, () => {
  after(closeResources);

  test('P0-1 preview class_transfer: the current-class teacher previews, another class teacher gets 404', async () => {
    const w = await world();
    const query = { changeType: 'class_transfer', studentId: w.student1, targetClassId: w.otherClassId };
    const preview = await get(w.owner, previewPath(w.schoolId, query));
    assert.equal(preview.changeType, 'class_transfer');
    assert.ok(preview.affectedClasses.length >= 2);
    denied(await http(previewPath(w.schoolId, query), { session: w.outsider }), 404, [], 'preview is not school-wide');
  });

  test('P0-1 preview substitute_end: only a teacher of the source class may preview', async () => {
    const w = await world();
    const query = { changeType: 'substitute_end', subjectMemberId: w.colleague.user.id, sourceClassId: w.classId };
    assert.equal((await get(w.owner, previewPath(w.schoolId, query))).changeType, 'substitute_end');
    denied(await http(previewPath(w.schoolId, query), { session: w.outsider }), 404);
  });

  test('P0-1 preview guardianship_change and teacher_departure stay scoped to the acted-on class', async () => {
    const w = await world();
    const guardianship = { changeType: 'guardianship_change', subjectMemberId: w.guardian1.user.id, studentId: w.student1 };
    assert.equal((await get(w.owner, previewPath(w.schoolId, guardianship))).changeType, 'guardianship_change');
    denied(await http(previewPath(w.schoolId, guardianship), { session: w.outsider }), 404);
    const departure = { changeType: 'teacher_departure', subjectMemberId: w.colleague.user.id };
    assert.equal((await get(w.owner, previewPath(w.schoolId, departure))).changeType, 'teacher_departure');
    denied(await http(previewPath(w.schoolId, departure), { session: w.outsider }), 404);
  });

  test('P1-2 teaching groups: a guardian sees the group and only their own child roster row', async () => {
    const w = await world();
    const { group } = await termAndGroup(w);
    const listed = await get(w.guardian1, groupsPath(w.schoolId));
    const mine = listed.items.find(item => item.id === group.id);
    assert.ok(mine, 'the group containing the guardian child is visible');
    assert.deepEqual(mine.members.map(member => member.studentId), [w.student1]);
    assert.equal(mine.memberCount, 1);
    assert.equal(mine.canManage, false);
    const teacherView = await get(w.reviewer, groupsPath(w.schoolId));
    assert.deepEqual(teacherView.items.find(item => item.id === group.id).members.map(member => member.studentId).sort(),
      [w.student1, w.student2].sort(), 'teachers keep the full teaching roster');
  });

  test('P1-2 teaching groups: the other guardian sees only their child; an unlinked guardian sees no group', async () => {
    const w = await world();
    const { group } = await termAndGroup(w);
    const other = await get(w.guardian2, groupsPath(w.schoolId));
    assert.deepEqual(other.items.find(item => item.id === group.id).members.map(member => member.studentId), [w.student2]);
    assert.ok(!(await get(w.guardian3, groupsPath(w.schoolId))).items.some(item => item.id === group.id),
      'a guardian without a child in the group sees nothing');
  });

  test('P1-3 privacy: the class teacher lists and reads the request; the requester still reads their own', async () => {
    const w = await world();
    const view = await submitPrivacy(w, w.guardian1);
    const listed = await get(w.owner, requestsPath(w.schoolId));
    assert.ok(listed.items.some(item => item.id === view.id));
    const detail = await get(w.owner, requestsPath(w.schoolId, view.id));
    assert.equal(detail.id, view.id);
    assert.equal(detail.canProcess, true);
    const own = await get(w.guardian1, requestsPath(w.schoolId, view.id));
    assert.equal(own.id, view.id);
    assert.equal(own.canProcess, false);
  });

  test('P1-3 privacy: another class teacher gets no list row, 404 detail and cannot review', async () => {
    const w = await world();
    const view = await submitPrivacy(w, w.guardian1);
    const listed = await get(w.outsider, requestsPath(w.schoolId));
    assert.ok(!listed.items.some(item => item.id === view.id));
    denied(await http(requestsPath(w.schoolId, view.id), { session: w.outsider }), 404);
    denied(await request(w.outsider, `${requestsPath(w.schoolId, view.id)}/review`,
      { expectedVersion: view.version, note: secret('越权复核') }), 404);
  });

  test('P1-3 privacy: a guardian who is not the requester gets 404', async () => {
    const w = await world();
    const view = await submitPrivacy(w, w.guardian1);
    denied(await http(requestsPath(w.schoolId, view.id), { session: w.guardian2 }), 404);
  });

  test('P2-2 privacy review rejects a blank note at the contract boundary', async () => {
    const w = await world();
    const view = await submitPrivacy(w, w.guardian1);
    denied(await request(w.owner, `${requestsPath(w.schoolId, view.id)}/review`,
      { expectedVersion: view.version, note: '   ' }), 400, [], 'a blank note is not a database-level surprise');
  });

  test('P1-4 aid: class teacher and requester see the application; another class teacher gets 404', async () => {
    const w = await world();
    const view = await submitAid(w, w.guardian1);
    assert.ok((await get(w.owner, applications(w.schoolId))).items.some(item => item.id === view.id));
    assert.equal((await get(w.owner, applications(w.schoolId, view.id))).canProcess, true);
    assert.equal((await get(w.guardian1, applications(w.schoolId, view.id))).id, view.id);
    assert.ok(!(await get(w.outsider, applications(w.schoolId))).items.some(item => item.id === view.id));
    denied(await http(applications(w.schoolId, view.id), { session: w.outsider }), 404);
    denied(await request(w.outsider, `${applications(w.schoolId, view.id)}/review`,
      { expectedVersion: view.version, note: secret('越权复核') }), 404);
  });

  test('P1-4 aid: the recorded handler remains able to decide; an outsider cannot', async () => {
    const w = await world();
    const view = await submitAid(w, w.guardian1);
    const reviewed = await post(w.owner, `${applications(w.schoolId, view.id)}/review`,
      { expectedVersion: view.version, note: secret('开始复核') });
    assert.equal(reviewed.status, 'reviewing');
    const decided = await post(w.owner, `${applications(w.schoolId, view.id)}/decide`,
      { expectedVersion: reviewed.version, action: 'decline', reason: secret('材料不足'), remedy: secret('可补交后重申') });
    assert.equal(decided.status, 'declined');
    denied(await request(w.outsider, `${applications(w.schoolId, view.id)}/decide`,
      { expectedVersion: decided.version, action: 'approve', reason: secret('越权决定') }), 404);
  });

  test('P1-1 reports: the class teacher sees the report with reporterName null; the reporter sees their own name', async () => {
    const w = await world();
    const notice = await publishNotice(w);
    const report = await post(w.guardian1, reportNotice(w.schoolId, notice.id), { reason: secret('举报理由') });
    const listed = await get(w.reviewer, reportsPath(w.schoolId));
    const mine = listed.items.find(item => item.id === report.id);
    assert.ok(mine, 'a current teacher of the notice class sees the report');
    assert.equal(mine.reporterName, null, 'the handler never learns the reporter display name');
    assert.equal(mine.canHandle, true);
    const own = await get(w.guardian1, reportsPath(w.schoolId, report.id));
    assert.equal(own.reporterName, w.guardian1.user.displayName, 'the reporter still sees their own name');
  });

  test('P1-1 reports: another class teacher gets no list row and 404 on detail and dismissal', async () => {
    const w = await world();
    const notice = await publishNotice(w);
    const report = await post(w.guardian1, reportNotice(w.schoolId, notice.id), { reason: secret('举报理由') });
    assert.ok(!(await get(w.outsider, reportsPath(w.schoolId))).items.some(item => item.id === report.id));
    denied(await http(reportsPath(w.schoolId, report.id), { session: w.outsider }), 404);
    denied(await request(w.outsider, `${reportsPath(w.schoolId, report.id)}/dismiss`,
      { expectedVersion: report.version, note: secret('越权驳回') }), 404);
    const handled = await post(w.reviewer, `${reportsPath(w.schoolId, report.id)}/dismiss`,
      { expectedVersion: report.version, note: secret('经核实驳回') });
    assert.equal(handled.status, 'dismissed');
  });

  test('P1-1 reports: the notice author still cannot rule on a report about their own notice', async () => {
    const w = await world();
    const notice = await publishNotice(w);
    const report = await post(w.guardian1, reportNotice(w.schoolId, notice.id), { reason: secret('举报理由') });
    denied(await request(w.owner, `${reportsPath(w.schoolId, report.id)}/dismiss`,
      { expectedVersion: report.version, note: secret('作者自裁') }), 404);
  });

  test('P2-7 relationship change: the subject sees their own change but cannot apply or cancel it', async () => {
    const w = await world();
    const created = await post(w.owner, changesPath(w.schoolId), { changeType: 'substitute_end',
      subjectMemberId: w.colleague.user.id, sourceClassId: w.classId, expectedVersion: 1,
      effectiveAt: pastEffective(), basis: secret('代课到期') });
    const listed = await get(w.colleague, changesPath(w.schoolId));
    assert.ok(listed.items.some(item => item.id === created.id), 'the subject reads their own change');
    const detail = await get(w.colleague, changesPath(w.schoolId, created.id));
    assert.equal(detail.canApply, false);
    assert.equal(detail.canCancel, false);
    denied(await request(w.colleague, `${changesPath(w.schoolId, created.id)}/apply`,
      { expectedVersion: created.version }), 404);
    denied(await request(w.colleague, `${changesPath(w.schoolId, created.id)}/cancel`,
      { expectedVersion: created.version }), 404);
  });
});