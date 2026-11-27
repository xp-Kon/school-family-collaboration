import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { after, describe, test } from 'node:test';
import {
  ids, key, school, http, denied, get, post, database, scoped, closeResources,
} from './d3-helpers.mjs';

// Independent acceptance for the backend-review authorization fixes:
// P0-1 relationship-change object scope, P1-1 report conflict of interest,
// P1-5 invitation acceptance subject, P1-6 clinic minimum audience.
// All actors, classes, students, links and notices below are NEW, in the
// runner's temporary cluster. Never repair D1-D3 seed relationships.
const changesPath = (s, id) => `${school(s)}/relationship-changes${id ? `/${id}` : ''}`;
const invitationsPath = (s, id) => `${school(s)}/guardian-invitations${id ? `/${id}` : ''}`;
const recordsPath = (s, id) => `${school(s)}/health-records${id ? `/${id}` : ''}`;
const reportsPath = (s, id) => `${school(s)}/content-reports${id ? `/${id}` : ''}`;
const reportNotice = (s, noticeId) => `${school(s)}/notifications/${noticeId}/report`;
const secret = label => `合成D6-${label}-${key()}`;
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
    for (const [id, name] of [[classId, secret('原班级')], [otherClassId, secret('目标班级')]]) {
      await client.query('INSERT INTO core.classes(school_id,id,name) VALUES ($1,$2,$3)', [schoolId, id, name]);
    }
    const actors = [];
    async function actor(role) {
      const id = key(), displayName = secret(role), token = randomBytes(32).toString('hex');
      const csrfToken = createHmac('sha256', token).update('stsf:csrf:v1').digest('hex');
      await client.query('INSERT INTO auth.accounts(id,actor_key,display_name) VALUES ($1,$2,$3)', [id, `d6-${id}`, displayName]);
      await client.query("INSERT INTO core.memberships(school_id,id,user_id,display_name,role,valid_from) VALUES ($1,$2,$2,$3,$4,now()-interval '1 day')", [schoolId, id, displayName, role]);
      await client.query("INSERT INTO auth.sessions(token_hash,account_id,csrf_hash,expires_at) VALUES ($1,$2,$3,now()+interval '2 hours')", [sha(token), id, sha(csrfToken)]);
      const session = { user: { id, displayName }, actorKey: `d6-${id}`, csrfToken, cookie: `stsf_session=${token}`, tokenHash: sha(token) };
      actors.push(id);
      return session;
    }
    const owner = await actor('teacher'); // teaches classId, authors notices/records
    const outsider = await actor('teacher'); // teaches otherClassId only
    const colleague = await actor('teacher'); // also teaches classId
    const reviewer = await actor('teacher'); // also teaches classId; neither author nor reporter
    const guardian = await actor('guardian');
    // owner: current class; colleague: same class; reviewer: same class;
    // outsider: the transfer target only.
    for (const [teacher, classId_] of [[owner, classId], [colleague, classId], [reviewer, classId], [outsider, otherClassId]]) {
      await client.query("INSERT INTO core.teaching_assignments(school_id,teacher_id,class_id,valid_from) VALUES ($1,$2,$3,now()-interval '1 day')", [schoolId, teacher.user.id, classId_]);
    }
    const studentId = key();
    await client.query('INSERT INTO core.students(school_id,id,class_id,name) VALUES ($1,$2,$3,$4)', [schoolId, studentId, classId, secret('学生')]);
    await client.query("INSERT INTO core.guardian_links(school_id,id,guardian_id,student_id,verified,valid_from) VALUES ($1,$2,$3,$4,true,now()-interval '1 day')", [schoolId, key(), guardian.user.id, studentId]);
    return { schoolId, classId, otherClassId, owner, outsider, colleague, reviewer, guardian, studentId, actorIds: actors };
  });
}

async function unlinkedStudent(w) {
  const studentId = key();
  await adminWork(w.schoolId, client => client.query(
    'INSERT INTO core.students(school_id,id,class_id,name) VALUES ($1,$2,$3,$4)',
    [w.schoolId, studentId, w.classId, secret('待邀请学生')]));
  return studentId;
}
async function publishNotice(w) {
  const notice = await post(w.owner, `${school(w.schoolId)}/notifications`, {
    title: secret('通知标题'), body: secret('通知正文'), kind: 'information', classId: w.classId, dueAt: null,
  });
  const published = await post(w.owner, `${school(w.schoolId)}/notifications/${notice.id}/publish`, { expectedVersion: notice.version });
  assert.equal(published.status, 'published');
  return published;
}
async function changesFor(w, studentId) {
  return (await database('admin').query('SELECT count(*)::int AS total FROM core.relationship_changes WHERE school_id=$1 AND student_id=$2',
    [w.schoolId, studentId])).rows[0].total;
}
const createChange = (w, input, actor = w.owner) => request(actor, changesPath(w.schoolId), input);
const transferInput = (w, extra = {}) => ({ changeType: 'class_transfer', studentId: w.studentId,
  targetClassId: w.otherClassId, expectedVersion: 1, effectiveAt: pastEffective(), basis: secret('转班依据'), ...extra });

