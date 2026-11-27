import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { after, describe, test } from 'node:test';
import { ids, key, school, http, denied, get, post, database, scoped, closeResources } from './d3-helpers.mjs';

// Independent acceptance for content protection limits and timeout review.
// Every actor, class, student and link below is NEW in the runner's temporary
// cluster; the D1-D3 seed world is never repaired or extended.
const listPath = s => `${school(s)}/content-protection`;
const reviewPath = (s, id) => `${school(s)}/content-protection/${id}/review`;
const noticePath = (s, id) => `${school(s)}/notifications${id ? `/${id}` : ''}`;
const reportPath = (s, noticeId) => `${school(s)}/notifications/${noticeId}/report`;
const reportActionPath = (s, id, action) => `${school(s)}/content-reports/${id}/${action}`;
const secret = label => `合成CP-${label}-${key()}`;
const sha = value => createHash('sha256').update(value).digest('hex');
const request = (session, path, body) => http(path, { session, method: 'POST', body });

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
    await client.query('INSERT INTO core.classes(school_id,id,name) VALUES ($1,$2,$3)', [schoolId, classId, className]);
    async function actor(role) {
      const id = key(), displayName = secret(role), token = randomBytes(32).toString('hex');
      const csrfToken = createHmac('sha256', token).update('stsf:csrf:v1').digest('hex');
      await client.query('INSERT INTO auth.accounts(id,actor_key,display_name) VALUES ($1,$2,$3)', [id, `cp-${id}`, displayName]);
      await client.query("INSERT INTO core.memberships(school_id,id,user_id,display_name,role,valid_from) VALUES ($1,$2,$2,$3,$4,now()-interval '1 day')", [schoolId, id, displayName, role]);
      await client.query("INSERT INTO auth.sessions(token_hash,account_id,csrf_hash,expires_at) VALUES ($1,$2,$3,now()+interval '2 hours')", [sha(token), id, sha(csrfToken)]);
      return { user: { id, displayName }, csrfToken, cookie: `stsf_session=${token}` };
    }
    const teacher = await actor('teacher');
    // The author is a separate teacher: the notice author may never rule on a
    // report against their own notice (022 conflict-of-interest rule).
    const author = await actor('teacher');
    await client.query("INSERT INTO core.teaching_assignments(school_id,teacher_id,class_id,valid_from) VALUES ($1,$2,$3,now()-interval '1 day')", [schoolId, teacher.user.id, classId]);
    await client.query("INSERT INTO core.teaching_assignments(school_id,teacher_id,class_id,valid_from) VALUES ($1,$2,$3,now()-interval '1 day')", [schoolId, author.user.id, classId]);
    const guardians = [];
    for (let index = 0; index < 3; index += 1) {
      const guardian = await actor('guardian');
      const studentId = key();
      await client.query('INSERT INTO core.students(school_id,id,class_id,name) VALUES ($1,$2,$3,$4)',
        [schoolId, studentId, classId, secret(`学生${index}`)]);
      await client.query("INSERT INTO core.guardian_links(school_id,id,guardian_id,student_id,verified,valid_from) VALUES ($1,$2,$3,$4,true,now()-interval '1 day')",
        [schoolId, key(), guardian.user.id, studentId]);
      guardians.push(guardian);
    }
    return { schoolId, classId, className, teacher, author, guardians };
  });
}

const publish = async (w, overrides = {}) => {
  const body = secret('通知正文');
  const notice = await post(w.author, noticePath(w.schoolId), {
    title: secret('通知标题'), body, kind: 'information', classId: w.classId, dueAt: null, ...overrides,
  });
  assert.equal(notice.status, 'draft');
  const published = await post(w.author, `${noticePath(w.schoolId, notice.id)}/publish`, { expectedVersion: notice.version });
  assert.equal(published.status, 'published');
  return { ...published, body };
};

const report = (w, guardian, notice) => post(guardian, reportPath(w.schoolId, notice.id), { reason: secret('举报理由') });
const uphold = (w, filed) => post(w.teacher, reportActionPath(w.schoolId, filed.id, 'uphold'),
  { expectedVersion: filed.version, note: secret('举报成立说明') });
const caseFor = async (session, w, notice) => {
  const list = await get(session, listPath(w.schoolId));
  const item = list.items.find(entry => entry.notificationId === notice.id);
  assert.ok(item, 'the protection case is visible to the class teacher');
  return { list, item };
};

