import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { after, describe, test } from 'node:test';
import { guardianInvitationDisputeEvents, identityAdminEvents } from '../../dist/packages/contracts/src/index.js';
import { ids, key, school, http, denied, get, post, database, scoped, closeResources, login } from './d3-helpers.mjs';

const juniorClass = '20000000-0000-4000-8000-000000000004';
const adminPath = s => `${school(s)}/admin`;
const invitationsPath = (s, id) => `${school(s)}/guardian-invitations${id ? `/${id}` : ''}`;
const disputesPath = s => `${school(s)}/guardian-invitations/disputes`;
const request = (session, path, body, extra = {}) => http(path, { session, method: 'POST', body, ...extra });
const sha = value => createHash('sha256').update(value).digest('hex');
const secret = label => `合成身份-${label}-${key()}`;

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
async function actor(client, schoolId, role, label) {
  const id = key(), displayName = secret(label), token = randomBytes(32).toString('hex');
  const csrfToken = createHmac('sha256', token).update('stsf:csrf:v1').digest('hex');
  const actorKey = `d8-${role}-${id}`;
  await client.query('INSERT INTO auth.accounts(id,actor_key,display_name) VALUES ($1,$2,$3)', [id, actorKey, displayName]);
  await client.query("INSERT INTO core.memberships(school_id,id,user_id,display_name,role) VALUES ($1,$2,$2,$3,$4)", [schoolId, id, displayName, role]);
  await client.query('INSERT INTO auth.sessions(token_hash,account_id,csrf_hash,expires_at) VALUES ($1,$2,$3,now()+interval \'2 hours\')', [sha(token), id, sha(csrfToken)]);
  return { user: { id, displayName }, actorKey, csrfToken, cookie: `stsf_session=${token}`, tokenHash: sha(token) };
}
async function world(schoolId = ids.schoolA, stage = 'primary', grade = 1) {
  return adminWork(schoolId, async client => {
    const classId = key();
    await client.query('INSERT INTO core.classes(school_id,id,name,stage,grade) VALUES ($1,$2,$3,$4,$5)',
      [schoolId, classId, secret('班级'), stage, grade]);
    const teacher = await actor(client, schoolId, 'teacher', '教师');
    const guardian = await actor(client, schoolId, 'guardian', '家长');
    const guardian2 = await actor(client, schoolId, 'guardian', '其他家长');
    const studentId = key();
    await client.query('INSERT INTO core.students(school_id,id,class_id,name) VALUES ($1,$2,$3,$4)',
      [schoolId, studentId, classId, secret('学生')]);
    await client.query('INSERT INTO core.teaching_assignments(school_id,teacher_id,class_id) VALUES ($1,$2,$3)',
      [schoolId, teacher.user.id, classId]);
    return { schoolId, classId, studentId, teacher, guardian, guardian2 };
  });
}
const member = (session, schoolId = ids.schoolA) => session.memberships.find(item => item.schoolId === schoolId);
const notification = (classId, label) => ({ title: secret(label), body: '仅用于身份验收的合成正文。', kind: 'information', classId, dueAt: null });

async function studentWorld(schoolId = ids.schoolA) {
  return adminWork(schoolId, async client => {
    const classId = key();
    await client.query("INSERT INTO core.classes(school_id,id,name,stage,grade) VALUES ($1,$2,$3,'primary',4)",
      [schoolId, classId, secret('学生班级')]);
    const student = await actor(client, schoolId, 'student', '学生本人');
    const studentId = key();
    await client.query('INSERT INTO core.students(school_id,id,class_id,name) VALUES ($1,$2,$3,$4)',
      [schoolId, studentId, classId, secret('本人姓名')]);
    await client.query('INSERT INTO core.student_accounts(school_id,student_id,user_id) VALUES ($1,$2,$3)',
      [schoolId, studentId, student.user.id]);
    const first = await actor(client, schoolId, 'guardian', '监护人一');
    const second = await actor(client, schoolId, 'guardian', '监护人二');
    for (const guardian of [first, second]) {
      await client.query('INSERT INTO core.guardian_links(school_id,id,guardian_id,student_id,verified) VALUES ($1,$2,$3,$4,true)',
        [schoolId, key(), guardian.user.id, studentId]);
    }
    const otherStudent = key();
    await client.query('INSERT INTO core.students(school_id,id,class_id,name) VALUES ($1,$2,$3,$4)',
      [schoolId, otherStudent, classId, secret('同班同学')]);
    const outsider = await actor(client, schoolId, 'guardian', '别家监护人');
    await client.query('INSERT INTO core.guardian_links(school_id,id,guardian_id,student_id,verified) VALUES ($1,$2,$3,$4,true)',
      [schoolId, key(), outsider.user.id, otherStudent]);
    return { schoolId, classId, student, studentId, first, second, outsider };
  });
}

