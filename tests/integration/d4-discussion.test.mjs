import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { after, describe, test } from 'node:test';
import {
  ids, key, school, http, denied, get, post, database, scoped,
  drain, closeResources,
} from './d3-helpers.mjs';

// FR-03 notice discussion acceptance. Every class, student, link and actor is
// created inside the runner's temporary cluster; no D1-D3 seed relationship is
// touched and no development database is used.
const noticePath = (s, id) => `${school(s)}/notifications${id ? `/${id}` : ''}`;
const threadPath = (s, id) => `${noticePath(s, id)}/discussion`;
const secret = label => `合成FR03-${label}-${key()}`;
const sha = value => createHash('sha256').update(value).digest('hex');
const request = (session, path, body, extra = {}) => http(path, { session, method: 'POST', body, ...extra });

async function adminWork(schoolId, run) {
  const client = await database('admin').connect(); // helper validates temporary cluster + API ports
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
      await client.query('INSERT INTO core.classes(school_id,id,name) VALUES ($1,$2,$3)', [schoolId, id, secret('示例班级')]);
      return id;
    }
    const classId = await newClass(), otherClassId = await newClass();
    const actors = [];
    async function actor(role) {
      const id = key(), displayName = secret(role), token = randomBytes(32).toString('hex');
      const csrfToken = createHmac('sha256', token).update('stsf:csrf:v1').digest('hex');
      await client.query('INSERT INTO auth.accounts(id,actor_key,display_name) VALUES ($1,$2,$3)', [id, `fr03-${id}`, displayName]);
      await client.query("INSERT INTO core.memberships(school_id,id,user_id,display_name,role,valid_from) VALUES ($1,$2,$2,$3,$4,now()-interval '1 day')", [schoolId, id, displayName, role]);
      await client.query("INSERT INTO auth.sessions(token_hash,account_id,csrf_hash,expires_at) VALUES ($1,$2,$3,now()+interval '2 hours')", [sha(token), id, sha(csrfToken)]);
      actors.push(id);
      return { user: { id, displayName }, csrfToken, cookie: `stsf_session=${token}`, tokenHash: sha(token) };
    }
    const teacher = await actor('teacher'), teacherOther = await actor('teacher');
    const guardian = await actor('guardian'), guardianOther = await actor('guardian');
    const studentId = key(), otherStudentId = key();
    await client.query('INSERT INTO core.students(school_id,id,class_id,name) VALUES ($1,$2,$3,$4)', [schoolId, studentId, classId, secret('学生')]);
    await client.query('INSERT INTO core.students(school_id,id,class_id,name) VALUES ($1,$2,$3,$4)', [schoolId, otherStudentId, otherClassId, secret('他班学生')]);
    await client.query("INSERT INTO core.guardian_links(school_id,id,guardian_id,student_id,verified,valid_from) VALUES ($1,$2,$3,$4,true,now()-interval '1 day')", [schoolId, key(), guardian.user.id, studentId]);
    await client.query("INSERT INTO core.guardian_links(school_id,id,guardian_id,student_id,verified,valid_from) VALUES ($1,$2,$3,$4,true,now()-interval '1 day')", [schoolId, key(), guardianOther.user.id, otherStudentId]);
    await client.query("INSERT INTO core.teaching_assignments(school_id,teacher_id,class_id,valid_from) VALUES ($1,$2,$3,now()-interval '1 day')", [schoolId, teacher.user.id, classId]);
    return { schoolId, classId, otherClassId, teacher, teacherOther, guardian, guardianOther, studentId, otherStudentId, actorIds: actors };
  });
}
async function publishedNotice(w, overrides = {}) {
  const draft = await post(w.teacher, noticePath(w.schoolId), {
    title: secret('通知标题'), body: secret('通知正文'), kind: 'information', classId: w.classId, dueAt: null, ...overrides,
  });
  assert.equal(draft.status, 'draft');
  const published = await post(w.teacher, `${noticePath(w.schoolId, draft.id)}/publish`, { expectedVersion: draft.version });
  assert.equal(published.status, 'published');
  assert.equal(published.recipients.length, 1, 'the linked guardian of the class student is the only recipient');
  return published;
}
async function draftNotice(w, overrides = {}) {
  return await post(w.teacher, noticePath(w.schoolId), {
    title: secret('草稿标题'), body: secret('草稿正文'), kind: 'action', classId: w.classId, dueAt: null, ...overrides,
  });
}

