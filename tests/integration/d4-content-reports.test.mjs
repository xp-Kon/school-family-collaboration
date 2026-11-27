import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { randomBytes } from 'node:crypto';
import { after, describe, test } from 'node:test';
import {
  ids, key, school, http, denied, get, post, database, scoped, quote,
  auditFailure, drain, closeResources,
} from './d3-helpers.mjs';

// Independent acceptance for UC-07 content reports (FR-16 minimal loop). All
// actors, classes, students and links below are NEW, in the runner's temporary
// cluster. Never repair D1-D3 seed relationships or touch a dev DB.
const reportsPath = (s, reportId) => `${school(s)}/content-reports${reportId ? `/${reportId}` : ''}`;
const reportNotice = (s, noticeId) => `${school(s)}/notifications/${noticeId}/report`;
const newTables = ['content_reports'];
const secret = label => `合成UC07-${label}-${key()}`;
const sha = value => createHash('sha256').update(value).digest('hex');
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
async function world(schoolId = ids.schoolA, { teaching = true } = {}) {
  return adminWork(schoolId, async client => {
    const classId = key();
    await client.query('INSERT INTO core.classes(school_id,id,name) VALUES ($1,$2,$3)', [schoolId, classId, secret('示例班级')]);
    const actors = [];
    async function actor(role) {
      const id = key(), displayName = secret(role), token = randomBytes(32).toString('hex');
      const csrfToken = createHmac('sha256', token).update('stsf:csrf:v1').digest('hex');
      await client.query('INSERT INTO auth.accounts(id,actor_key,display_name) VALUES ($1,$2,$3)', [id, `uc07-${id}`, displayName]);
      await client.query("INSERT INTO core.memberships(school_id,id,user_id,display_name,role,valid_from) VALUES ($1,$2,$2,$3,$4,now()-interval '1 day')", [schoolId, id, displayName, role]);
      await client.query("INSERT INTO auth.sessions(token_hash,account_id,csrf_hash,expires_at) VALUES ($1,$2,$3,now()+interval '2 hours')", [sha(token), id, sha(csrfToken)]);
      const session = { user: { id, displayName }, csrfToken, cookie: `stsf_session=${token}`, tokenHash: sha(token) };
      actors.push(id);
      return session;
    }
    const teacher = await actor('teacher');
    const teacher2 = await actor('teacher');
    // Notices are authored here so the handler below is never the notice
    // author (P1-1 conflict-of-interest rule).
    const author = await actor('teacher');
    const guardian = await actor('guardian');
    if (teaching) await client.query("INSERT INTO core.teaching_assignments(school_id,teacher_id,class_id,valid_from) VALUES ($1,$2,$3,now()-interval '1 day')", [schoolId, teacher.user.id, classId]);
    if (teaching) await client.query("INSERT INTO core.teaching_assignments(school_id,teacher_id,class_id,valid_from) VALUES ($1,$2,$3,now()-interval '1 day')", [schoolId, author.user.id, classId]);
    // P1-1 scope: the second teacher also teaches the notice class, so the RLS
    // worklist assertion stays a class-teacher assertion.
    if (teaching) await client.query("INSERT INTO core.teaching_assignments(school_id,teacher_id,class_id,valid_from) VALUES ($1,$2,$3,now()-interval '1 day')", [schoolId, teacher2.user.id, classId]);
    const studentId = key();
    await client.query('INSERT INTO core.students(school_id,id,class_id,name) VALUES ($1,$2,$3,$4)', [schoolId, studentId, classId, secret('学生')]);
    await client.query("INSERT INTO core.guardian_links(school_id,id,guardian_id,student_id,verified,valid_from) VALUES ($1,$2,$3,$4,true,now()-interval '1 day')", [schoolId, key(), guardian.user.id, studentId]);
    return { schoolId, classId, teacher, teacher2, author, guardian, studentId, actorIds: actors };
  });
}
const publish = async (w, overrides = {}) => {
  const notice = await post(w.author, `${school(w.schoolId)}/notifications`, {
    title: secret('通知标题'), body: secret('通知正文'), kind: 'information', classId: w.classId, dueAt: null, ...overrides,
  });
  assert.equal(notice.status, 'draft');
  const published = await post(w.author, `${school(w.schoolId)}/notifications/${notice.id}/publish`, { expectedVersion: notice.version });
  assert.equal(published.status, 'published');
  return published;
};
async function metadata(w, aggregateId) {
  const result = {};
  for (const table of ['audit_events', 'outbox', 'idempotency_keys']) {
    const clause = table === 'idempotency_keys' ? 'actor_id=ANY($1::uuid[])' : 'aggregate_id=$1';
    result[table] = (await database('admin').query(`SELECT to_jsonb(t) AS row FROM core.${quote(table)} t WHERE ${clause} ORDER BY to_jsonb(t)::text`,
      [table === 'idempotency_keys' ? w.actorIds : aggregateId])).rows.map(row => row.row);
  }
  return result;
}
async function sqlRows(actor, schoolId, table) {
  assert.ok(newTables.includes(table));
  return scoped(actor, schoolId, async client => (await client.query(`SELECT to_jsonb(t) AS row FROM core.${quote(table)} t`)).rows.map(row => row.row));
}

