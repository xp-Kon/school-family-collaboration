import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { after, describe, test } from 'node:test';
import { ids, key, school, http, denied, get, post, database, scoped, drain, closeResources } from './d3-helpers.mjs';

// D6 review follow-up: terminal delivery state for revise/withdraw, a bounded
// teacher picker roster, and a bounded school context. Every actor, class and
// student below is created fresh in the runner's temporary cluster.
const sha = value => createHash('sha256').update(value).digest('hex');
const secret = label => `合成D6通知-${label}-${key()}`;
const noticePath = (schoolId, id) => `${school(schoolId)}/notifications${id ? `/${id}` : ''}`;
const rosterPath = schoolId => `${school(schoolId)}/school-teachers`;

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

async function world() {
  return adminWork(ids.schoolA, async client => {
    const classId = key();
    await client.query('INSERT INTO core.classes(school_id,id,name) VALUES ($1,$2,$3)', [ids.schoolA, classId, secret('示例班级')]);
    async function actor(role) {
      const id = key(), displayName = secret(role), token = randomBytes(32).toString('hex');
      const csrfToken = createHmac('sha256', token).update('stsf:csrf:v1').digest('hex');
      await client.query('INSERT INTO auth.accounts(id,actor_key,display_name) VALUES ($1,$2,$3)', [id, `d6-${id}`, displayName]);
      await client.query("INSERT INTO core.memberships(school_id,id,user_id,display_name,role,valid_from) VALUES ($1,$2,$2,$3,$4,now()-interval '1 day')", [ids.schoolA, id, displayName, role]);
      await client.query("INSERT INTO auth.sessions(token_hash,account_id,csrf_hash,expires_at) VALUES ($1,$2,$3,now()+interval '2 hours')", [sha(token), id, sha(csrfToken)]);
      return { user: { id, displayName }, csrfToken, cookie: `stsf_session=${token}`, tokenHash: sha(token) };
    }
    const teacher = await actor('teacher');
    const colleague = await actor('teacher');
    const guardian = await actor('guardian');
    for (const member of [teacher, colleague]) {
      await client.query("INSERT INTO core.teaching_assignments(school_id,teacher_id,class_id,valid_from) VALUES ($1,$2,$3,now()-interval '1 day')", [ids.schoolA, member.user.id, classId]);
    }
    // A past-valid teacher membership must not appear in the picker roster.
    const retired = key(), retiredName = secret('离任教师');
    await client.query('INSERT INTO auth.accounts(id,actor_key,display_name) VALUES ($1,$2,$3)', [retired, `d6-retired-${retired}`, retiredName]);
    await client.query("INSERT INTO core.memberships(school_id,id,user_id,display_name,role,valid_from,valid_to) VALUES ($1,$2,$2,$3,'teacher',now()-interval '10 days',now()-interval '1 day')", [ids.schoolA, retired, retiredName]);
    const studentIds = [];
    for (let index = 0; index < 2; index += 1) {
      const studentId = key();
      await client.query('INSERT INTO core.students(school_id,id,class_id,name) VALUES ($1,$2,$3,$4)', [ids.schoolA, studentId, classId, secret('学生')]);
      await client.query("INSERT INTO core.guardian_links(school_id,id,guardian_id,student_id,verified,valid_from) VALUES ($1,$2,$3,$4,true,now()-interval '1 day')", [ids.schoolA, key(), guardian.user.id, studentId]);
      studentIds.push(studentId);
    }
    return { schoolId: ids.schoolA, classId, teacher, colleague, guardian, retired, retiredName, studentIds };
  });
}

async function publishNotice(w) {
  const draft = await post(w.teacher, noticePath(w.schoolId), {
    title: secret('通知标题'), body: secret('通知正文'), kind: 'action', classId: w.classId, dueAt: null,
  });
  const published = await post(w.teacher, `${noticePath(w.schoolId, draft.id)}/publish`, { expectedVersion: draft.version });
  assert.equal(published.status, 'published');
  return { draft, published };
}

async function reviseNotice(w, notice) {
  return post(w.teacher, `${noticePath(w.schoolId, notice.id)}/revise`, {
    expectedVersion: notice.version, title: secret('修订标题'), body: secret('修订正文'), dueAt: null,
  });
}

async function recipientRows(actor, schoolId, notificationId, contentVersion = null) {
  return scoped(actor, schoolId, async client => (await client.query(
    'SELECT content_version,delivery FROM core.recipients WHERE school_id=$1 AND notification_id=$2 AND ($3::int IS NULL OR content_version=$3) ORDER BY content_version,student_id,guardian_id',
    [schoolId, notificationId, contentVersion])).rows);
}