describe('D17 content protection limits and timeout review', { concurrency: false }, () => {
  after(closeResources);

  test('an upheld report opens a pending case; the sweep marks it overdue and keep preserves the hidden notice', async () => {
    const w = await world();
    const notice = await publish(w);
    const filed = await report(w, w.guardians[0], notice);
    const upheld = await uphold(w, filed);
    assert.equal(upheld.status, 'upheld');

    const { list, item } = await caseFor(w.teacher, w, notice);
    assert.equal(item.strikeCount, 1);
    assert.equal(item.state, 'pending');
    assert.equal(item.noticeTitle, notice.title);
    assert.equal(item.className, w.className);
    assert.equal(item.reviewedByName, null);
    assert.equal(item.reviewedAt, null);
    assert.equal(item.note, null);
    assert.equal(item.canReview, true);
    assert.ok(!JSON.stringify(list).includes(notice.body), 'the notice body never enters the read model');
    assert.ok(Date.parse(item.dueAt) > Date.now(), 'a fresh case has a future 72-hour deadline');

    const guardianList = await get(w.guardians[0], listPath(w.schoolId));
    assert.deepEqual(guardianList.items, [], 'guardians never enumerate protection cases');

    // Move the existing case past its deadline, then run the worker sweep. The
    // sweep carries no business text and writes no audit/outbox rows.
    await database('admin').query(`UPDATE core.content_protection_cases SET due_at=clock_timestamp()-interval '1 hour'
      WHERE school_id=$1 AND notice_id=$2`, [w.schoolId, notice.id]);
    const beforeAudit = (await database('admin').query(
      'SELECT count(*)::int AS count FROM core.audit_events WHERE aggregate_id=$1', [item.id])).rows[0].count;
    const beforeOutbox = (await database('admin').query(
      'SELECT count(*)::int AS count FROM core.outbox WHERE aggregate_id=$1', [item.id])).rows[0].count;
    const swept = (await database('admin').query('SELECT core.content_protection_sweep() AS moved')).rows[0].moved;
    assert.ok(swept >= 1, 'the sweep moves at least this due case');
    const overdue = await caseFor(w.teacher, w, notice);
    assert.equal(overdue.item.state, 'overdue');
    assert.equal(overdue.item.strikeCount, 1);
    assert.equal(overdue.item.canReview, true);
    assert.equal((await database('admin').query(
      'SELECT count(*)::int AS count FROM core.audit_events WHERE aggregate_id=$1', [item.id])).rows[0].count, beforeAudit);
    assert.equal((await database('admin').query(
      'SELECT count(*)::int AS count FROM core.outbox WHERE aggregate_id=$1', [item.id])).rows[0].count, beforeOutbox);

    const keepNote = secret('超时复核后保留隐藏');
    const kept = await post(w.teacher, reviewPath(w.schoolId, item.id), {
      expectedVersion: overdue.item.version, decision: 'keep', note: keepNote,
    });
    assert.equal(kept.state, 'kept');
    assert.equal(kept.reviewedByName, w.teacher.user.displayName);
    assert.equal(kept.note, keepNote);
    assert.equal(kept.canReview, false);
    assert.equal(kept.version, overdue.item.version + 1);
    assert.equal((await get(w.teacher, noticePath(w.schoolId, notice.id))).hidden, true, 'keep leaves the notice hidden');
    denied(await http(noticePath(w.schoolId, notice.id), { session: w.guardians[0] }), 404, [notice.body],
      'a kept notice stays invisible to guardians');
    const teacherRows = await scoped(w.teacher, w.schoolId, async client =>
      (await client.query('SELECT to_jsonb(t) AS row FROM core.content_protection_cases t WHERE t.id=$1', [item.id])).rows);
    assert.equal(teacherRows.length, 1);
    const guardianRows = await scoped(w.guardians[0], w.schoolId, async client =>
      (await client.query('SELECT to_jsonb(t) AS row FROM core.content_protection_cases t WHERE t.id=$1', [item.id])).rows);
    assert.equal(guardianRows.length, 0, 'RLS hides the case from guardians');

    const events = (await database('admin').query(`SELECT event_type,payload FROM core.outbox
      WHERE aggregate_id=$1 ORDER BY event_type`, [item.id])).rows;
    assert.equal(events.length, 1);
    assert.equal(events[0].event_type, 'content.protection_kept');
    assert.deepEqual(Object.keys(events[0].payload).sort(), ['noticeId', 'policyVersion', 'state', 'strikeCount']);
    assert.ok(!JSON.stringify(events[0].payload).includes(keepNote), 'review notes never enter outbox metadata');
    assert.ok(!JSON.stringify(events[0].payload).includes(notice.body), 'notice body never enters outbox metadata');
  });

  test('restore clears the hidden flag and makes the notice visible to linked guardians again', async () => {
    const w = await world();
    const notice = await publish(w);
    const filed = await report(w, w.guardians[1], notice);
    await uphold(w, filed);
    const { item } = await caseFor(w.teacher, w, notice);
    assert.equal(item.state, 'pending');
    denied(await http(noticePath(w.schoolId, notice.id), { session: w.guardians[0] }), 404,
      [notice.body], 'the upheld notice is hidden from guardians before review');

    const restoreNote = secret('复核后恢复可见');
    const replayKey = key();
    const restoreBody = { expectedVersion: item.version, decision: 'restore', note: restoreNote };
    const restored = await post(w.teacher, reviewPath(w.schoolId, item.id), restoreBody, replayKey);
    assert.equal(restored.state, 'restored');
    assert.equal(restored.note, restoreNote);
    assert.equal(restored.canReview, false);
    const visible = await get(w.guardians[0], noticePath(w.schoolId, notice.id));
    assert.equal(visible.id, notice.id);
    assert.equal(visible.hidden, false);
    const listed = await get(w.guardians[0], `${noticePath(w.schoolId)}?limit=50`);
    assert.ok(listed.items.some(entry => entry.id === notice.id), 'restored visibility reaches the guardian list');
    assert.equal((await get(w.teacher, noticePath(w.schoolId, notice.id))).hidden, false);

    // Replay under the same idempotency key returns the same terminal view;
    // a distinct key on a terminal case conflicts.
    const replayed = await post(w.teacher, reviewPath(w.schoolId, item.id), restoreBody, replayKey);
    assert.deepEqual(replayed, restored, 'same-key replay is byte-identical');
    denied(await request(w.teacher, reviewPath(w.schoolId, item.id),
      { expectedVersion: restored.version, decision: 'keep', note: secret('终态复核') }), 409, [],
    'a terminal case rejects further reviews');
  });

  test('three upheld reports lock the case: restore conflicts while keep still closes the record', async () => {
    const w = await world();
    const notice = await publish(w);
    const reports = [];
    for (const guardian of w.guardians) reports.push(await report(w, guardian, notice));
    for (const filed of reports) await uphold(w, filed);
    const { item } = await caseFor(w.teacher, w, notice);
    assert.equal(item.strikeCount, 3);
    assert.equal(item.state, 'locked');
    assert.equal(item.canReview, true);
    denied(await http(noticePath(w.schoolId, notice.id), { session: w.guardians[0] }), 404, [notice.body]);

    const restoreNote = secret('锁定后尝试恢复');
    denied(await request(w.teacher, reviewPath(w.schoolId, item.id), {
      expectedVersion: item.version, decision: 'restore', note: restoreNote,
    }), 409, [restoreNote], 'a locked case refuses restore');
    const keepNote = secret('锁定后保留记录');
    const kept = await post(w.teacher, reviewPath(w.schoolId, item.id), {
      expectedVersion: item.version, decision: 'keep', note: keepNote,
    });
    assert.equal(kept.state, 'kept');
    assert.equal(kept.strikeCount, 3);
    assert.equal((await get(w.teacher, noticePath(w.schoolId, notice.id))).hidden, true);

    const payloads = (await database('admin').query('SELECT payload FROM core.outbox WHERE aggregate_id=$1', [item.id])).rows;
    assert.equal(payloads.length, 1);
    assert.equal(payloads[0].payload.state, 'kept');
    assert.equal(payloads[0].payload.strikeCount, 3);
    assert.ok(!JSON.stringify(payloads).includes(keepNote));
  });

  test('guardians, cross-school teachers and stale versions get uniform invisible/conflict results', async () => {
    const w = await world();
    const other = await world(ids.schoolB);
    const notice = await publish(w);
    const filed = await report(w, w.guardians[0], notice);
    await uphold(w, filed);
    const { item } = await caseFor(w.teacher, w, notice);

    denied(await request(w.guardians[0], reviewPath(w.schoolId, item.id),
      { expectedVersion: item.version, decision: 'keep', note: secret('监护人复核') }), 404, [],
    'guardians can never review protection cases');
    denied(await request(other.teacher, reviewPath(w.schoolId, item.id),
      { expectedVersion: item.version, decision: 'keep', note: secret('他校复核') }), 404, [],
    'cross-school review is invisible');
    denied(await http(listPath(w.schoolId), { session: other.teacher }), 404, [],
      'cross-school list is invisible');
    denied(await request(w.teacher, reviewPath(w.schoolId, item.id),
      { expectedVersion: item.version, decision: 'restore', note: '' }), 400, [],
    'a review requires a written note');
    denied(await request(w.teacher, reviewPath(w.schoolId, item.id),
      { decision: 'keep', note: secret('缺版本') }), 400);
    denied(await request(w.teacher, reviewPath(w.schoolId, key()),
      { expectedVersion: 1, decision: 'keep', note: secret('未知个案') }), 404, [],
    'an unknown case is invisible');
    denied(await request(w.teacher, reviewPath(w.schoolId, item.id),
      { expectedVersion: item.version + 99, decision: 'keep', note: secret('过期版本') }), 409, [],
    'stale versions conflict');
    const still = await caseFor(w.teacher, w, notice);
    assert.equal(still.item.state, 'pending', 'failed reviews leave the case untouched');
    assert.equal(still.item.strikeCount, 1);
  });
});