describe('D8 identity, grade scope, account lifecycle and invitation disputes', { concurrency: false }, () => {
  after(closeResources);

  test('seeded identities expose the expected role, capability and class scope', async () => {
    const admin = await login('admin-a');
    const adminMember = member(admin);
    assert.equal(adminMember.role, 'school_admin');
    assert.equal(adminMember.capability, 'teacher');
    assert.deepEqual(adminMember.gradeScopes, []);
    assert.ok(adminMember.classIds.includes(juniorClass), 'school administrators see every class');

    const lead = await login('grade-lead-a');
    const leadMember = member(lead);
    assert.equal(leadMember.role, 'grade_lead');
    assert.equal(leadMember.capability, 'teacher');
    assert.ok(leadMember.classIds.includes(ids.classA));
    assert.ok(leadMember.classIds.includes(ids.classAOther));
    assert.ok(!leadMember.classIds.includes(juniorClass));
    assert.deepEqual(leadMember.gradeScopes.map(scope => [scope.stage, scope.grade]), [['primary', 1]]);

    const health = await login('health-a');
    assert.equal(member(health).capability, 'health_worker');
    assert.ok(member(health).classIds.includes(juniorClass));

    const student = await login('student-a');
    assert.equal(member(student).capability, 'student');
    assert.deepEqual(member(student).classIds, [ids.classA]);

    const committee = await login('committee-a');
    assert.equal(member(committee).capability, 'guardian');
    assert.ok(member(committee).classIds.includes(juniorClass));
    assert.ok(!member(committee).classIds.includes(ids.classA));

    const actors = await http('/v1/demo/actors');
    assert.equal(actors.status, 200);
    const keys = actors.data.actors.map(item => item.key);
    for (const keyValue of ['admin-a', 'admin-b', 'grade-lead-a', 'health-a', 'committee-a', 'student-a']) assert.ok(keys.includes(keyValue));
    assert.equal(actors.data.actors.find(item => item.key === 'student-a').role, 'student');
  });

  test('grade leads see and write only their stage/grade; administrators see the whole school', async () => {
    const lead = await login('grade-lead-a');
    const context = await get(lead, `${school(ids.schoolA)}/context`);
    const classIds = context.classes.map(item => item.id);
    assert.ok(classIds.includes(ids.classA) && classIds.includes(ids.classAOther));
    assert.ok(!classIds.includes(juniorClass));
    assert.ok(context.students.every(item => classIds.includes(item.classId)));
    for (const id of [ids.studentA, ids.studentA2, ids.studentAOther]) assert.ok(context.students.some(item => item.id === id));

    const allowed = await post(lead, `${school(ids.schoolA)}/notifications`, notification(ids.classA, '年级内通知'));
    assert.equal(allowed.classId, ids.classA);
    denied(await request(lead, `${school(ids.schoolA)}/notifications`, notification(juniorClass, '跨年级通知')), 404);
    denied(await request(lead, `${school(ids.schoolB)}/notifications`, notification(ids.classB, '跨校通知')), 404);

    const admin = await login('admin-a');
    const schoolWide = await post(admin, `${school(ids.schoolA)}/notifications`, notification(juniorClass, '全校通知'));
    assert.equal(schoolWide.classId, juniorClass);
    const junior = (await get(admin, `${school(ids.schoolA)}/context`)).classes.find(item => item.id === juniorClass);
    assert.deepEqual([junior.stage, junior.grade], ['junior', 1]);

    const health = await login('health-a');
    denied(await request(health, `${school(ids.schoolA)}/notifications`, notification(ids.classA, '校医越权通知')), 404);
    denied(await http(adminPath(ids.schoolB) + '/overview', { session: lead }), 404);
  });

  test('health staff record handovers school-wide but gain no teaching authority', async () => {
    const health = await login('health-a');
    const context = await get(health, `${school(ids.schoolA)}/context`);
    assert.ok(context.students.some(item => item.id === ids.studentAOther), 'health staff see the school roster needed for handovers');
    const summary = secret('校医交接');
    const record = await post(health, `${school(ids.schoolA)}/health-records`, {
      studentId: ids.studentAOther, kind: 'meal', summary, detail: '合成身份验收：仅记录交接所需信息。',
    });
    assert.equal(record.studentId, ids.studentAOther);

    const ownList = await get(health, `${school(ids.schoolA)}/health-records?limit=50`);
    assert.ok(ownList.items.some(item => item.summary === summary));
    const teacher = await login('teacher-a');
    const teacherList = await get(teacher, `${school(ids.schoolA)}/health-records?limit=50`);
    assert.ok(!teacherList.items.some(item => item.summary === summary), 'a teacher outside the student class cannot read the handover');
    denied(await http(`${school(ids.schoolA)}/health-records/${record.id}`, { session: teacher }), 404);
    denied(await http(adminPath(ids.schoolA) + '/overview', { session: health }), 404);
  });

  test('student workspace returns only the linked student and guardians', async () => {
    const w = await studentWorld();
    const self = await get(w.student, `${school(w.schoolId)}/student-self`);
    assert.equal(self.student.id, w.studentId);
    assert.equal(self.student.classId, w.classId);
    assert.deepEqual([self.student.stage, self.student.grade], ['primary', 4]);
    assert.deepEqual(self.guardians.map(item => item.displayName).sort(), [w.first.user.displayName, w.second.user.displayName].sort());
    assert.ok(self.guardians.every(item => item.verified === true));
    assert.ok(!self.guardians.some(item => item.displayName === w.outsider.user.displayName));

    const context = await get(w.student, `${school(w.schoolId)}/context`);
    assert.deepEqual(context.classes.map(item => item.id), [w.classId]);
    assert.deepEqual(context.students.map(item => item.id), [w.studentId]);

    const teacher = await login('teacher-a');
    denied(await http(`${school(w.schoolId)}/student-self`, { session: teacher }), 404);
    denied(await http(adminPath(w.schoolId) + '/overview', { session: w.student }), 404);
  });

  test('administrators assign and remove grade scopes; non-admins and non-grade-lead targets fail closed', async () => {
    const w = await adminWork(ids.schoolA, async client => {
      const gradeLead = await actor(client, ids.schoolA, 'grade_lead', '新建年级负责人');
      const classId = key();
      await client.query("INSERT INTO core.classes(school_id,id,name,stage,grade) VALUES ($1,$2,$3,'primary',2)",
        [ids.schoolA, classId, secret('二年级班级')]);
      return { gradeLead, classId };
    });
    const admin = await login('admin-a');
    let overview = await get(admin, `${adminPath(ids.schoolA)}/overview`);
    assert.ok(overview.classes.some(item => item.id === w.classId && item.stage === 'primary' && item.grade === 2));
    assert.ok(!overview.members.find(item => item.userId === w.gradeLead.user.id).gradeScopes.length);

    const assigned = await post(admin, `${adminPath(ids.schoolA)}/members/${w.gradeLead.user.id}/grade-assignments`,
      { stage: 'primary', grade: 2 });
    assert.equal(assigned.active, true);
    const leadContext = await get(w.gradeLead, `${school(ids.schoolA)}/context`);
    assert.ok(leadContext.classes.some(item => item.id === w.classId));
    assert.ok(!leadContext.classes.some(item => item.id === ids.classA || item.id === juniorClass));
    const allowed = await post(w.gradeLead, `${school(ids.schoolA)}/notifications`, notification(w.classId, '本年级通知'));
    assert.equal(allowed.classId, w.classId);

    denied(await request((await login('grade-lead-a')), `${adminPath(ids.schoolA)}/members/${w.gradeLead.user.id}/grade-assignments`,
      { stage: 'primary', grade: 3 }), 404);
    denied(await request(admin, `${adminPath(ids.schoolA)}/members/${(await login('health-a')).user.id}/grade-assignments`,
      { stage: 'primary', grade: 3 }), 404);

    await post(admin, `${adminPath(ids.schoolA)}/members/${w.gradeLead.user.id}/grade-assignments/remove`, { stage: 'primary', grade: 2 });
    const after = await get(w.gradeLead, `${school(ids.schoolA)}/context`);
    assert.deepEqual(after.classes, []);
    denied(await request(admin, `${adminPath(ids.schoolA)}/members/${w.gradeLead.user.id}/grade-assignments/remove`,
      { stage: 'primary', grade: 2 }), 409);
    overview = await get(admin, `${adminPath(ids.schoolA)}/overview`);
    const scopes = overview.members.find(item => item.userId === w.gradeLead.user.id).gradeScopes;
    assert.ok(scopes.some(scope => scope.stage === 'primary' && scope.grade === 2 && scope.active === false));
  });

  test('account deactivation removes the last membership session and reactivation restores login', async () => {
    const admin = await login('admin-a');
    const committee = await login('committee-a');
    const overview = await get(admin, `${adminPath(ids.schoolA)}/overview`);
    const row = overview.members.find(item => item.userId === committee.user.id);
    assert.equal(row.role, 'parent_committee');
    let deactivated = false;
    try {
      denied(await request(admin, `${adminPath(ids.schoolA)}/members/${committee.user.id}/deactivate`,
        { expectedVersion: row.version + 5, reason: '合成版本冲突' }), 409);
      denied(await request(admin, `${adminPath(ids.schoolA)}/members/${admin.user.id}/deactivate`,
        { expectedVersion: overview.members.find(item => item.userId === admin.user.id).version, reason: '合成自停用' }), 400);
      denied(await request((await login('grade-lead-a')), `${adminPath(ids.schoolA)}/members/${committee.user.id}/deactivate`,
        { expectedVersion: row.version, reason: '合成越权' }), 404);

      const reason = secret('账号停用原因');
      const result = await post(admin, `${adminPath(ids.schoolA)}/members/${committee.user.id}/deactivate`,
        { expectedVersion: row.version, reason });
      deactivated = true;
      assert.equal(result.version, row.version + 1);
      denied(await http(`${school(ids.schoolA)}/context`, { session: committee }), 401);
      const deniedLogin = await http('/v1/demo/login', { method: 'POST', body: { actorKey: 'committee-a' } });
      denied(deniedLogin, 404);
      const actors = await http('/v1/demo/actors');
      assert.ok(!actors.data.actors.some(item => item.key === 'committee-a'));

      const reactivated = await post(admin, `${adminPath(ids.schoolA)}/members/${committee.user.id}/reactivate`,
        { expectedVersion: result.version, reason: secret('账号恢复原因') });
      deactivated = false;
      assert.equal(reactivated.version, result.version + 1);
      const restored = await login('committee-a');
      assert.equal(member(restored).role, 'parent_committee');
      assert.equal((await http(`${school(ids.schoolA)}/context`, { session: restored })).status, 200);

      const events = (await database('admin').query(
        'SELECT action,reason FROM core.member_admin_events WHERE school_id=$1 AND target_user_id=$2 ORDER BY created_at',
        [ids.schoolA, committee.user.id])).rows;
      assert.deepEqual(events.map(item => item.action), ['member_deactivated', 'member_reactivated']);
      assert.equal(events[0].reason, reason);
      const lifecycle = (await database('admin').query(
        'SELECT event_type FROM core.outbox WHERE school_id=$1 AND aggregate_id=$2 ORDER BY created_at',
        [ids.schoolA, committee.user.id])).rows.map(item => item.event_type);
      assert.deepEqual(lifecycle, [identityAdminEvents[0], identityAdminEvents[1]]);
    } finally {
      if (deactivated) {
        const current = (await database('admin').query(
          'SELECT version FROM core.memberships WHERE school_id=$1 AND user_id=$2', [ids.schoolA, committee.user.id])).rows[0];
        await post(admin, `${adminPath(ids.schoolA)}/members/${committee.user.id}/reactivate`,
          { expectedVersion: current.version, reason: '测试清理：恢复合成身份' });
      }
    }
  });

  test('rejected invitations can be disputed once and only a school administrator resolves them', async () => {
    const w = await world();
    const invitation = await post(w.teacher, invitationsPath(w.schoolId),
      { studentId: w.studentId, guardianAccountKey: w.guardian.actorKey });
    await post(w.guardian, `${invitationsPath(w.schoolId)}/accept`, { token: invitation.token });
    const rejected = await post(w.teacher, `${invitationsPath(w.schoolId, invitation.id)}/review`,
      { expectedVersion: invitation.version + 1, approve: false, note: secret('核验不符') });
    assert.equal(rejected.state, 'revoked');
    const reason = secret('争议理由');
    const dispute = await post(w.guardian, `${invitationsPath(w.schoolId, invitation.id)}/dispute`, { reason });
    assert.equal(dispute.state, 'open');
    assert.equal(dispute.studentName, invitation.studentName);
    assert.equal(dispute.version, 1);

    denied(await request(w.guardian, `${invitationsPath(w.schoolId, invitation.id)}/dispute`, { reason: secret('重复争议') }), 409);
    const own = await get(w.guardian, disputesPath(w.schoolId));
    assert.ok(own.items.some(item => item.id === dispute.id && item.reason === reason));
    const other = await get(w.guardian2, disputesPath(w.schoolId));
    assert.ok(!other.items.some(item => item.id === dispute.id), 'another guardian cannot read the dispute');
    const teacherList = await get(w.teacher, disputesPath(w.schoolId));
    assert.ok(!teacherList.items.some(item => item.id === dispute.id), 'teachers do not resolve identity disputes');

    denied(await request(w.teacher, `${adminPath(w.schoolId)}/guardian-invitation-disputes/${dispute.id}/resolve`,
      { expectedVersion: dispute.version, approve: true }), 404);
    denied(await request(w.guardian, `${adminPath(w.schoolId)}/guardian-invitation-disputes/${dispute.id}/resolve`,
      { expectedVersion: dispute.version, approve: true }), 404);
    const admin = await login('admin-a');
    denied(await request(admin, `${adminPath(w.schoolId)}/guardian-invitation-disputes/${dispute.id}/resolve`,
      { expectedVersion: dispute.version + 4, approve: true }), 409);
    const note = secret('管理员复核');
    const approved = await post(admin, `${adminPath(w.schoolId)}/guardian-invitation-disputes/${dispute.id}/resolve`,
      { expectedVersion: dispute.version, approve: true, note });
    assert.equal(approved.state, 'approved');
    assert.equal(approved.decisionNote, note);
    assert.equal(approved.reviewedByName, admin.user.displayName);

    const invitationRow = (await database('admin').query(
      'SELECT state,review_approved,version FROM core.guardian_invitations WHERE school_id=$1 AND id=$2',
      [w.schoolId, invitation.id])).rows[0];
    assert.deepEqual([invitationRow.state, invitationRow.review_approved], ['accepted', true]);
    const link = (await database('admin').query(
      'SELECT verified,active,revoked_at FROM core.guardian_links WHERE school_id=$1 AND guardian_id=$2 AND student_id=$3',
      [w.schoolId, w.guardian.user.id, w.studentId])).rows[0];
    assert.deepEqual([link.verified, link.active, link.revoked_at], [true, true, null]);
    denied(await request(admin, `${adminPath(w.schoolId)}/guardian-invitation-disputes/${dispute.id}/resolve`,
      { expectedVersion: approved.version, approve: false }), 409);

    const second = await world();
    const secondInvitation = await post(second.teacher, invitationsPath(second.schoolId),
      { studentId: second.studentId, guardianAccountKey: second.guardian.actorKey });
    await post(second.guardian, `${invitationsPath(second.schoolId)}/accept`, { token: secondInvitation.token });
    await post(second.teacher, `${invitationsPath(second.schoolId, secondInvitation.id)}/review`,
      { expectedVersion: secondInvitation.version + 1, approve: false });
    const secondDispute = await post(second.guardian, `${invitationsPath(second.schoolId, secondInvitation.id)}/dispute`,
      { reason: secret('第二次争议') });
    const rejectedDispute = await post(admin, `${adminPath(second.schoolId)}/guardian-invitation-disputes/${secondDispute.id}/resolve`,
      { expectedVersion: secondDispute.version, approve: false, note: secret('维持驳回') });
    assert.equal(rejectedDispute.state, 'rejected');
    const secondLink = (await database('admin').query(
      'SELECT active,verified FROM core.guardian_links WHERE school_id=$1 AND guardian_id=$2 AND student_id=$3',
      [second.schoolId, second.guardian.user.id, second.studentId])).rows[0];
    assert.deepEqual([secondLink.active, secondLink.verified], [false, false]);

    const stored = (await database('admin').query(
      'SELECT event_type FROM core.outbox WHERE school_id=$1 AND aggregate_id=$2 ORDER BY created_at',
      [w.schoolId, dispute.id])).rows.map(item => item.event_type);
    assert.deepEqual(stored, [...guardianInvitationDisputeEvents]);
    const serialized = JSON.stringify((await database('admin').query(
      'SELECT payload FROM core.outbox WHERE school_id=$1 AND aggregate_id=$2', [w.schoolId, dispute.id])).rows);
    assert.ok(!serialized.includes(reason), 'dispute reason never enters the outbox payload');
  });

  test('new identity tables force RLS and keep the command as the only write path', async () => {
    const tables = ['grade_assignments', 'student_accounts', 'member_admin_events', 'guardian_invitation_disputes'];
    const catalog = (await database('admin').query(`SELECT c.relname,c.relrowsecurity,c.relforcerowsecurity,
      has_table_privilege('stsf_worker',c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE') AS worker_any,
      has_table_privilege('stsf_app',c.oid,'INSERT,UPDATE,DELETE,TRUNCATE') AS app_mutate,
      has_table_privilege('stsf_app',c.oid,'SELECT') AS app_select
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='core' AND c.relname=ANY($1::text[])`,
      [tables])).rows;
    assert.equal(catalog.length, tables.length);
    for (const table of catalog) {
      assert.equal(table.relrowsecurity, true, table.relname);
      assert.equal(table.relforcerowsecurity, true, table.relname);
      assert.equal(table.worker_any, false, table.relname);
      assert.equal(table.app_mutate, false, table.relname);
      assert.equal(table.app_select, true, table.relname);
    }
    const functions = (await database('admin').query(`SELECT p.proname,p.prosecdef,p.proconfig,
      has_function_privilege('stsf_worker',p.oid,'EXECUTE') AS worker_execute,
      has_function_privilege('stsf_app',p.oid,'EXECUTE') AS app_execute
      FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
      WHERE n.nspname='core' AND p.proname IN ('member_admin_command','grade_assignment_command',
        'guardian_invitation_dispute_command','guardian_invitation_dispute_context','student_self_context')`)).rows;
    assert.equal(functions.length, 5);
    for (const fn of functions) {
      assert.equal(fn.prosecdef, true, fn.proname);
      assert.equal(fn.worker_execute, false, fn.proname);
      assert.equal(fn.app_execute, true, fn.proname);
      assert.ok(fn.proconfig.some(value => /^search_path=pg_catalog,\s*core$/.test(value)), fn.proname);
    }
    await assert.rejects(scoped(await login('admin-a'), ids.schoolA, client => client.query(
      "UPDATE core.memberships SET role='school_admin' WHERE school_id=$1 AND user_id=$2", [ids.schoolA, ids.studentA]), 'app'),
      error => error.code === '42501');
    await assert.rejects(scoped(await login('admin-a'), ids.schoolA, client => client.query(
      "INSERT INTO core.grade_assignments(school_id,id,user_id,stage,grade) VALUES ($1,$2,$3,'primary',4)",
      [ids.schoolA, key(), '40000000-0000-4000-8000-000000000009']), 'app'),
      error => error.code === '42501');
  });
});