describe('D6 review follow-up: notice delivery terminal state, roster, bounded context', { concurrency: false }, () => {
  after(closeResources);

  test('revision suppresses superseded queued recipients and queues the new version', async () => {
    const w = await world();
    const { published: v1 } = await publishNotice(w);
    assert.equal(v1.recipients.length, 2);
    assert.ok(v1.recipients.every(row => row.delivery === 'queued'));
    const v2 = await reviseNotice(w, v1);
    assert.equal(v2.contentVersion, v1.contentVersion + 1);
    assert.equal(v2.recipients.length, 2);
    assert.ok(v2.recipients.every(row => row.delivery === 'queued'), 'current version starts queued');
    const oldRows = await recipientRows(w.teacher, w.schoolId, v1.id, v1.contentVersion);
    assert.equal(oldRows.length, 2);
    assert.ok(oldRows.every(row => row.delivery === 'suppressed'), 'old queued versions are terminal at revise commit');
    const currentRows = await recipientRows(w.teacher, w.schoolId, v1.id, v2.contentVersion);
    assert.ok(currentRows.every(row => row.delivery === 'queued'));
  });

  test('withdrawal suppresses every still-queued recipient immediately', async () => {
    const w = await world();
    const { published } = await publishNotice(w);
    const withdrawn = await post(w.teacher, `${noticePath(w.schoolId, published.id)}/withdraw`, { expectedVersion: published.version });
    assert.equal(withdrawn.status, 'withdrawn');
    assert.ok(withdrawn.recipients.every(row => row.delivery === 'suppressed'), 'view shows terminal suppression');
    const rows = await recipientRows(w.teacher, w.schoolId, published.id);
    assert.equal(rows.length, 2);
    assert.ok(rows.every(row => row.delivery === 'suppressed'), 'no queued row survives withdrawal');
  });

  test('already accepted receipts stay accepted through revise and withdraw', async () => {
    await drain();
    const w = await world();
    const { published } = await publishNotice(w);
    await drain();
    const accepted = await get(w.teacher, noticePath(w.schoolId, published.id));
    assert.ok(accepted.recipients.every(row => row.delivery === 'accepted'), 'synthetic worker really accepted v1');
    const v2 = await reviseNotice(w, published);
    assert.ok(v2.recipients.every(row => row.delivery === 'queued'));
    assert.ok((await recipientRows(w.teacher, w.schoolId, published.id, published.contentVersion)).every(row => row.delivery === 'accepted'), 'accepted history is never rewritten by revise');
    const withdrawn = await post(w.teacher, `${noticePath(w.schoolId, published.id)}/withdraw`, { expectedVersion: v2.version });
    assert.equal(withdrawn.status, 'withdrawn');
    const all = await recipientRows(w.teacher, w.schoolId, published.id);
    assert.ok(all.filter(row => row.content_version === published.contentVersion).every(row => row.delivery === 'accepted'));
    assert.ok(all.filter(row => row.content_version === v2.contentVersion).every(row => row.delivery === 'suppressed'));
  });

  test('revise and withdraw audit/outbox records stay metadata-only', async () => {
    const w = await world();
    const { draft, published } = await publishNotice(w);
    const v2 = await reviseNotice(w, published);
    const revisionTitle = v2.title, revisionBody = v2.body;
    await post(w.teacher, `${noticePath(w.schoolId, published.id)}/withdraw`, { expectedVersion: v2.version });
    const admin = database('admin');
    const audit = (await admin.query('SELECT to_jsonb(t) AS row FROM core.audit_events t WHERE school_id=$1 AND aggregate_id=$2 ORDER BY created_at,id', [w.schoolId, published.id])).rows.map(row => row.row);
    assert.equal(audit.length, 4);
    assert.deepEqual([...new Set(audit.map(row => row.action))].sort(),
      ['notification.created', 'notification.published', 'notification.revised', 'notification.withdrawn']);
    const outbox = (await admin.query('SELECT event_type,payload FROM core.outbox WHERE school_id=$1 AND aggregate_id=$2 ORDER BY created_at,id', [w.schoolId, published.id])).rows;
    assert.equal(outbox.length, 4);
    for (const event of outbox) {
      if (event.event_type === 'notification.created') {
        assert.deepEqual(event.payload, {}, 'creation event carries no plaintext payload');
        continue;
      }
      assert.deepEqual(Object.keys(event.payload), ['contentVersion']);
      assert.equal(typeof event.payload.contentVersion, 'number');
    }
    const serialized = JSON.stringify({ audit, outbox });
    for (const plaintext of [draft.title, draft.body, revisionTitle, revisionBody]) {
      assert.ok(!serialized.includes(plaintext), 'events and audit never carry notice plaintext');
    }
  });

  test('school-teachers is a bounded organization-only roster readable by teachers and guardians', async () => {
    const w = await world();
    const asTeacher = await get(w.teacher, rosterPath(w.schoolId));
    assert.deepEqual(Object.keys(asTeacher), ['items']);
    for (const item of asTeacher.items) assert.deepEqual(Object.keys(item).sort(), ['displayName', 'id']);
    assert.ok(asTeacher.items.length <= 200);
    assert.ok(asTeacher.items.some(item => item.id === w.teacher.user.id));
    assert.ok(asTeacher.items.some(item => item.id === w.colleague.user.id));
    assert.ok(!asTeacher.items.some(item => item.id === w.guardian.user.id), 'guardians are not teachers');
    assert.ok(!asTeacher.items.some(item => item.id === w.retired), 'past-valid memberships are excluded');
    const asGuardian = await get(w.guardian, rosterPath(w.schoolId));
    assert.deepEqual(asGuardian.items.find(item => item.id === w.teacher.user.id),
      { id: w.teacher.user.id, displayName: w.teacher.user.displayName });
  });

  test('school-teachers denies anonymous callers and cross-school members with one invisible result', async () => {
    const w = await world();
    denied(await http(rosterPath(w.schoolId), {}), 401);
    denied(await http(rosterPath(ids.schoolB), { session: w.teacher }), 404);
  });

  test('school context is explicitly bounded and reports truncated=false on synthetic scale', async () => {
    const w = await world();
    const context = await get(w.teacher, `${school(w.schoolId)}/context`);
    assert.ok(Object.hasOwn(context, 'truncated'), 'truncated is always present');
    assert.deepEqual(context.truncated, { students: false, relationships: false });
    for (const key of ['classes', 'students', 'relationships']) assert.ok(context[key].length <= 1000, `${key} stays within the explicit limit`);
    assert.ok(context.students.some(item => w.studentIds.includes(item.id)));
    assert.ok(context.relationships.some(item => item.studentId === w.studentIds[0]));
  });
});