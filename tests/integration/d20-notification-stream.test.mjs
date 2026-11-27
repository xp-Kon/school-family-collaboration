import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { after, describe, test } from 'node:test';
import { ids, key, school, http, denied, get, post, database, scoped, closeResources } from './d3-helpers.mjs';

const secret = label => `合成NS-${label}-${key()}`;
const sha = value => createHash('sha256').update(value).digest('hex');
const noticePath = (s, id) => `${school(s)}/notifications${id ? `/${id}` : ''}`;
const preferencePath = s => `${school(s)}/notification-preferences`;
const dispatchPath = s => `${school(s)}/notification-dispatches`;
const streamPath = s => `${school(s)}/notification-events`;
const put = (session, path, body, idempotencyKey = key()) => http(path, { session, method: 'PUT', body, idempotencyKey });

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
    const classId = key();
    await client.query('INSERT INTO core.classes(school_id,id,name) VALUES ($1,$2,$3)', [schoolId, classId, secret('班级')]);
    async function actor(role) {
      const id = key(), displayName = secret(role), token = randomBytes(32).toString('hex');
      const csrfToken = createHmac('sha256', token).update('stsf:csrf:v1').digest('hex');
      await client.query('INSERT INTO auth.accounts(id,actor_key,display_name) VALUES ($1,$2,$3)', [id, `ns-${id}`, displayName]);
      await client.query("INSERT INTO core.memberships(school_id,id,user_id,display_name,role,valid_from) VALUES ($1,$2,$2,$3,$4,now()-interval '1 day')", [schoolId, id, displayName, role]);
      await client.query('INSERT INTO auth.sessions(token_hash,account_id,csrf_hash,expires_at) VALUES ($1,$2,$3,now()+interval \'2 hours\')', [sha(token), id, sha(csrfToken)]);
      return { user: { id, displayName }, csrfToken, cookie: `stsf_session=${token}` };
    }
    const teacher = await actor('teacher'), guardian = await actor('guardian'), student = await actor('student');
    const studentId = key();
    await client.query('INSERT INTO core.students(school_id,id,class_id,name) VALUES ($1,$2,$3,$4)', [schoolId, studentId, classId, secret('学生')]);
    await client.query('INSERT INTO core.student_accounts(school_id,student_id,user_id) VALUES ($1,$2,$3)', [schoolId, studentId, student.user.id]);
    await client.query('INSERT INTO core.guardian_links(school_id,id,guardian_id,student_id,verified) VALUES ($1,$2,$3,$4,true)', [schoolId, key(), guardian.user.id, studentId]);
    await client.query('INSERT INTO core.teaching_assignments(school_id,teacher_id,class_id) VALUES ($1,$2,$3)', [schoolId, teacher.user.id, classId]);
    return { schoolId, classId, teacher, guardian, student, studentId };
  });
}

async function publish(w, overrides = {}) {
  const notice = await post(w.teacher, noticePath(w.schoolId), {
    title: secret('通知'), body: secret('正文'), kind: 'information', classId: w.classId, dueAt: null, ...overrides,
  });
  return post(w.teacher, `${noticePath(w.schoolId, notice.id)}/publish`, { expectedVersion: notice.version });
}

function readStream(session, path, abortSignal) {
  return fetch(`${process.env.BASE_URL}${path}`, {
    headers: { Cookie: session.cookie, Accept: 'text/event-stream' }, signal: abortSignal,
  });
}