describe('D4 independent FR-03 notice discussion', { concurrency: false }, () => {
  after(closeResources);

  test('a published notice opens one appended thread to its class teacher and targeted guardian', async () => {
    const w = await world();
    const notice = await publishedNotice(w);
    const teacherThread = await get(w.teacher, threadPath(w.schoolId, notice.id));
    assert.deepEqual(teacherThread, { notificationId: notice.id, recordOnly: true, locked: false, canLock: true, notificationVersion: notice.version, items: [], nextCursor: null });
    const guardianThread = await get(w.guardian, threadPath(w.schoolId, notice.id));
    assert.deepEqual(guardianThread.items, []);
    const teacherText = secret('教师补充说明，仅作讨论记录');
    const guardianText = secret('监护人提问，不构成审批结果');
    const first = await post(w.teacher, threadPath(w.schoolId, notice.id), { text: teacherText });
    assert.equal(first.text, teacherText);
    assert.equal(first.authorId, w.teacher.user.id);
    assert.equal(first.authorName, w.teacher.user.displayName);
    assert.equal(first.version, 1);
    assert.ok(first.createdAt);
    const second = await post(w.guardian, threadPath(w.schoolId, notice.id), { text: guardianText });
    assert.equal(second.authorName, w.guardian.user.displayName);
    const seen = await get(w.guardian, threadPath(w.schoolId, notice.id));
    assert.equal(seen.recordOnly, true);
    assert.deepEqual(seen.items.map(item => item.text), [teacherText, guardianText]);
    assert.deepEqual(seen.items.map(item => item.authorName),
      [w.teacher.user.displayName, w.guardian.user.displayName], 'author names assemble from the context function');
    assert.equal(seen.nextCursor, null);
    const teacherSees = await get(w.teacher, threadPath(w.schoolId, notice.id));
    assert.deepEqual(teacherSees.items.map(item => item.id), [first.id, second.id]);
  });

  test('an unrelated guardian, an unassigned teacher and every other school get a uniform 404', async () => {
    const w = await world(), other = await world(ids.schoolB);
    const notice = await publishedNotice(w);
    const foreign = await publishedNotice(other);
    const hiddenText = secret('本人无权看到的讨论');
    denied(await http(threadPath(w.schoolId, notice.id), { session: w.guardianOther }), 404, [hiddenText],
      'a guardian outside the current recipient set cannot read the thread');
    denied(await request(w.guardianOther, threadPath(w.schoolId, notice.id), { text: hiddenText }), 404, [hiddenText],
      'a non-recipient guardian cannot post');
    denied(await http(threadPath(w.schoolId, notice.id), { session: w.teacherOther }), 404, [],
      'a same-school teacher who does not teach the class is outside the notice scope');
    denied(await request(w.teacherOther, threadPath(w.schoolId, notice.id), { text: hiddenText }), 404, [hiddenText]);
    denied(await http(threadPath(w.schoolId, foreign.id), { session: w.teacher }), 404, [], 'school A ids never open a school B notice');
    denied(await request(w.teacher, threadPath(w.schoolId, foreign.id), { text: hiddenText }), 404, [hiddenText]);
    denied(await http(threadPath(w.schoolId, notice.id), { session: other.teacher }), 404, [], 'cross-school teachers stay invisible');
    denied(await request(other.teacher, threadPath(w.schoolId, notice.id), { text: hiddenText }), 404, [hiddenText]);
    denied(await http(threadPath(other.schoolId, foreign.id), { session: other.teacherOther }), 404);
    assert.deepEqual(await get(w.guardian, threadPath(w.schoolId, notice.id)), { notificationId: notice.id, recordOnly: true, locked: false, canLock: false, notificationVersion: notice.version, items: [], nextCursor: null }, 'denied attempts wrote nothing');
  });

  test('a draft thread is teacher-readable, guardian-invisible and closed to new messages', async () => {
    const w = await world();
    const draft = await draftNotice(w);
    const teacherThread = await get(w.teacher, threadPath(w.schoolId, draft.id));
    assert.deepEqual(teacherThread, { notificationId: draft.id, recordOnly: true, locked: false, canLock: true, notificationVersion: draft.version, items: [], nextCursor: null });
    denied(await http(threadPath(w.schoolId, draft.id), { session: w.guardian }), 404, [], 'an unpublished notice has no guardian-visible discussion');
    denied(await request(w.teacher, threadPath(w.schoolId, draft.id), { text: secret('草稿讨论') }), 409, [],
      'discussion attaches only after publication');
    denied(await request(w.guardian, threadPath(w.schoolId, draft.id), { text: secret('草稿讨论') }), 404);
    const published = await post(w.teacher, `${noticePath(w.schoolId, draft.id)}/publish`, { expectedVersion: draft.version });
    assert.equal(published.status, 'published');
    const message = await post(w.guardian, threadPath(w.schoolId, draft.id), { text: secret('发布后监护人可参与') });
    assert.equal(message.authorId, w.guardian.user.id);
  });

  test('the thread is append-only: no edit or delete surface exists at the API or SQL layer', async () => {
    const w = await world();
    const notice = await publishedNotice(w);
    const message = await post(w.teacher, threadPath(w.schoolId, notice.id), { text: secret('第一条讨论') });
    const itemPath = `${threadPath(w.schoolId, notice.id)}/${message.id}`;
    denied(await http(itemPath, { session: w.teacher }), 404);
    denied(await http(itemPath, { session: w.teacher, method: 'POST', body: { text: '改写' } }), 404);
    for (const path of [itemPath, threadPath(w.schoolId, notice.id)]) {
      for (const method of ['PUT', 'PATCH', 'DELETE']) {
        denied(await http(path, { session: w.teacher, method, body: { text: '改写' } }), 404);
      }
    }
    await assert.rejects(scoped(w.teacher, w.schoolId, client => client.query(
      "UPDATE core.notice_discussion SET text='改写' WHERE school_id=$1 AND id=$2", [w.schoolId, message.id]), 'app'),
      error => error.code === '42501', 'no app UPDATE grant exists');
    await assert.rejects(scoped(w.teacher, w.schoolId, client => client.query(
      'DELETE FROM core.notice_discussion WHERE school_id=$1 AND id=$2', [w.schoolId, message.id]), 'app'),
      error => error.code === '42501', 'no app DELETE grant exists');
    await assert.rejects(database('admin').query(
      "UPDATE core.notice_discussion SET text='改写' WHERE school_id=$1 AND id=$2", [w.schoolId, message.id]),
      error => error.code === '55000', 'the append-only trigger rejects even an owner rewrite');
    const after = await get(w.teacher, threadPath(w.schoolId, notice.id));
    assert.deepEqual(after.items.map(item => item.text), [message.text], 'the recorded text never changed');
  });

  test('idempotency replays one message; malformed keys and text fail closed', async () => {
    const w = await world();
    const notice = await publishedNotice(w);
    const text = secret('幂等讨论正文');
    const idempotencyKey = key();
    const first = await post(w.teacher, threadPath(w.schoolId, notice.id), { text }, idempotencyKey);
    assert.deepEqual(await post(w.teacher, threadPath(w.schoolId, notice.id), { text }, idempotencyKey), first, 'same key replays the stored result');
    assert.equal((await database('admin').query('SELECT count(*)::int AS n FROM core.audit_events WHERE aggregate_id=$1', [first.id])).rows[0].n, 1,
      'replay writes no second audit row');
    denied(await request(w.teacher, threadPath(w.schoolId, notice.id), { text: secret('不同正文') }, { idempotencyKey }), 409,
      [], 'the same key with different content conflicts');
    for (const badKey of [null, '', 'x'.repeat(129), 'has space']) {
      denied(await request(w.teacher, threadPath(w.schoolId, notice.id), { text: secret('坏键讨论') }, { idempotencyKey: badKey }), 400, [],
        'a malformed or missing idempotency key never writes');
    }
    for (const bad of [{ text: '' }, { text: '   ' }, { text: 'x'.repeat(2001) }, { text: 42 }, { text: 'ok', extra: true }, {}]) {
      denied(await request(w.teacher, threadPath(w.schoolId, notice.id), bad), 400);
    }
    const thread = await get(w.teacher, threadPath(w.schoolId, notice.id));
    assert.deepEqual(thread.items.map(item => item.id), [first.id], 'denials have zero side effects');
  });

  test('RLS catalog, context functions and audit metadata keep the thread text-free', async () => {
    const w = await world();
    const notice = await publishedNotice(w);
    const text = secret('只应留在业务表中的讨论正文');
    const message = await post(w.guardian, threadPath(w.schoolId, notice.id), { text });
    const catalog = (await database('admin').query(`SELECT c.relrowsecurity,c.relforcerowsecurity,
      has_table_privilege('stsf_worker',c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE') AS worker_any,
      has_table_privilege('stsf_app',c.oid,'UPDATE,DELETE,TRUNCATE') AS app_mutate,
      has_table_privilege('stsf_app',c.oid,'INSERT') AS app_insert,
      has_table_privilege('stsf_app',c.oid,'SELECT') AS app_select
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='core' AND c.relname='notice_discussion'`)).rows[0];
    assert.equal(catalog.relrowsecurity, true);
    assert.equal(catalog.relforcerowsecurity, true);
    assert.equal(catalog.worker_any, false, 'the worker can never read discussion text');
    assert.equal(catalog.app_mutate, false, 'no direct UPDATE/DELETE path exists');
    assert.equal(catalog.app_insert, true);
    assert.equal(catalog.app_select, true);
    const policies = (await database('admin').query(`SELECT policyname,cmd,qual,with_check FROM pg_policies
      WHERE schemaname='core' AND tablename='notice_discussion' ORDER BY policyname`)).rows;
    assert.deepEqual(policies.map(policy => policy.cmd).sort(), ['INSERT', 'SELECT']);
    for (const policy of policies) {
      assert.ok(!`${policy.qual ?? ''}`.includes('visible_notice'), 'the predicate stays inline');
      assert.ok(!`${policy.with_check ?? ''}`.includes('visible_notice'));
    }
    assert.match(policies.find(policy => policy.cmd === 'INSERT').with_check, /author_id = core\.actor\(\)/,
      'the insert policy pins the author to the actor');
    const functions = (await database('admin').query(`SELECT p.proname,p.prosecdef,p.proconfig,
      has_function_privilege('stsf_worker',p.oid,'EXECUTE') AS worker_execute,
      has_function_privilege('stsf_app',p.oid,'EXECUTE') AS app_execute
      FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
      WHERE n.nspname='core' AND p.proname IN ('notice_discussion_context','notice_discussion_item','notice_discussion_append_only')`)).rows;
    assert.equal(functions.length, 3);
    for (const fn of functions) {
      assert.equal(fn.worker_execute, false);
      assert.ok(fn.proconfig.some(value => /^search_path=pg_catalog,\s*core$/.test(value)));
    }
    for (const name of ['notice_discussion_context', 'notice_discussion_item']) {
      const fn = functions.find(entry => entry.proname === name);
      assert.equal(fn.prosecdef, true);
      assert.equal(fn.app_execute, true);
    }
    assert.equal(functions.find(fn => fn.proname === 'notice_discussion_append_only').app_execute, false);
    await assert.rejects(scoped(w.teacher, w.schoolId, client => client.query(
      'INSERT INTO core.notice_discussion(school_id,id,notification_id,author_id,text) VALUES ($1,$2,$3,$4,$5)',
      [w.schoolId, key(), notice.id, w.guardian.user.id, '冒充他人讨论']), 'app'),
      error => error.code === '42501', 'the insert policy rejects an author other than the actor');
    await assert.rejects(scoped(w.guardianOther, w.schoolId, client => client.query(
      'INSERT INTO core.notice_discussion(school_id,id,notification_id,author_id,text) VALUES ($1,$2,$3,$4,$5)',
      [w.schoolId, key(), notice.id, w.guardianOther.user.id, '无权讨论']), 'app'),
      error => error.code === '42501', 'a non-recipient guardian cannot insert even as themselves');
    const audit = (await database('admin').query('SELECT action,aggregate_version,request_id FROM core.audit_events WHERE aggregate_id=$1', [message.id])).rows;
    const outbox = (await database('admin').query('SELECT event_type,payload FROM core.outbox WHERE aggregate_id=$1', [message.id])).rows;
    const keys = (await database('admin').query('SELECT result FROM core.idempotency_keys WHERE actor_id=$1', [w.guardian.user.id])).rows;
    assert.deepEqual(audit.map(row => row.action), ['discussion.message_posted']);
    assert.deepEqual(outbox.map(row => row.event_type), ['discussion.message_posted']);
    assert.deepEqual(outbox[0].payload, { notificationId: notice.id }, 'events carry IDs only');
    assert.ok(!JSON.stringify([audit, outbox, keys]).includes(text), 'discussion text never enters audit, outbox or idempotency records');
    await drain();
    const delivered = (await database('admin').query('SELECT status FROM core.outbox WHERE aggregate_id=$1', [message.id])).rows;
    assert.deepEqual(delivered.map(row => row.status), ['completed'], 'the worker acknowledges the declared discussion event');
  });

  test('discussion never changes the notice, its version or any receipt (positive control)', async () => {
    const w = await world();
    const notice = await publishedNotice(w, { kind: 'receipt' });
    const beforeNotice = await get(w.teacher, noticePath(w.schoolId, notice.id));
    const responseCount = async () => (await scoped(w.teacher, w.schoolId, async client =>
      (await client.query('SELECT count(*)::int AS n FROM core.responses WHERE school_id=$1 AND notification_id=$2', [w.schoolId, notice.id])).rows[0].n));
    assert.equal(await responseCount(), 0);
    const one = await post(w.guardian, threadPath(w.schoolId, notice.id), { text: secret('监护人询问是否需要回执') });
    await post(w.teacher, threadPath(w.schoolId, notice.id), { text: secret('教师答复，以正式通知为准') });
    const afterNotice = await get(w.teacher, noticePath(w.schoolId, notice.id));
    assert.deepEqual(afterNotice, beforeNotice, 'discussion is a record: no notice field, version or receipt moved');
    assert.equal(afterNotice.status, 'published');
    assert.equal(afterNotice.contentVersion, beforeNotice.contentVersion);
    assert.equal(await responseCount(), 0, 'discussion creates no receipt and no participation answer');
    const thread = await get(w.guardian, threadPath(w.schoolId, notice.id));
    assert.equal(thread.items.length, 2, 'the positive control proves the discussion writes did happen');
    assert.ok(thread.items.some(item => item.id === one.id));
  });

  test('a withdrawn notice keeps its history for the teacher and loses it for guardians', async () => {
    const w = await world();
    const notice = await publishedNotice(w);
    const text = secret('撤回前讨论');
    await post(w.guardian, threadPath(w.schoolId, notice.id), { text });
    const withdrawn = await post(w.teacher, `${noticePath(w.schoolId, notice.id)}/withdraw`,
      { expectedVersion: notice.version });
    assert.equal(withdrawn.status, 'withdrawn');
    const teacherThread = await get(w.teacher, threadPath(w.schoolId, notice.id));
    assert.deepEqual(teacherThread.items.map(item => item.text), [text], 'teachers retain the recorded history');
    denied(await http(threadPath(w.schoolId, notice.id), { session: w.guardian }), 404, [text], 'guardians lose the withdrawn notice thread');
    denied(await request(w.guardian, threadPath(w.schoolId, notice.id), { text: secret('撤回后讨论') }), 404);
  });
});