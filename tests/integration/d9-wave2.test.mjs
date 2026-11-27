import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { after, describe, test } from 'node:test';
import { ids, key, school, http, denied, get, post, database, drain, closeResources, login } from './d3-helpers.mjs';

const goalPath = s => `${school(s)}/homework-goals`;
const noticePath = (s, id) => `${school(s)}/notifications${id ? `/${id}` : ''}`;
const threadPath = (s, id) => `${noticePath(s, id)}/discussion`;
const lockPath = (s, id) => `${noticePath(s, id)}/discussion-lock`;
const workloadPath = s => `${school(s)}/workload`;
const secret = label => `合成W2-${label}-${key()}`;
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
    async function newClass() {
      const id = key();
      await client.query('INSERT INTO core.classes(school_id,id,name) VALUES ($1,$2,$3)', [schoolId, id, secret('班级')]);
      return id;
    }
    const classId = await newClass(), otherClassId = await newClass();
    async function actor(role) {
      const id = key(), displayName = secret(role), token = randomBytes(32).toString('hex');
      const csrfToken = createHmac('sha256', token).update('stsf:csrf:v1').digest('hex');
      await client.query('INSERT INTO auth.accounts(id,actor_key,display_name) VALUES ($1,$2,$3)', [id, `w2-${id}`, displayName]);
      await client.query("INSERT INTO core.memberships(school_id,id,user_id,display_name,role,valid_from) VALUES ($1,$2,$2,$3,$4,now()-interval '1 day')", [schoolId, id, displayName, role]);
      await client.query('INSERT INTO auth.sessions(token_hash,account_id,csrf_hash,expires_at) VALUES ($1,$2,$3,now()+interval \'2 hours\')', [sha(token), id, sha(csrfToken)]);
      return { user: { id, displayName }, csrfToken, cookie: `stsf_session=${token}`, tokenHash: sha(token) };
    }
    const teacher = await actor('teacher'), teacherOther = await actor('teacher');
    const guardian = await actor('guardian'), guardianOther = await actor('guardian');
    const studentId = key(), otherStudentId = key();
    await client.query('INSERT INTO core.students(school_id,id,class_id,name) VALUES ($1,$2,$3,$4)', [schoolId, studentId, classId, secret('学生')]);
    await client.query('INSERT INTO core.students(school_id,id,class_id,name) VALUES ($1,$2,$3,$4)', [schoolId, otherStudentId, otherClassId, secret('他班学生')]);
    await client.query('INSERT INTO core.guardian_links(school_id,id,guardian_id,student_id,verified) VALUES ($1,$2,$3,$4,true)',
      [schoolId, key(), guardian.user.id, studentId]);
    await client.query('INSERT INTO core.guardian_links(school_id,id,guardian_id,student_id,verified) VALUES ($1,$2,$3,$4,true)',
      [schoolId, key(), guardianOther.user.id, otherStudentId]);
    await client.query('INSERT INTO core.teaching_assignments(school_id,teacher_id,class_id) VALUES ($1,$2,$3)',
      [schoolId, teacher.user.id, classId]);
    return { schoolId, classId, otherClassId, teacher, teacherOther, guardian, guardianOther, studentId };
  });
}
async function publishedNotice(w) {
  const draft = await post(w.teacher, noticePath(w.schoolId), {
    title: secret('通知标题'), body: secret('通知正文'), kind: 'information', classId: w.classId, dueAt: null,
  });
  return post(w.teacher, `${noticePath(w.schoolId, draft.id)}/publish`, { expectedVersion: draft.version });
}
const goalBody = (w, extra = {}) => ({
  classId: w.classId, subject: '数学', title: secret('阶段目标'), description: secret('阶段目标说明'),
  startsOn: schoolDay(0), endsOn: schoolDay(30), ...extra,
});