describe('D6 review authorization fixes', { concurrency: false }, () => {
  after(closeResources);

  test('P0-1 class transfer: a teacher of another class cannot create it; the current-class teacher still can', async () => {
    const w = await world();
    denied(await createChange(w, transferInput(w), w.outsider), 404, [], 'action-level scope is not school visibility');
    assert.equal(await changesFor(w, w.studentId), 0, 'the denied creation left no row behind');
    const created = await post(w.owner, changesPath(w.schoolId), transferInput(w));
    assert.equal(created.changeType, 'class_transfer');
    assert.equal(created.status, 'pending');
  });

  test('P0-1 substitute end: only a current teacher of the source class may end a colleague assignment', async () => {
    const w = await world();
    const input = { changeType: 'substitute_end', subjectMemberId: w.colleague.user.id, sourceClassId: w.classId,
      expectedVersion: 1, effectiveAt: pastEffective(), basis: secret('代课到期') };
    denied(await createChange(w, input, w.outsider), 404);
    const created = await post(w.owner, changesPath(w.schoolId), input);
    assert.equal(created.changeType, 'substitute_end');
    assert.equal(created.subjectMemberId, w.colleague.user.id);
  });

  test('P0-1 guardianship change: only a teacher of the student current class may end the link', async () => {
    const w = await world();
    const input = { changeType: 'guardianship_change', subjectMemberId: w.guardian.user.id, studentId: w.studentId,
      expectedVersion: 1, effectiveAt: pastEffective(), basis: secret('监护关系终止') };
    denied(await createChange(w, input, w.outsider), 404);
    const created = await post(w.owner, changesPath(w.schoolId), input);
    assert.equal(created.changeType, 'guardianship_change');
  });

  test('P0-1 teacher departure: no common current class means invisible; a shared class authorizes it', async () => {
    const w = await world();
    const input = { changeType: 'teacher_departure', subjectMemberId: w.colleague.user.id,
      expectedVersion: 1, effectiveAt: pastEffective(), basis: secret('离职依据') };
    denied(await createChange(w, input, w.outsider), 404, [], 'the outsider teaches no class the subject teaches');
    const created = await post(w.owner, changesPath(w.schoolId), input);
    assert.equal(created.changeType, 'teacher_departure');
    assert.equal(created.subjectMemberId, w.colleague.user.id);
  });

  test('P0-1 apply re-checks the authorizing teacher: a revoked creator gets 404 and the student stays put', async () => {
    const w = await world();
    const created = await post(w.owner, changesPath(w.schoolId), transferInput(w));
    await adminWork(w.schoolId, client => client.query(
      "UPDATE core.teaching_assignments SET active=false,valid_to=now()-interval '1 second' WHERE school_id=$1 AND teacher_id=$2 AND class_id=$3",
      [w.schoolId, w.owner.user.id, w.classId]));
    denied(await request(w.owner, `${changesPath(w.schoolId, created.id)}/apply`, { expectedVersion: created.version }), 404);
    const stored = (await database('admin').query('SELECT class_id FROM core.students WHERE school_id=$1 AND id=$2',
      [w.schoolId, w.studentId])).rows[0];
    assert.equal(stored.class_id, w.classId, 'the denied apply moved nothing');
    const change = (await database('admin').query('SELECT status FROM core.relationship_changes WHERE school_id=$1 AND id=$2',
      [w.schoolId, created.id])).rows[0];
    assert.equal(change.status, 'pending');
  });

  test('P1-1 report conflict: the notice author cannot rule on a report about their notice, another teacher can', async () => {
    const w = await world();
    const notice = await publishNotice(w);
    const report = await post(w.guardian, reportNotice(w.schoolId, notice.id), { reason: secret('该通知需要复核') });
    assert.equal(report.status, 'pending');
    const body = { expectedVersion: report.version, note: secret('自行驳回试图') };
    denied(await request(w.owner, `${reportsPath(w.schoolId, report.id)}/dismiss`, body), 404, [], 'the author is not an impartial handler');
    denied(await request(w.owner, `${reportsPath(w.schoolId, report.id)}/uphold`, body), 404);
    const handled = await post(w.reviewer, `${reportsPath(w.schoolId, report.id)}/dismiss`, { ...body, note: secret('他人复核驳回') });
    assert.equal(handled.status, 'dismissed');
    assert.equal(handled.handledByName, w.reviewer.user.displayName);
  });

  test('P1-1 report conflict: a teacher reporter cannot rule on their own report either', async () => {
    const w = await world();
    const notice = await publishNotice(w);
    const report = await post(w.colleague, reportNotice(w.schoolId, notice.id), { reason: secret('同班教师举报') });
    assert.equal(report.reporterId, w.colleague.user.id);
    denied(await request(w.colleague, `${reportsPath(w.schoolId, report.id)}/dismiss`,
      { expectedVersion: report.version, note: secret('自报自驳') }), 404);
    const handled = await post(w.reviewer, `${reportsPath(w.schoolId, report.id)}/uphold`, { expectedVersion: report.version, note: secret('维持处理') });
    assert.equal(handled.status, 'upheld');
  });

  test('P1-5 invitation accept: a non-invitee with the token gets 404 and nothing is written', async () => {
    const w = await world();
    const studentId = await unlinkedStudent(w);
    const invitation = await post(w.owner, invitationsPath(w.schoolId), { studentId, guardianAccountKey: w.guardian.actorKey });
    assert.equal(invitation.state, 'pending');
    denied(await request(w.outsider, `${invitationsPath(w.schoolId)}/accept`, { token: invitation.token }), 404, [],
      'teachers are not the addressed guardian');
    const row = (await database('admin').query('SELECT state,version FROM core.guardian_invitations WHERE school_id=$1 AND id=$2',
      [w.schoolId, invitation.id])).rows[0];
    assert.equal(row.state, 'pending');
    assert.equal(row.version, invitation.version);
    const link = (await database('admin').query('SELECT count(*)::int AS total FROM core.guardian_links WHERE school_id=$1 AND guardian_id=$2 AND student_id=$3',
      [w.schoolId, w.guardian.user.id, studentId])).rows[0].total;
    assert.equal(link, 0, 'no guardian link was created by the rejected accept');
  });

  test('P1-5 invitation accept: the invited guardian is the audit subject and the same key replays', async () => {
    const w = await world();
    const studentId = await unlinkedStudent(w);
    const invitation = await post(w.owner, invitationsPath(w.schoolId), { studentId, guardianAccountKey: w.guardian.actorKey });
    const acceptKey = key();
    const accepted = await post(w.guardian, `${invitationsPath(w.schoolId)}/accept`, { token: invitation.token }, acceptKey);
    assert.equal(accepted.state, 'accepted');
    assert.equal(accepted.linkVerified, false);
    const audit = (await database('admin').query(`SELECT actor_id,action FROM core.audit_events WHERE school_id=$1 AND aggregate_id=$2 AND action='guardian.invitation_accepted'`,
      [w.schoolId, invitation.id])).rows;
    assert.equal(audit.length, 1);
    assert.equal(audit[0].actor_id, w.guardian.user.id, 'the real session subject, not a rewritten actor, is audited');
    const outbox = (await database('admin').query(`SELECT actor_id FROM core.outbox WHERE school_id=$1 AND aggregate_id=$2 AND event_type='guardian.invitation_accepted'`,
      [w.schoolId, invitation.id])).rows;
    assert.equal(outbox[0].actor_id, w.guardian.user.id);
    const replay = await post(w.guardian, `${invitationsPath(w.schoolId)}/accept`, { token: invitation.token }, acceptKey);
    assert.deepEqual(replay, accepted, 'the original idempotency key replays the acceptance');
    const keys = (await database('admin').query('SELECT actor_id FROM core.idempotency_keys WHERE actor_id=$1', [w.guardian.user.id])).rows;
    assert.ok(keys.some(row => row.actor_id === w.guardian.user.id), 'the idempotency row belongs to the real caller');
  });

  test('P1-6 clinic records: same-class teachers lose the detail, guardians keep it; other kinds stay class-visible', async () => {
    const w = await world();
    const clinic = await post(w.owner, recordsPath(w.schoolId), { studentId: w.studentId, kind: 'clinic',
      summary: secret('校医交接摘要'), detail: secret('仅限必要交接的诊疗明细') });
    denied(await http(recordsPath(w.schoolId, clinic.id), { session: w.colleague }), 404, [], 'another class teacher cannot read the clinic record');
    const list = await get(w.colleague, recordsPath(w.schoolId));
    assert.ok(!list.items.some(item => item.id === clinic.id), 'the list policy filters it out too');
    const seen = await get(w.guardian, recordsPath(w.schoolId, clinic.id));
    assert.equal(seen.detail, clinic.detail, 'the linked guardian keeps the minimum detail');
    const meal = await post(w.owner, recordsPath(w.schoolId), { studentId: w.studentId, kind: 'meal',
      summary: secret('餐食交接摘要'), detail: secret('餐食明细') });
    const read = await get(w.colleague, recordsPath(w.schoolId, meal.id));
    assert.equal(read.detail, meal.detail, 'non-clinic kinds stay readable by current class teachers');
  });

  });