describe('D4 independent UC-07 content reports', { concurrency: false }, () => {
  after(closeResources);

  test('report lifecycle: guardian reports a visible notice, teacher dismisses with a written note', async () => {
    const w = await world();
    const notice = await publish(w);
    const reason = secret('该通知与班级安排不符，请复核');
    const reported = await post(w.guardian, reportNotice(w.schoolId, notice.id), { reason });
    assert.equal(reported.status, 'pending');
    assert.equal(reported.reason, reason);
    assert.equal(reported.reporterId, w.guardian.user.id);
    assert.equal(reported.canHandle, false, 'a reporter never sees handler affordances');
    const listed = await get(w.teacher, reportsPath(w.schoolId));
    const mine = listed.items.find(item => item.id === reported.id);
    assert.ok(mine, 'same-school teachers share the report worklist');
    assert.equal(mine.canHandle, true);
    const own = await get(w.guardian, reportsPath(w.schoolId));
    assert.equal(own.items.length, 1, 'guardians see only their own reports');
    assert.equal(own.items[0].id, reported.id);
    assert.equal(own.items[0].canHandle, false, 'a guardian list never exposes teacher actions');
    denied(await request(w.guardian, `${reportsPath(w.schoolId, reported.id)}/dismiss`,
      { expectedVersion: reported.version, note: secret('自查说明') }), 404, [], 'reporters can never handle reports');
    denied(await request(w.teacher, `${reportsPath(w.schoolId, reported.id)}/dismiss`,
      { expectedVersion: reported.version, note: '' }), 400, [], 'a dismissal requires a written note');
    const dismissed = await post(w.teacher, `${reportsPath(w.schoolId, reported.id)}/dismiss`,
      { expectedVersion: reported.version, note: secret('经核实通知内容无误，予以驳回') });
    assert.equal(dismissed.status, 'dismissed');
    assert.equal(dismissed.version, reported.version + 1);
    assert.equal(dismissed.handledByName, w.teacher.user.displayName);
    assert.ok(dismissed.handleNote);
    const effects = await metadata(w, reported.id);
    assert.equal(effects.audit_events.length, 2, 'reported + dismissed');
    assert.deepEqual(effects.outbox.map(event => event.event_type).sort(), ['content.report_dismissed', 'content.reported'].sort());
    for (const value of Object.values(effects).flat()) {
      assert.ok(!JSON.stringify(value).includes(reason), 'audit/outbox/idempotency stay metadata-only');
      assert.ok(!JSON.stringify(value).includes('予以驳回'), 'the handling note never travels through events');
    }
    await drain();
    const queued = (await database('admin').query('SELECT status FROM core.outbox WHERE aggregate_id=$1', [reported.id])).rows;
    assert.equal(queued.length, 2);
    assert.ok(queued.every(event => event.status === 'completed'), 'worker acknowledges every declared content report event');
  });

  test('a teacher may report only notices of classes they teach', async () => {
    const w = await world();
    const notice = await publish(w);
    const outside = await world(ids.schoolA, { teaching: false });
    denied(await request(outside.teacher, reportNotice(w.schoolId, notice.id), { reason: secret('教师越权举报') }), 404, [],
      'a teacher who cannot see the notice cannot report it');
    const reported = await post(w.teacher, reportNotice(w.schoolId, notice.id), { reason: secret('任教教师举报') });
    assert.equal(reported.status, 'pending');
    assert.equal(reported.reporterId, w.teacher.user.id);
  });

  test('cross-school callers and unknown notices get the uniform invisible result', async () => {
    const w = await world(), other = await world(ids.schoolB);
    const notice = await publish(w);
    const reason = secret('申请复核');
    const reported = await post(w.guardian, reportNotice(w.schoolId, notice.id), { reason });
    denied(await request(other.guardian, reportNotice(w.schoolId, notice.id), { reason }), 404, [],
      'another school guardian cannot report this notice');
    denied(await request(other.teacher, `${reportsPath(w.schoolId, reported.id)}/dismiss`,
      { expectedVersion: reported.version, note: secret('他校处理') }), 404, [], 'cross-school handling is invisible');
    denied(await http(reportsPath(w.schoolId), { session: other.teacher }), 404, [], 'cross-school list is invisible');
    denied(await request(w.guardian, reportNotice(w.schoolId, key()), { reason }), 404, [], 'an unknown notice is invisible');
    denied(await request(w.guardian, reportNotice(other.schoolId, key()), { reason }), 404, [], 'a foreign school is invisible');
    const guardianRows = await sqlRows(w.guardian, w.schoolId, 'content_reports');
    assert.equal(guardianRows.length, 1, 'SQL RLS shows a reporter only their own report');
    const teacherRows = await sqlRows(w.teacher2, w.schoolId, 'content_reports');
    assert.ok(teacherRows.some(row => row.id === reported.id), 'same-school teachers see the school scope through RLS');
    assert.ok(teacherRows.every(row => row.school_id === w.schoolId), 'the school scope never crosses tenants');
    const otherRows = await sqlRows(other.guardian, other.schoolId, 'content_reports');
    assert.ok(!otherRows.some(row => row.id === reported.id), 'cross-school SQL isolation keeps the other tenant out');
  });

  test('one report per notice per reporter: idempotent replay, distinct-key conflict', async () => {
    const w = await world();
    const notice = await publish(w);
    const reason = secret('重复举报检查');
    const reportKey = key();
    const reported = await post(w.guardian, reportNotice(w.schoolId, notice.id), { reason }, reportKey);
    const effects = await metadata(w, reported.id);
    assert.deepEqual(await post(w.guardian, reportNotice(w.schoolId, notice.id), { reason }, reportKey), reported, 'same key replays identically');
    assert.deepEqual(await metadata(w, reported.id), effects, 'replay writes nothing');
    denied(await request(w.guardian, reportNotice(w.schoolId, notice.id), { reason: secret('不同理由') }, { idempotencyKey: reportKey }), 409, [],
      'same key with a different body conflicts');
    denied(await request(w.guardian, reportNotice(w.schoolId, notice.id), { reason: secret('第二次举报') }), 409, [],
      'a distinct second report on the same notice conflicts');
    const effectsAfter = await metadata(w, reported.id);
    assert.equal(effectsAfter.audit_events.length, effects.audit_events.length, 'conflicts have zero side effects');
    for (const idempotencyKey of [null, '', 'x'.repeat(129)]) {
      denied(await request(w.guardian, reportNotice(w.schoolId, notice.id), { reason }, { idempotencyKey }), 400, [],
        'malformed keys fail closed before object effects');
    }
  });

  test('dismissal honors optimistic versions and terminal states reject further writes', async () => {
    const w = await world();
    const notice = await publish(w);
    const reported = await post(w.guardian, reportNotice(w.schoolId, notice.id), { reason: secret('举报') });
    const dismissed = await post(w.teacher, `${reportsPath(w.schoolId, reported.id)}/dismiss`,
      { expectedVersion: reported.version, note: secret('已核实，驳回') });
    assert.equal(dismissed.status, 'dismissed');
    denied(await request(w.teacher, `${reportsPath(w.schoolId, reported.id)}/dismiss`,
      { expectedVersion: reported.version, note: secret('过期版本') }), 409, [], 'stale versions conflict');
    denied(await request(w.teacher, `${reportsPath(w.schoolId, reported.id)}/dismiss`,
      { expectedVersion: dismissed.version, note: secret('重复处理') }), 409, [], 'terminal states reject further writes');
    denied(await request(w.teacher, `${reportsPath(w.schoolId, reported.id)}/dismiss`,
      { expectedVersion: 0, note: secret('非法版本') }), 400);
    denied(await request(w.teacher, `${reportsPath(w.schoolId, key())}/dismiss`,
      { expectedVersion: 1, note: secret('未知举报') }), 404, [], 'an unknown report is invisible');
  });

  test('reason bounds and audit faults roll back the whole report write', async () => {
    const w = await world();
    const notice = await publish(w);
    denied(await request(w.guardian, reportNotice(w.schoolId, notice.id), { reason: '' }), 400, [], 'an empty reason is a request-shape error');
    denied(await request(w.guardian, reportNotice(w.schoolId, notice.id), { reason: 'x'.repeat(501) }), 400, [], 'an overlong reason is a request-shape error');
    denied(await request(w.guardian, reportNotice(w.schoolId, notice.id), { reason: secret('说明'), extra: 1 }), 400, [], 'unknown fields fail closed');
    const reported = await post(w.guardian, reportNotice(w.schoolId, notice.id), { reason: secret('审计回滚演练') });
    const effects = await metadata(w, reported.id);
    await auditFailure(w.schoolId, reported.id, async () => {
      denied(await request(w.teacher, `${reportsPath(w.schoolId, reported.id)}/dismiss`,
        { expectedVersion: reported.version, note: secret('审计故障下的处理') }), 500);
      const after = await get(w.teacher, reportsPath(w.schoolId));
      assert.equal(after.items.find(item => item.id === reported.id).status, 'pending', 'the report stays pending after the audit fault');
      assert.deepEqual(await metadata(w, reported.id), effects, 'the failed dismissal leaves zero side effects');
    });
    const afterList = await get(w.guardian, `${school(w.schoolId)}/notifications/${notice.id}`);
    assert.equal(afterList.id, notice.id, 'the notice is unaffected by report bookkeeping');
  });

  test('uphold hides the notice from every guardian while teachers keep the hidden label', async () => {
    const w = await world();
    const notice = await publish(w);
    const reason = secret('举报理由不得外泄');
    const report = await post(w.guardian, reportNotice(w.schoolId, notice.id), { reason });
    const upholdNote = secret('经核实该通知存在不当内容，成立并隐藏');
    const upheld = await post(w.teacher, `${reportsPath(w.schoolId, report.id)}/uphold`,
      { expectedVersion: report.version, note: upholdNote });
    assert.equal(upheld.status, 'upheld');
    assert.equal(upheld.upholdNote, upholdNote);
    assert.equal(upheld.handleNote, null);
    assert.equal(upheld.handledByName, w.teacher.user.displayName);
    assert.equal(upheld.canHandle, false);
    assert.equal(upheld.canAppeal, false, 'only the reporter sees the appeal affordance');
    const teacherDetail = await get(w.teacher, `${school(w.schoolId)}/notifications/${notice.id}`);
    assert.equal(teacherDetail.hidden, true, 'teachers keep the notice and see it is hidden');
    const teacherList = await get(w.teacher, `${school(w.schoolId)}/notifications?limit=50`);
    assert.equal(teacherList.items.find(item => item.id === notice.id).hidden, true);
    denied(await http(`${school(w.schoolId)}/notifications/${notice.id}`, { session: w.guardian }), 404, [reason],
      'a hidden notice is absent from the guardian detail path');
    const guardianList = await get(w.guardian, `${school(w.schoolId)}/notifications?limit=50`);
    assert.ok(!guardianList.items.some(item => item.id === notice.id), 'a hidden notice never appears in the guardian list');
    denied(await http(`${school(w.schoolId)}/notifications/${notice.id}/preview`, { session: w.guardian }), 404);
    const reporterView = await get(w.guardian, reportsPath(w.schoolId, report.id));
    assert.equal(reporterView.status, 'upheld');
    assert.equal(reporterView.upholdNote, upholdNote);
    assert.equal(reporterView.appealNote, null);
    assert.equal(reporterView.canAppeal, true, 'the upheld reporter receives the appeal affordance');
    assert.equal(reporterView.canResolve, false);
    const guardianRows = await scoped(w.guardian, w.schoolId, async client =>
      (await client.query('SELECT to_jsonb(t) AS row FROM core.notifications t')).rows.map(row => row.row));
    assert.ok(!guardianRows.some(row => row.id === notice.id), 'SQL RLS hides the hidden notice for guardians too');
    const teacherRows = await scoped(w.teacher, w.schoolId, async client =>
      (await client.query('SELECT to_jsonb(t) AS row FROM core.notifications t WHERE id=$1', [notice.id])).rows.map(row => row.row));
    assert.equal(teacherRows.length, 1);
    assert.equal(teacherRows[0].hidden, true);
  });

  test('appeal moves an upheld report to appealed and a dismissal re-decision restores visibility', async () => {
    const w = await world();
    const notice = await publish(w);
    const report = await post(w.guardian, reportNotice(w.schoolId, notice.id), { reason: secret('申诉闭环举报') });
    const upheld = await post(w.teacher, `${reportsPath(w.schoolId, report.id)}/uphold`,
      { expectedVersion: report.version, note: secret('成立') });
    const appealNote = secret('该通知为常规安排，申请复核');
    const appealed = await post(w.guardian, `${reportsPath(w.schoolId, report.id)}/appeal`,
      { expectedVersion: upheld.version, note: appealNote });
    assert.equal(appealed.status, 'appealed');
    assert.equal(appealed.appealNote, appealNote);
    assert.ok(appealed.appealedAt);
    assert.equal(appealed.upholdNote, upheld.upholdNote, 'the upheld evidence is preserved during appeal');
    assert.equal(appealed.canAppeal, false);
    assert.equal(appealed.canResolve, false, 'reporters cannot re-decide their own appeal');
    assert.equal(appealed.version, upheld.version + 1);
    const teacherView = await get(w.teacher, reportsPath(w.schoolId, report.id));
    assert.equal(teacherView.canResolve, true, 'teachers receive the re-decision affordance');
    assert.equal((await get(w.teacher, `${school(w.schoolId)}/notifications/${notice.id}`)).hidden, true,
      'an appeal keeps the notice hidden');
    denied(await http(`${school(w.schoolId)}/notifications/${notice.id}`, { session: w.guardian }), 404);
    const resolveNote = secret('复核后确认通知无不当，撤销隐藏');
    const resolved = await post(w.teacher, `${reportsPath(w.schoolId, report.id)}/resolve`,
      { expectedVersion: appealed.version, decision: 'dismiss', note: resolveNote });
    assert.equal(resolved.status, 'dismissed');
    assert.equal(resolved.handleNote, resolveNote);
    assert.equal(resolved.appealNote, appealNote, 'the appeal record stays visible after the re-decision');
    assert.equal(resolved.canResolve, false);
    const restored = await get(w.guardian, `${school(w.schoolId)}/notifications/${notice.id}`);
    assert.equal(restored.id, notice.id, 'a dismissal of the appeal restores guardian visibility');
    assert.equal(restored.hidden, false);
    assert.ok((await get(w.guardian, `${school(w.schoolId)}/notifications?limit=50`)).items.some(item => item.id === notice.id));
    const effects = await metadata(w, report.id);
    assert.equal(effects.audit_events.length, 4, 'reported + upheld + appealed + re-decided');
    assert.deepEqual(effects.outbox.map(event => event.event_type).sort(),
      ['content.report_appealed', 'content.report_dismissed', 'content.reported', 'content.report_upheld'].sort());
    await drain();
    const queued = (await database('admin').query('SELECT status FROM core.outbox WHERE aggregate_id=$1', [report.id])).rows;
    assert.equal(queued.length, 4);
    assert.ok(queued.every(event => event.status === 'completed'), 'the worker acknowledges the new disposition events');
  });

  test('a re-decision may uphold again, keeping the notice hidden and reopening the appeal', async () => {
    const w = await world();
    const notice = await publish(w);
    const report = await post(w.guardian, reportNotice(w.schoolId, notice.id), { reason: secret('二裁维持举报') });
    const upheld = await post(w.teacher, `${reportsPath(w.schoolId, report.id)}/uphold`,
      { expectedVersion: report.version, note: secret('初次成立') });
    const appealed = await post(w.guardian, `${reportsPath(w.schoolId, report.id)}/appeal`,
      { expectedVersion: upheld.version, note: secret('初次申诉') });
    const secondNote = secret('复核后维持成立');
    const resolved = await post(w.teacher, `${reportsPath(w.schoolId, report.id)}/resolve`,
      { expectedVersion: appealed.version, decision: 'uphold', note: secondNote });
    assert.equal(resolved.status, 'upheld');
    assert.equal(resolved.upholdNote, secondNote);
    assert.equal(resolved.appealNote, appealed.appealNote);
    assert.ok(resolved.appealedAt);
    assert.equal(resolved.canResolve, false);
    assert.equal((await get(w.teacher, `${school(w.schoolId)}/notifications/${notice.id}`)).hidden, true);
    denied(await http(`${school(w.schoolId)}/notifications/${notice.id}`, { session: w.guardian }), 404);
    const again = await get(w.guardian, reportsPath(w.schoolId, report.id));
    assert.equal(again.canAppeal, true, 'an upheld re-decision keeps the appeal entry visible');
  });

  test('disposition transitions are terminal, version-guarded and uniformly invisible across schools', async () => {
    const w = await world(), other = await world(ids.schoolB);
    const notice = await publish(w);
    const report = await post(w.guardian, reportNotice(w.schoolId, notice.id), { reason: secret('处置边界') });
    const path = reportsPath(w.schoolId, report.id);
    denied(await request(w.teacher, `${path}/resolve`, { expectedVersion: report.version, decision: 'dismiss', note: secret('未申诉不得二裁') }), 409, [],
      'resolve only applies after an appeal');
    denied(await request(w.guardian, `${path}/appeal`, { expectedVersion: report.version, note: secret('未成立不得申诉') }), 409, [],
      'appeal only applies to an upheld report');
    denied(await request(w.guardian, `${path}/uphold`, { expectedVersion: report.version, note: secret('举报人不得裁决') }), 404, [],
      'rulings are teacher-only');
    denied(await request(other.teacher, `${path}/uphold`, { expectedVersion: report.version, note: secret('他校裁决') }), 404, [],
      'cross-school handling is invisible');
    denied(await request(w.teacher, `${path}/uphold`, { expectedVersion: report.version, note: '' }), 400, [],
      'an uphold requires a written note');
    const upheld = await post(w.teacher, `${path}/uphold`, { expectedVersion: report.version, note: secret('成立') });
    denied(await request(w.teacher2, `${path}/appeal`, { expectedVersion: upheld.version, note: secret('非举报人申诉') }), 404, [],
      'a non-reporter can never appeal');
    denied(await request(other.guardian, `${path}/appeal`, { expectedVersion: upheld.version, note: secret('他校申诉') }), 404, [],
      'a cross-school guardian can never appeal');
    denied(await request(w.teacher, `${path}/uphold`, { expectedVersion: report.version, note: secret('过期版本') }), 409, [],
      'stale versions conflict');
    const appealed = await post(w.guardian, `${path}/appeal`, { expectedVersion: upheld.version, note: secret('申诉') });
    denied(await request(w.teacher, `${path}/uphold`, { expectedVersion: appealed.version, note: secret('绕过二裁') }), 409, [],
      'the first-ruling route rejects an appealed report');
    denied(await request(w.teacher, `${path}/dismiss`, { expectedVersion: appealed.version, note: secret('绕过二裁') }), 409, [],
      'the first-ruling route rejects an appealed report');
    denied(await request(w.guardian, `${path}/resolve`, { expectedVersion: appealed.version, decision: 'dismiss', note: secret('举报人二裁') }), 404, [],
      're-decisions are teacher-only');
    denied(await request(w.teacher, `${path}/resolve`, { expectedVersion: appealed.version, decision: 'uphold' }), 400, [],
      'a re-decision requires a written note');
    denied(await request(w.teacher, `${path}/resolve`, { expectedVersion: report.version, decision: 'dismiss', note: secret('过期二裁') }), 409, [],
      'stale versions cannot re-decide an appeal');
    const resolved = await post(w.teacher, `${path}/resolve`, { expectedVersion: appealed.version, decision: 'dismiss', note: secret('二裁驳回') });
    assert.equal(resolved.status, 'dismissed');
    for (const [session, action, body] of [
      [w.guardian, 'appeal', { expectedVersion: resolved.version, note: secret('终态申诉') }],
      [w.teacher, 'uphold', { expectedVersion: resolved.version, note: secret('终态成立') }],
      [w.teacher, 'dismiss', { expectedVersion: resolved.version, note: secret('终态驳回') }],
      [w.teacher, 'resolve', { expectedVersion: resolved.version, decision: 'uphold', note: secret('终态二裁') }],
    ]) denied(await request(session, `${path}/${action}`, body), 409, [],
      'terminal reports reject every further transition');
    denied(await request(w.teacher, `${reportsPath(w.schoolId, key())}/uphold`, { expectedVersion: 1, note: secret('未知举报') }), 404, [],
      'an unknown report is invisible');
    denied(await http(`${path}`, { session: other.guardian }), 404, [], 'cross-school report detail is invisible');
  });

  test('disposition catalog, RLS and audit metadata stay least-privilege and text-free', async () => {
    const w = await world();
    const notice = await publish(w);
    const reason = secret('目录检查理由');
    const report = await post(w.guardian, reportNotice(w.schoolId, notice.id), { reason });
    const upheld = await post(w.teacher, `${reportsPath(w.schoolId, report.id)}/uphold`,
      { expectedVersion: report.version, note: secret('目录检查成立说明') });
    const appealed = await post(w.guardian, `${reportsPath(w.schoolId, report.id)}/appeal`,
      { expectedVersion: upheld.version, note: secret('目录检查申诉理由') });
    const resolved = await post(w.teacher, `${reportsPath(w.schoolId, report.id)}/resolve`,
      { expectedVersion: appealed.version, decision: 'uphold', note: secret('目录检查维持说明') });
    const column = (await database('admin').query(`SELECT data_type,is_nullable,column_default FROM information_schema.columns
      WHERE table_schema='core' AND table_name='notifications' AND column_name='hidden'`)).rows[0];
    assert.deepEqual(column, { data_type: 'boolean', is_nullable: 'NO', column_default: 'false' });
    const reportColumns = (await database('admin').query(`SELECT column_name,data_type,is_nullable FROM information_schema.columns
      WHERE table_schema='core' AND table_name='content_reports' AND column_name=ANY($1::text[]) ORDER BY column_name`,
      [['uphold_note', 'appeal_note', 'appealed_at']])).rows;
    assert.deepEqual(reportColumns.map(row => row.column_name), ['appeal_note', 'appealed_at', 'uphold_note']);
    const statusCheck = (await database('admin').query(`SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
      WHERE conrelid='core.content_reports'::regclass AND conname='content_reports_status_check'`)).rows[0].def;
    for (const state of ['pending', 'upheld', 'appealed', 'dismissed']) assert.ok(statusCheck.includes(`'${state}'`), state);
    const functions = (await database('admin').query(`SELECT p.proname,p.prosecdef,p.proconfig,
      has_function_privilege('stsf_worker',p.oid,'EXECUTE') AS worker_execute,
      has_function_privilege('stsf_app',p.oid,'EXECUTE') AS app_execute
      FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
      WHERE n.nspname='core' AND p.proname IN ('content_report_command','content_report_context') ORDER BY p.proname`)).rows;
    assert.equal(functions.length, 2);
    for (const fn of functions) {
      assert.equal(fn.prosecdef, true, `${fn.proname} is definer-owned`);
      assert.equal(fn.worker_execute, false);
      assert.equal(fn.app_execute, true);
      assert.ok(fn.proconfig.some(value => /^search_path=pg_catalog,\s*core$/.test(value)));
    }
    const contextResult = (await database('admin').query(`SELECT pg_get_function_result('core.content_report_context(uuid,uuid)'::regprocedure) AS result`)).rows[0].result;
    for (const name of ['uphold_note', 'appeal_note', 'appealed_at']) assert.ok(contextResult.includes(name), name);
    const effects = await metadata(w, report.id);
    assert.equal(effects.audit_events.length, 4);
    const payloads = effects.outbox.map(event => event.payload);
    assert.ok(payloads.every(payload => Object.keys(payload).every(key => key === 'noticeId')), 'outbox payloads carry only the notice reference');
    for (const value of Object.values(effects).flat()) {
      const text = JSON.stringify(value);
      for (const secretText of [reason, '目录检查成立说明', '目录检查申诉理由', '目录检查维持说明']) {
        assert.ok(!text.includes(secretText), 'notes and reasons never travel through audit/outbox/idempotency metadata');
      }
    }
    assert.equal(resolved.status, 'upheld');
    await assert.rejects(scoped(w.guardian, w.schoolId, client => client.query(
      `UPDATE core.content_reports SET status='appealed',appeal_note='篡改',appealed_at=clock_timestamp() WHERE school_id=$1 AND id=$2`,
      [w.schoolId, report.id]), 'app'), error => error.code === '42501', 'reporters cannot mutate disposition columns directly');
    await assert.rejects(scoped(w.guardian, w.schoolId, client => client.query(
      'UPDATE core.notifications SET hidden=false WHERE school_id=$1 AND id=$2', [w.schoolId, notice.id]), 'app'),
      error => error.code === '42501', 'guardians hold no privilege on the disposition column');
    const hiddenUpdate = await scoped(w.guardian, w.schoolId, client => client.query(
      "UPDATE core.notifications SET title='篡改标题' WHERE school_id=$1 AND id=$2", [w.schoolId, notice.id]));
    assert.equal(hiddenUpdate.rowCount, 0, 'the notice UPDATE policy yields zero rows for a guardian, never an error');
  });

  test('new table FORCE RLS with composite tenant FKs; the worker stays fully outside', async () => {
    const w = await world();
    const notice = await publish(w);
    const reported = await post(w.guardian, reportNotice(w.schoolId, notice.id), { reason: secret('RLS 检查') });
    const catalog = (await database('admin').query(`SELECT c.relname,c.relrowsecurity,c.relforcerowsecurity,
      has_table_privilege('stsf_worker',c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE') AS worker_any,
      has_table_privilege('stsf_app',c.oid,'DELETE,TRUNCATE') AS app_destructive,
      has_table_privilege('stsf_app',c.oid,'SELECT,INSERT') AS app_read_write,
      (has_table_privilege('stsf_app',c.oid,'UPDATE') OR has_any_column_privilege('stsf_app',c.oid,'UPDATE')) AS app_update
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='core' AND c.relname=ANY($1::text[])`, [newTables])).rows;
    assert.equal(catalog.length, newTables.length);
    for (const table of catalog) {
      assert.equal(table.relrowsecurity, true);
      assert.equal(table.relforcerowsecurity, true);
      assert.equal(table.worker_any, false, `${table.relname} is fully invisible to the worker`);
      assert.equal(table.app_destructive, false, `${table.relname} has no destructive grant for the app`);
      assert.equal(table.app_read_write, true, `${table.relname} keeps the minimal app-layer read/write grants`);
      assert.equal(table.app_update, true, 'handling runs through the constrained app UPDATE');
    }
    const constraints = (await database('admin').query(`SELECT con.conname,
      ARRAY_TO_STRING(ARRAY(SELECT a.attname FROM unnest(con.conkey) AS k(attnum) JOIN pg_attribute a ON a.attrelid=con.conrelid AND a.attnum=k.attnum ORDER BY k.attnum), ',') AS local_columns,
      ARRAY_TO_STRING(ARRAY(SELECT a.attname FROM unnest(con.confkey) AS k(attnum) JOIN pg_attribute a ON a.attrelid=con.conrelid AND a.attnum=k.attnum ORDER BY k.attnum), ',') AS referenced_columns
      FROM pg_constraint con JOIN pg_class c ON c.oid=con.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='core' AND c.relname=ANY($1::text[]) AND con.contype='f'`, [newTables])).rows;
    assert.ok(constraints.length >= 2);
    for (const fk of constraints) {
      assert.equal(fk.local_columns.split(',')[0], 'school_id', fk.conname);
      assert.equal(fk.referenced_columns.split(',')[0], 'school_id', fk.conname);
    }
    const functions = (await database('admin').query(`SELECT p.proname,p.prosecdef,p.proconfig,
      has_function_privilege('stsf_worker',p.oid,'EXECUTE') AS worker_execute,
      has_function_privilege('stsf_app',p.oid,'EXECUTE') AS app_execute
      FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
      WHERE n.nspname='core' AND p.proname='content_report_context'`)).rows;
    assert.equal(functions.length, 1);
    assert.equal(functions[0].worker_execute, false);
    assert.equal(functions[0].app_execute, true);
    assert.equal(functions[0].prosecdef, true);
    assert.ok(functions[0].proconfig.some(value => /^search_path=pg_catalog,\s*core$/.test(value)));
    await assert.rejects(scoped(w.guardian, w.schoolId, client => client.query(
      `UPDATE core.content_reports SET reason='篡改' WHERE school_id=$1 AND id=$2`, [w.schoolId, reported.id]), 'app'),
      error => error.code === '42501', 'no reporter self-update bypass exists');
    const bypass = await scoped(w.guardian, w.schoolId, client => client.query(
      `UPDATE core.content_reports SET status='dismissed',handled_by=core.actor(),handled_at=clock_timestamp(),
      handle_note='绕过',version=version+1 WHERE school_id=$1 AND id=$2 AND version=$3`,
      [w.schoolId, reported.id, 1]));
    assert.equal(bypass.rowCount, 0, 'no direct self-handling bypass exists');
    await assert.rejects(scoped(w.teacher, w.schoolId, client => client.query(
      'DELETE FROM core.content_reports'), 'app'), error => error.code === '42501', 'no destructive bypass exists');
  });
});