async function nextDataEvent(response, predicate, timeoutMs = 9000) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const deadline = Date.now() + timeoutMs;
  try {
    while (Date.now() < deadline) {
      const remaining = deadline - Date.now();
      const chunk = await Promise.race([
        reader.read(),
        new Promise((_, reject) => setTimeout(() => reject(new Error('SSE wait timed out')), remaining)),
      ]);
      if (chunk.done) throw new Error('SSE stream ended before an event arrived');
      buffer += decoder.decode(chunk.value, { stream: true });
      for (const block of buffer.split('\n\n')) {
        const line = block.split('\n').find(item => item.startsWith('data: '));
        if (!line) continue;
        const data = JSON.parse(line.slice(6));
        if (predicate(data)) return data;
      }
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  throw new Error('SSE wait timed out');
}

/** Collects every data event written inside a fixed window; used to prove the
 * stream does not repeat a row when the cursor has not advanced. */
async function collectDataEvents(response, windowMs) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const events = [];
  let buffer = '';
  const deadline = Date.now() + windowMs;
  try {
    while (Date.now() < deadline) {
      const chunk = await Promise.race([
        reader.read(),
        new Promise(resolve => setTimeout(() => resolve(null), deadline - Date.now())),
      ]);
      if (chunk === null || chunk.done) return events;
      buffer += decoder.decode(chunk.value, { stream: true });
      const blocks = buffer.split('\n\n');
      buffer = blocks.pop() ?? '';
      for (const block of blocks) {
        const line = block.split('\n').find(item => item.startsWith('data: '));
        if (line) events.push(JSON.parse(line.slice(6)));
      }
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  return events;
}

describe('D20 type/channel preferences, simulated quiet dispatch and SSE invalidation', { concurrency: false }, () => {
  after(closeResources);

  test('preferences persist by type and channel; quiet hours delay the simulated queue; SSE announces metadata changes', async () => {
    const w = await world();
    const defaults = await get(w.guardian, preferencePath(w.schoolId));
    assert.equal(defaults.channel, 'online');
    assert.equal(defaults.informationEnabled, true);
    assert.equal(defaults.receiptEnabled, true);

    const saved = await put(w.guardian, preferencePath(w.schoolId), {
      expectedVersion: 0, reminderDays: 2, quietFrom: '00:00', quietTo: '23:59',
      channel: 'phone', informationEnabled: false, receiptEnabled: true,
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.data.channel, 'phone');
    assert.equal(saved.data.informationEnabled, false);
    assert.equal(saved.data.version, 1);
    denied(await http(preferencePath(w.schoolId), { session: w.teacher }), 404);

    const info = await publish(w, { kind: 'information' });
    const action = await publish(w, { kind: 'action', dueAt: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString() });
    const receipt = await publish(w, { kind: 'receipt', dueAt: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString() });

    await adminWork(w.schoolId, async client => {
      await client.query('SELECT core.notification_dispatch_plan($1,200)', [w.schoolId]);
    });
    const queue = await get(w.guardian, dispatchPath(w.schoolId));
    const infoRow = queue.items.find(item => item.notificationId === info.id);
    const actionRow = queue.items.find(item => item.notificationId === action.id);
    const receiptRow = queue.items.find(item => item.notificationId === receipt.id);
    assert.equal(infoRow.status, 'suppressed');
    assert.equal(actionRow.status, 'scheduled');
    assert.equal(receiptRow.status, 'scheduled');
    assert.equal(actionRow.channel, 'phone');
    assert.ok(new Date(actionRow.scheduledFor).getTime() > Date.now());
    assert.match(actionRow.reason, /静默/);
    denied(await http(dispatchPath(w.schoolId), { session: w.teacher }), 404);

    const notDue = await get(w.guardian, dispatchPath(w.schoolId));
    assert.equal(notDue.items.find(item => item.notificationId === action.id).status, 'scheduled');
    assert.equal(notDue.items.find(item => item.notificationId === receipt.id).status, 'scheduled');
    await adminWork(w.schoolId, async client => {
      await client.query(`UPDATE core.notification_dispatches SET scheduled_for=clock_timestamp()-interval '1 minute'
        WHERE school_id=$1 AND status='scheduled' AND notification_id=ANY($2::uuid[])`,
      [w.schoolId, [action.id, receipt.id]]);
    });
    await adminWork(w.schoolId, async client => {
      await client.query('SELECT core.notification_dispatch_tick($1,50)', [w.schoolId]);
    });
    const afterRelease = await get(w.guardian, dispatchPath(w.schoolId));
    assert.equal(afterRelease.items.find(item => item.notificationId === action.id).status, 'sent');
    assert.equal(afterRelease.items.find(item => item.notificationId === receipt.id).status, 'sent');
    assert.equal(afterRelease.items.find(item => item.notificationId === info.id).status, 'suppressed');

    const controller = new AbortController();
    const stream = await readStream(w.guardian, streamPath(w.schoolId), controller.signal);
    assert.equal(stream.status, 200);
    assert.match(stream.headers.get('content-type') ?? '', /text\/event-stream/);
    const pending = nextDataEvent(stream, data => data.notificationId === receipt.id || data.status === 'published');
    await publish(w, { kind: 'information', title: secret('变更通知') });
    const event = await pending;
    controller.abort();
    assert.equal(event.type, 'notification.changed');
    assert.ok(event.notificationId);
    assert.ok(!('title' in event) && !('body' in event));

    denied(await http(streamPath(ids.schoolB), { session: w.guardian }), 404);
  });

  test('the invalidation cursor is (updated_at, id): a millisecond Date can neither repeat nor skip a row', async () => {
    const w = await world();
    const first = await publish(w, { kind: 'information' });
    const second = await publish(w, { kind: 'information' });
    // Pin both rows to one microsecond instant. Its tail cannot be rebuilt from a
    // JS Date (millisecond precision), so the feed must hand back exact text.
    const cursor = '2026-11-24T10:00:00.123456Z';
    await adminWork(w.schoolId, async client => {
      await client.query("UPDATE core.notifications SET updated_at='2026-11-24 10:00:00.123456+00'::timestamptz WHERE school_id=$1 AND id=ANY($2::uuid[])",
        [w.schoolId, [first.id, second.id]]);
    });
    const feed = (since, sinceId) => scoped(w.guardian, w.schoolId, async client => (await client.query(
      'SELECT notification_id,updated_at,cursor FROM core.notification_change_feed($1,$2::timestamptz,$3::uuid)',
      [w.schoolId, since, sinceId])).rows);
    const ours = rows => rows.filter(row => row.notification_id === first.id || row.notification_id === second.id)
      .sort((left, right) => (left.notification_id < right.notification_id ? -1 : 1));
    const seen = ours(await feed('2026-11-24T09:59:00.000000Z', '00000000-0000-0000-0000-000000000000'));
    assert.equal(seen.length, 2, 'both published notices are delivered');
    assert.equal(seen[0].cursor, cursor, 'the cursor keeps the exact microseconds instead of a millisecond Date');
    assert.equal(seen[0].cursor, seen[1].cursor, 'both rows share the same timestamp');
    assert.deepEqual(ours(await feed(seen[0].cursor, seen[0].notification_id)).map(row => row.notification_id),
      [seen[1].notification_id], 'the id breaks the tie, so the second row is not skipped');
    assert.deepEqual(ours(await feed(seen[1].cursor, seen[1].notification_id)), [], 'an advanced cursor never re-delivers a row');
    assert.equal(ours(await feed('2026-11-24T10:00:00.123Z', '00000000-0000-0000-0000-000000000000')).length, 2,
      'a truncated cursor from before the change still resolves the rows once');
  });

  test('the SSE stream never re-delivers the same metadata change across polls', async () => {
    const w = await world();
    const controller = new AbortController();
    const stream = await readStream(w.guardian, streamPath(w.schoolId), controller.signal);
    assert.equal(stream.status, 200);
    const collecting = collectDataEvents(stream, 7000);
    const notice = await publish(w, { kind: 'information' });
    // Force a non-zero microsecond tail so the old millisecond cursor provably
    // repeated the newest row on the next poll.
    await adminWork(w.schoolId, async client => {
      await client.query("UPDATE core.notifications SET updated_at=clock_timestamp()+interval '0.0001 seconds' WHERE school_id=$1 AND id=$2",
        [w.schoolId, notice.id]);
    });
    const events = await collecting;
    controller.abort();
    const keys = events.map(event => `${event.notificationId}:${event.version}`);
    assert.ok(keys.some(key => key.startsWith(`${notice.id}:`)), 'the published notice is announced');
    assert.equal(new Set(keys).size, keys.length, `no event may repeat across polls: ${keys.join(',')}`);
    assert.ok(events.every(event => event.type === 'notification.changed'));
    assert.ok(events.every(event => !('title' in event) && !('body' in event)), 'the stream stays metadata-only');
  });
});