describe('D9 Wave 2 homework goals, discussion lock and workload summary', { concurrency: false }, () => {
  after(closeResources);

  test('homework goals are class-scoped, versioned and closed by the owner', async () => {
    const w = await world();
    const created = await post(w.teacher, goalPath(w.schoolId), goalBody(w));
    assert.equal(created.classId, w.classId);
    assert.equal(created.status, 'active');
    assert.equal(created.version, 1);
    assert.equal(created.canClose, true);
    assert.equal(created.className.length > 0, true);

    const teacherList = await get(w.teacher, `${goalPath(w.schoolId)}?classId=${w.classId}`);
    assert.ok(teacherList.items.some(item => item.id === created.id));
    const guardianList = await get(w.guardian, `${goalPath(w.schoolId)}?classId=${w.classId}`);
    assert.ok(guardianList.items.some(item => item.id === created.id), 'a linked guardian reads the class goal');
    denied(await http(`${goalPath(w.schoolId)}?classId=${w.classId}`, { session: w.guardianOther }), 404);
    denied(await http(`${goalPath(w.schoolId)}?classId=${w.classId}`, { session: w.teacherOther }), 404);
    denied(await request(w.guardian, goalPath(w.schoolId), goalBody(w)), 404);
    denied(await request(w.teacherOther, goalPath(w.schoolId), goalBody(w)), 404);

    denied(await request(w.teacher, `${goalPath(w.schoolId)}/${key()}/close`, { expectedVersion: 1 }), 404);
    denied(await request(w.guardian, `${goalPath(w.schoolId)}/${created.id}/close`, { expectedVersion: 1 }), 404);
    denied(await request(w.teacher, `${goalPath(w.schoolId)}/${created.id}/close`, { expectedVersion: created.version + 5 }), 409);
    const closed = await post(w.teacher, `${goalPath(w.schoolId)}/${created.id}/close`, { expectedVersion: created.version });
    assert.equal(closed.status, 'closed');
    assert.equal(closed.version, created.version + 1);
    denied(await request(w.teacher, `${goalPath(w.schoolId)}/${created.id}/close`, { expectedVersion: closed.version }), 409);

    const events = (await database('admin').query(
      'SELECT event_type FROM core.outbox WHERE school_id=$1 AND aggregate_id=$2 ORDER BY created_at', [w.schoolId, created.id],
    )).rows.map(row => row.event_type);
    assert.deepEqual(events, ['homework.goal_created', 'homework.goal_closed']);
    await drain();
  });

  test('teachers lock discussion after the fact without deleting history; guardians lose the composer', async () => {
    const w = await world();
    const notice = await publishedNotice(w);
    const teacherThread = await get(w.teacher, threadPath(w.schoolId, notice.id));
    assert.equal(teacherThread.locked, false);
    assert.equal(teacherThread.canLock, true);
    assert.equal(teacherThread.notificationVersion, notice.version);
    const guardianThread = await get(w.guardian, threadPath(w.schoolId, notice.id));
    assert.equal(guardianThread.locked, false);
    assert.equal(guardianThread.canLock, false);

    const text = secret('锁定前的讨论');
    await post(w.guardian, threadPath(w.schoolId, notice.id), { text });
    denied(await request(w.teacherOther, lockPath(w.schoolId, notice.id), { expectedVersion: notice.version, locked: true }), 404);
    denied(await request(w.guardian, lockPath(w.schoolId, notice.id), { expectedVersion: notice.version, locked: true }), 404);
    const locked = await post(w.teacher, lockPath(w.schoolId, notice.id), { expectedVersion: notice.version, locked: true });
    assert.equal(locked.locked, true);
    assert.equal(locked.version, notice.version + 1);
    denied(await request(w.guardian, threadPath(w.schoolId, notice.id), { text: secret('锁定后的留言') }), 409);
    denied(await request(w.teacher, lockPath(w.schoolId, notice.id), { expectedVersion: notice.version, locked: false }), 409);

    const afterLock = await get(w.guardian, threadPath(w.schoolId, notice.id));
    assert.equal(afterLock.locked, true);
    assert.ok(afterLock.items.some(item => item.text === text), 'existing history stays readable');
    assert.equal(afterLock.canLock, false);
    const teacherAfter = await get(w.teacher, threadPath(w.schoolId, notice.id));
    assert.equal(teacherAfter.canLock, true);

    const unlocked = await post(w.teacher, lockPath(w.schoolId, notice.id), { expectedVersion: locked.version, locked: false });
    assert.equal(unlocked.locked, false);
    await post(w.guardian, threadPath(w.schoolId, notice.id), { text: secret('重新开启后的留言') });
    const events = (await database('admin').query(
      `SELECT event_type FROM core.outbox WHERE school_id=$1 AND aggregate_id=$2 AND event_type LIKE 'discussion.%' ORDER BY created_at`,
      [w.schoolId, notice.id],
    )).rows.map(row => row.event_type);
    assert.deepEqual(events, ['discussion.locked', 'discussion.unlocked']);
    await drain();
  });

  test('workload summary is teacher-capability only and reports the visible homework conflict day', async () => {
    const w = await world();
    await post(w.teacher, `${school(w.schoolId)}/homework-assignments`, {
      classId: w.classId, subject: '数学', title: secret('高负担作业'),
      dueFrom: schoolDay(0), dueTo: schoolDay(1), minutesMin: 300, minutesMax: 300,
    });
    const summary = await get(w.teacher, `${workloadPath(w.schoolId)}?windowDays=7`);
    assert.equal(summary.scope, 'classes');
    assert.equal(summary.windowDays, 7);
    assert.equal(summary.timezone, 'Asia/Shanghai');
    assert.ok(summary.openWorkItems.total >= 0);
    assert.ok(summary.pendingLeaveApprovals >= 0);
    assert.ok(Array.isArray(summary.homeworkConflictDays));
    assert.ok(summary.homeworkConflictDays.some(item => item.classId === w.classId && item.threshold === 120 && item.over === true),
      'the generated high-load assignment marks a conflict day within the window');

    denied(await http(workloadPath(w.schoolId), { session: w.guardian }), 404);
    const otherSchool = await world(ids.schoolB);
    denied(await http(workloadPath(w.schoolId), { session: otherSchool.teacher }), 404);
    const admin = await login('admin-a');
    const adminSummary = await get(admin, `${workloadPath(ids.schoolA)}?windowDays=7`);
    assert.equal(adminSummary.scope, 'school');
  });
});
