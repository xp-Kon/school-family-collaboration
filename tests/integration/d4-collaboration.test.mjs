import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { after, describe, test } from 'node:test';
import {
  ids, key, school, http, status, denied, get, post, database, scoped, quote,
  auditFailure, drain, closeResources,
} from './d3-helpers.mjs';

// Independent acceptance against the frozen collaboration contract. All actors,
// classes, students and links below are NEW, in the runner's temporary cluster.
// Never repair/re-enable D1-D3 seed relationships or touch a development DB.
const slots = (s, id) => `${school(s)}/appointment-slots${id ? `/${id}` : ''}`;
const bookings = (s, id) => `${school(s)}/appointments${id ? `/${id}` : ''}`;
const sha = value => createHash('sha256').update(value).digest('hex');
const tables = ['appointment_slots', 'appointments', 'collaboration_entries', 'collaboration_actions'];
const secret = label => `合成D4-${label}-${key()}`;
const at = hour => `2027-01-12T${String(hour).padStart(2, '0')}:00:00+08:00`;
const fact = (version, extra = {}) => ({ expectedVersion: version, kind: 'fact', text: secret('事实'), source: secret('来源'), occurredAt: at(8), ...extra });
const action = (version, ownerId, extra = {}) => ({ expectedVersion: version, ownerId, description: secret('行动'), dueAt: '2027-01-20T18:00:00+08:00', successCriterion: secret('达成标准'), ...extra });
const request = (session, path, body, extra = {}) => http(path, { session, method: 'POST', body, ...extra });

async function adminWork(schoolId, run) {
  const client = await database('admin').connect(); // d3 helper validates temporary cluster + API ports
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`stsf:school:${schoolId}`]);
    const result = await run(client);
    await client.query('COMMIT');
    return result;
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
}
async function world(size = 2, schoolId = ids.schoolA) {
  return adminWork(schoolId, async client => {
    const classId = key(), otherClassId = key();
    for (const id of [classId, otherClassId]) await client.query('INSERT INTO core.classes(school_id,id,name) VALUES ($1,$2,$3)', [schoolId, id, secret('独立班级')]);
    const actors = [];
    async function actor(role) {
      const id = key(), displayName = secret(role), token = randomBytes(32).toString('hex');
      const csrfToken = createHmac('sha256', token).update('stsf:csrf:v1').digest('hex');
      await client.query('INSERT INTO auth.accounts(id,actor_key,display_name) VALUES ($1,$2,$3)', [id, `d4-${id}`, displayName]);
      await client.query("INSERT INTO core.memberships(school_id,id,user_id,display_name,role,valid_from) VALUES ($1,$2,$2,$3,$4,now()-interval '1 day')", [schoolId, id, displayName, role]);
      await client.query("INSERT INTO auth.sessions(token_hash,account_id,csrf_hash,expires_at) VALUES ($1,$2,$3,now()+interval '2 hours')", [sha(token), id, sha(csrfToken)]);
      const session = { user: { id, displayName }, csrfToken, cookie: `stsf_session=${token}`, tokenHash: sha(token) };
      actors.push(id);
      return session;
    }
    const host = await actor('teacher'), colleague = await actor('teacher');
    for (const teacher of [host, colleague]) await client.query("INSERT INTO core.teaching_assignments(school_id,teacher_id,class_id,valid_from) VALUES ($1,$2,$3,now()-interval '1 day')", [schoolId, teacher.user.id, classId]);
    const guardians = [];
    for (let i = 0; i < size; i++) {
      const guardian = await actor('guardian');
      guardian.studentId = key();
      await client.query('INSERT INTO core.students(school_id,id,class_id,name) VALUES ($1,$2,$3,$4)', [schoolId, guardian.studentId, classId, secret(`学生${i}`)]);
      await client.query("INSERT INTO core.guardian_links(school_id,id,guardian_id,student_id,verified,valid_from) VALUES ($1,$2,$3,$4,true,now()-interval '1 day')", [schoolId, key(), guardian.user.id, guardian.studentId]);
      guardians.push(guardian);
    }
    const coGuardian = await actor('guardian');
    coGuardian.studentId = guardians[0].studentId;
    await client.query("INSERT INTO core.guardian_links(school_id,id,guardian_id,student_id,verified,valid_from) VALUES ($1,$2,$3,$4,true,now()-interval '1 day')", [schoolId, key(), coGuardian.user.id, coGuardian.studentId]);
    return { schoolId, classId, otherClassId, host, colleague, guardians, coGuardian, actorIds: actors };
  });
}
const slotInput = (w, extra = {}) => ({ classId: w.classId, startsAt: at(9), endsAt: at(10), capacity: 10, ...extra });
const createSlot = (w, extra = {}, host = w.host) => post(host, slots(w.schoolId), slotInput(w, extra));
const bookInput = (slot, guardian, extra = {}) => ({ slotId: slot.id, expectedVersion: slot.version, studentId: guardian.studentId, topic: secret('预约主题'), channel: 'in_person', ...extra });
const book = (w, slot, guardian = w.guardians[0], extra = {}) => post(guardian, bookings(w.schoolId), bookInput(slot, guardian, extra));
async function fixture() {
  const w = await world();
  const slot = await createSlot(w);
  return { ...w, slot, appointment: await book(w, slot) };
}
async function metadata(w, aggregateId) {
  const result = {};
  for (const table of ['audit_events', 'outbox', 'idempotency_keys']) {
    const clause = table === 'idempotency_keys' ? 'actor_id=ANY($1::uuid[])' : 'aggregate_id=$1';
    result[table] = (await database('admin').query(`SELECT to_jsonb(t) AS row FROM core.${quote(table)} t WHERE ${clause} ORDER BY to_jsonb(t)::text`, [table === 'idempotency_keys' ? w.actorIds : aggregateId])).rows.map(row => row.row);
  }
  return result;
}
async function write(w, actor, view, suffix, body) {
  const path = `${bookings(w.schoolId, view.id)}/${suffix}`, idempotencyKey = key();
  const input = { ...body, expectedVersion: view.version };
  const result = await post(actor, path, input, idempotencyKey);
  assert.equal(result.id, view.id);
  assert.equal(result.version, view.version + 1, `${suffix} increments exactly once`);
  const effects = await metadata(w, view.id);
  assert.deepEqual(await post(actor, path, input, idempotencyKey), result, `${suffix} replay is not another write`);
  assert.deepEqual(await metadata(w, view.id), effects);
  denied(await request(actor, path, input), 409);
  return result;
}
async function complete(w, appointment, outcome = 'not_improved') {
  let view = await write(w, w.host, appointment, 'entries', fact(appointment.version));
  view = await write(w, w.host, view, 'actions', action(view.version, w.guardians[0].user.id));
  view = await write(w, w.guardians[0], view, `actions/${view.actions.at(-1).id}/respond`, { decision: 'decline', note: '' });
  return write(w, w.host, view, 'review', { outcome, text: secret('复核') });
}
async function sqlRows(actor, schoolId, table) {
  assert.ok(tables.includes(table));
  return scoped(actor, schoolId, async client => (await client.query(`SELECT to_jsonb(t) AS row FROM core.${quote(table)} t`)).rows.map(row => row.row));
}
async function pageAll(actor, path, limit = 1) {
  const items = [], cursors = new Set();
  let cursor;
  do {
    const page = await get(actor, `${path}?limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    assert.ok(page.items.length <= limit);
    assert.ok(page.items.length > 0 || page.nextCursor === null, 'authorize before pagination; no empty pages hiding visible rows');
    items.push(...page.items);
    cursor = page.nextCursor;
    assert.ok(cursor === null || typeof cursor === 'string');
    if (cursor) { assert.ok(!cursors.has(cursor), 'cursor must advance'); cursors.add(cursor); }
    assert.ok(cursors.size < 150, 'bounded traversal');
  } while (cursor);
  assert.equal(new Set(items.map(item => item.id)).size, items.length);
  return items;
}

describe('D4 independent UC-03 appointment/action closed loop', { concurrency: false }, () => {
  after(closeResources);

  test('frozen synthetic policy; only current own-class teacher can host; strict bounded slots and half-open host exclusion', async () => {
    const w = await world();
    const policy = await get(w.guardians[0], `${school(w.schoolId)}/collaboration-policy`);
    for (const [name, value] of Object.entries({ version: 'synthetic-collaboration-v1', synthetic: true, timezone: 'Asia/Shanghai', maxCapacity: 10, maxSlotHours: 4, maxActions: 50, maxEntries: 50, maxTopicLength: 500, maxTextLength: 2000 })) assert.equal(policy[name], value);
    assert.match(policy.notice, /一般沟通/);
    assert.match(policy.notice, /保密求助入口/);
    denied(await http(`${school(ids.schoolB)}/collaboration-policy`, { session: w.host }), 404);
    denied(await http(`${school(w.schoolId)}/collaboration-policy`), 401);
    for (const extra of [{ capacity: 0 }, { capacity: 11 }, { capacity: 1.5 }, { capacity: '2' }, { endsAt: at(9) }, { endsAt: at(8) }, { endsAt: '2027-01-12T13:00:01+08:00' }, { startsAt: 'not-a-date' }, { startsAt: '2027-01-12T09:00:00' }, { hostId: w.colleague.user.id }]) {
      denied(await request(w.host, slots(w.schoolId), slotInput(w, extra)), 400);
    }
    for (const classId of [w.otherClassId, ids.classB]) denied(await request(w.host, slots(w.schoolId), slotInput(w, { classId })), 404);
    denied(await request(w.guardians[0], slots(w.schoolId), slotInput(w)), [403, 404]);
    const first = await createSlot(w, { capacity: 1, endsAt: at(13) }); // exactly 4h
    assert.equal(first.hostId, w.host.user.id);
    assert.equal(first.version, 1);
    for (const extra of [{ startsAt: at(8), endsAt: at(10) }, { startsAt: at(10), endsAt: at(11) }, { startsAt: at(12), endsAt: at(14) }]) {
      denied(await request(w.host, slots(w.schoolId), slotInput(w, extra)), 409);
    }
    const adjacent = await createSlot(w, { startsAt: at(13), endsAt: at(14) });
    assert.equal(adjacent.status, 'open');
    const otherHost = await createSlot(w, {}, w.colleague);
    assert.notEqual(otherHost.hostId, first.hostId);
    denied(await http(slots(w.schoolId, first.id), { session: w.colleague }), 404);
    assert.equal((await get(w.coGuardian, slots(w.schoolId, first.id))).id, first.id);
    const cancelKey = key(), cancelBody = { expectedVersion: first.version };
    const cancelled = await post(w.host, `${slots(w.schoolId, first.id)}/cancel`, cancelBody, cancelKey);
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(cancelled.version, first.version + 1);
    assert.deepEqual(await post(w.host, `${slots(w.schoolId, first.id)}/cancel`, cancelBody, cancelKey), cancelled);
    denied(await request(w.host, `${slots(w.schoolId, first.id)}/cancel`, cancelBody), 409);
    assert.equal((await createSlot(w)).status, 'open', 'cancelled slots no longer exclude overlap');
  });

  test('100 distinct students and 100 distinct guardians race for ten seats: exactly 10 wins, 90 conflicts; cancellation releases capacity', async () => {
    const w = await world(100), slot = await createSlot(w);
    assert.equal(new Set(w.guardians.map(g => g.studentId)).size, 100);
    assert.equal(new Set(w.guardians.map(g => g.user.id)).size, 100);
    // Real contention still happens through the per-school advisory lock. Waves
    // of ten keep every request on a live pool connection while all ten seats
    // are contended concurrently, instead of exhausting the ten-connection pool.
    const results = [];
    for (let offset = 0; offset < w.guardians.length; offset += 10) {
      results.push(...await Promise.all(w.guardians.slice(offset, offset + 10).map(g => request(g, bookings(w.schoolId), bookInput(slot, g)))));
    }
    const winners = results.map((result, index) => ({ result, guardian: w.guardians[index] })).filter(({ result }) => [200, 201].includes(result.status));
    assert.equal(winners.length, 10);
    assert.equal(results.filter(result => result.status === 409).length, 90);
    for (const result of results.filter(result => result.status === 409)) denied(result, 409);
    assert.equal((await get(w.host, slots(w.schoolId, slot.id))).version, slot.version, 'booking never changes slot.version');
    assert.equal((await pageAll(w.host, bookings(w.schoolId), 50)).filter(item => item.slotId === slot.id && item.status === 'confirmed').length, 10);
    const winner = winners[0];
    const cancelled = await write(w, winner.guardian, winner.result.data, 'cancel', {});
    assert.equal(cancelled.status, 'cancelled');
    const loser = w.guardians[results.findIndex(result => result.status === 409)];
    assert.equal((await book(w, slot, loser)).status, 'confirmed');
    denied(await request(winner.guardian, bookings(w.schoolId), bookInput(slot, winner.guardian)), 409);
    const sideEffects = await database('admin').query('SELECT count(*)::int AS n FROM core.audit_events WHERE aggregate_id=ANY($1::uuid[]) AND action=$2', [winners.map(item => item.result.data.id), 'appointment.booked']);
    assert.equal(sideEffects.rows[0].n, 10);
  });

  test('book versus slot cancel is atomic; slot cancellation preserves completed appointments and increments each confirmed appointment once', async () => {
    const w = await fixture();
    const completed = await complete(w, w.appointment);
    assert.equal(completed.status, 'completed');
    const confirmed = await book(w, w.slot, w.guardians[1]);
    const newcomer = w.coGuardian; // original student's completed seat still counts and cannot double-book
    denied(await request(newcomer, bookings(w.schoolId), bookInput(w.slot, newcomer)), 409);
    const cancelledSlot = await post(w.host, `${slots(w.schoolId, w.slot.id)}/cancel`, { expectedVersion: w.slot.version });
    assert.equal(cancelledSlot.version, w.slot.version + 1);
    assert.deepEqual(await get(w.host, bookings(w.schoolId, completed.id)), completed);
    const cancelled = await get(w.host, bookings(w.schoolId, confirmed.id));
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(cancelled.version, confirmed.version + 1);
    denied(await request(w.guardians[1], bookings(w.schoolId), bookInput(w.slot, w.guardians[1])), 409);
    for (let round = 0; round < 3; round++) {
      const race = await world(3), slot = await createSlot(race, { capacity: 1 });
      const occupied = await book(race, slot);
      const [cancel, booking] = await Promise.all([
        request(race.guardians[0], `${bookings(race.schoolId, occupied.id)}/cancel`, { expectedVersion: occupied.version }),
        request(race.guardians[1], bookings(race.schoolId), bookInput(slot, race.guardians[1])),
      ]);
      status(cancel);
      status(booking, [200, 201, 409]);
      if (booking.status === 409) await book(race, slot, race.guardians[1]);
      assert.equal((await pageAll(race.host, bookings(race.schoolId))).filter(item => item.status === 'confirmed').length, 1);
      const second = await createSlot(race, { startsAt: at(14), endsAt: at(15) });
      const [slotCancel, concurrentBook] = await Promise.all([
        request(race.host, `${slots(race.schoolId, second.id)}/cancel`, { expectedVersion: second.version }),
        request(race.guardians[2], bookings(race.schoolId), bookInput(second, race.guardians[2])),
      ]);
      status(slotCancel);
      status(concurrentBook, [200, 201, 409]);
      if ([200, 201].includes(concurrentBook.status)) {
        const current = await get(race.host, bookings(race.schoolId, concurrentBook.data.id));
        assert.equal(current.status, 'cancelled');
        assert.equal(current.version, concurrentBook.data.version + 1);
      }
      assert.equal((await pageAll(race.host, bookings(race.schoolId))).filter(item => item.slotId === second.id && item.status === 'confirmed').length, 0);
    }
    const full = await world(), fullSlot = await createSlot(full, { capacity: 1 });
    await complete(full, await book(full, fullSlot));
    denied(await request(full.guardians[1], bookings(full.schoolId), bookInput(fullSlot, full.guardians[1])), 409); // completed uses capacity
  });

  test('booking replay/body hash, own verified child, duplicate child, guardian overlap and child overlap across hosts', async () => {
    const w = await world(), slot = await createSlot(w), guardian = w.guardians[0];
    const body = bookInput(slot, guardian, { topic: '长'.repeat(500), channel: 'phone' }), bookingKey = key();
    const view = await post(guardian, bookings(w.schoolId), body, bookingKey);
    assert.equal(view.topic, body.topic);
    assert.equal(view.channel, 'phone');
    const effects = await metadata(w, view.id);
    assert.deepEqual(await post(guardian, bookings(w.schoolId), body, bookingKey), view);
    assert.deepEqual(await metadata(w, view.id), effects);
    denied(await request(guardian, bookings(w.schoolId), { ...body, topic: '不同正文' }, { idempotencyKey: bookingKey }), 409);
    for (const actor of [guardian, w.coGuardian]) denied(await request(actor, bookings(w.schoolId), bookInput(slot, actor)), 409);
    for (const extra of [{ topic: 'x'.repeat(501) }, { channel: 'email' }, { expectedVersion: 0 }, { expectedVersion: '1' }]) denied(await request(w.guardians[1], bookings(w.schoolId), bookInput(slot, w.guardians[1], extra)), 400);
    denied(await request(w.guardians[1], bookings(w.schoolId), bookInput(slot, w.guardians[1], { expectedVersion: slot.version + 1 })), 409);
    denied(await request(guardian, bookings(w.schoolId), bookInput(slot, guardian, { studentId: w.guardians[1].studentId })), 404);
    const overlapping = await createSlot(w, { startsAt: '2027-01-12T09:30:00+08:00', endsAt: '2027-01-12T10:30:00+08:00' }, w.colleague);
    denied(await request(w.coGuardian, bookings(w.schoolId), bookInput(overlapping, w.coGuardian)), 409, [view.topic]);
    await adminWork(w.schoolId, client => client.query("INSERT INTO core.guardian_links(school_id,id,guardian_id,student_id,verified) VALUES ($1,$2,$3,$4,true)", [w.schoolId, key(), guardian.user.id, w.guardians[1].studentId]));
    denied(await request(guardian, bookings(w.schoolId), bookInput(overlapping, guardian, { studentId: w.guardians[1].studentId })), 409);
    const adjacent = await createSlot(w, { startsAt: at(10), endsAt: at(11) });
    assert.equal((await book(w, adjacent)).status, 'confirmed');
    const cancelled = await write(w, guardian, view, 'cancel', {});
    assert.equal(cancelled.status, 'cancelled');
    assert.notEqual((await book(w, slot)).id, view.id, 'cancelled student may book again with a new key');
  });

  test('every write checks authentication, Origin, CSRF, key and optimistic version before any side effect', async () => {
    const w = await fixture(), g = w.guardians[0];
    const proposed = await write(w, w.host, w.appointment, 'actions', action(w.appointment.version, g.user.id));
    const responded = await write(w, g, proposed, `actions/${proposed.actions[0].id}/respond`, { decision: 'decline', note: '' });
    const ready = await write(w, w.host, responded, 'entries', fact(responded.version));
    const anotherSlot = await createSlot(w, { startsAt: at(14), endsAt: at(15) });
    const completed = await complete(w, await book(w, anotherSlot));
    const p = bookings(w.schoolId, ready.id);
    const operations = [
      [w.host, slots(w.schoolId), slotInput(w, { startsAt: at(16), endsAt: at(17) })],
      [w.host, `${slots(w.schoolId, w.slot.id)}/cancel`, { expectedVersion: w.slot.version }],
      [w.guardians[1], bookings(w.schoolId), bookInput(w.slot, w.guardians[1])],
      [g, `${p}/cancel`, { expectedVersion: ready.version }],
      [w.host, `${p}/entries`, fact(ready.version)],
      [g, `${p}/actions`, action(ready.version, w.host.user.id)],
      [g, `${p}/actions/${proposed.actions[0].id}/respond`, { expectedVersion: ready.version, decision: 'accept', note: '' }],
      [w.host, `${p}/review`, { expectedVersion: ready.version, outcome: 'adjust', text: secret('调整') }],
      [g, `${bookings(w.schoolId, completed.id)}/appeal`, { expectedVersion: completed.version, text: secret('申诉') }],
    ];
    const effects = await metadata(w, ready.id);
    for (const [actor, path, body] of operations) {
      denied(await http(path, { method: 'POST', body }), 401);
      for (const extra of [{ origin: null }, { origin: 'null' }, { origin: 'https://invalid.example' }, { csrf: null }, { csrf: 'bad' }, { csrf: w.coGuardian.csrfToken }]) denied(await request(actor, path, body, extra), 403);
      for (const idempotencyKey of [null, '', 'x'.repeat(129)]) denied(await request(actor, path, body, { idempotencyKey }), 400);
      if ('expectedVersion' in body) {
        for (const expectedVersion of [0, -1, 1.5, '1', null, Number.MAX_SAFE_INTEGER]) denied(await request(actor, path, { ...body, expectedVersion }), 400);
        denied(await request(actor, path, { ...body, expectedVersion: body.expectedVersion + 1 }), 409);
      }
    }
    // canReview/canAppeal are actor-specific; compare the actor-neutral state.
    const withoutActorCapability = view => { const { canReview, canAppeal, ...rest } = view; return rest; };
    assert.deepEqual(withoutActorCapability(await get(g, p)), withoutActorCapability(ready));
    assert.deepEqual(withoutActorCapability(await get(g, bookings(w.schoolId, completed.id))), withoutActorCapability(completed));
    assert.deepEqual(await metadata(w, ready.id), effects);
  });

  test('fact/disagreement, owner-only explicit decline/accept, unresolved review, adjustment/replacement and original guardian appeal preserve every record', async () => {
    const w = await fixture(), g = w.guardians[0], p = bookings(w.schoolId, w.appointment.id);
    let v = w.appointment;
    assert.equal(v.nextAction, 'meet_and_record');
    denied(await request(w.host, `${p}/review`, { expectedVersion: v.version, outcome: 'not_improved', text: '未收集事实行动' }), 409);
    const observation = fact(v.version);
    for (const extra of [{ source: undefined }, { occurredAt: undefined }, { source: 'x'.repeat(501) }, { text: 'x'.repeat(2001) }, { occurredAt: 'invalid' }]) denied(await request(w.host, `${p}/entries`, { ...observation, ...extra }), 400);
    v = await write(w, w.host, v, 'entries', observation);
    const disagreement = { kind: 'disagreement', text: secret('家长保存不同意见') };
    for (const extra of [{ source: '不允许的来源' }, { occurredAt: at(8) }]) denied(await request(g, `${p}/entries`, { ...disagreement, ...extra, expectedVersion: v.version }), 400);
    v = await write(w, g, v, 'entries', disagreement);
    assert.equal(v.entries.at(-1).source, null);
    assert.equal(v.entries.at(-1).occurredAt, null);
    for (const extra of [{ ownerId: w.colleague.user.id }, { ownerId: w.coGuardian.user.id }]) denied(await request(w.host, `${p}/actions`, action(v.version, g.user.id, extra)), [400, 404]);
    for (const extra of [{ description: 'x'.repeat(2001) }, { successCriterion: 'x'.repeat(501) }, { dueAt: 'invalid' }]) denied(await request(g, `${p}/actions`, action(v.version, w.host.user.id, extra)), 400);
    const original = action(v.version, g.user.id);
    v = await write(w, w.host, v, 'actions', original);
    const originalId = v.actions[0].id;
    assert.equal(v.actions[0].status, 'proposed');
    assert.equal(v.actions[0].respondedAt, null);
    for (const decision of ['accept', 'decline']) denied(await request(w.host, `${p}/actions/${originalId}/respond`, { expectedVersion: v.version, decision, note: '教师不可代确认' }), [403, 404]);
    denied(await request(w.host, `${p}/review`, { expectedVersion: v.version, outcome: 'not_improved', text: '未确认不能复核' }), 409);
    denied(await request(g, `${p}/actions/${originalId}/respond`, { expectedVersion: v.version, decision: 'decline', note: 'x'.repeat(2001) }), 400);
    v = await write(w, g, v, `actions/${originalId}/respond`, { decision: 'decline', note: secret('家长拒绝理由') });
    assert.equal(v.actions[0].status, 'declined');
    assert.ok(v.actions[0].respondedAt);
    denied(await request(g, `${p}/actions/${originalId}/respond`, { expectedVersion: v.version, decision: 'accept', note: '不能覆盖原拒绝' }), 409);
    denied(await request(g, `${p}/review`, { expectedVersion: v.version, outcome: 'adjust', text: '仅教师复核' }), [403, 404]);
    v = await write(w, w.host, v, 'review', { outcome: 'adjust', text: secret('调整而非归责') });
    assert.equal(v.status, 'confirmed');
    const retained = structuredClone(v.actions[0]);
    denied(await request(g, `${p}/actions`, action(v.version, w.host.user.id, { supersedesId: originalId })), [400, 409]);
    v = await write(w, g, v, 'actions', action(v.version, g.user.id, { supersedesId: originalId }));
    const replacement = v.actions.at(-1);
    assert.equal(replacement.supersedesId, originalId);
    assert.equal(replacement.status, 'proposed', 'a replacement requires NEW explicit owner response');
    assert.deepEqual(v.actions.find(item => item.id === originalId), retained);
    denied(await request(w.host, `${p}/actions`, action(v.version, g.user.id, { supersedesId: originalId })), 409);
    denied(await request(w.host, `${p}/review`, { expectedVersion: v.version, outcome: 'not_improved', text: '调整后仍需本人确认' }), 409);
    v = await write(w, g, v, `actions/${replacement.id}/respond`, { decision: 'accept', note: '' });
    v = await write(w, g, v, 'actions', action(v.version, w.host.user.id));
    const hostActionId = v.actions.at(-1).id;
    denied(await request(g, `${p}/actions/${hostActionId}/respond`, { expectedVersion: v.version, decision: 'accept', note: '不得代教师确认' }), [403, 404]);
    v = await write(w, w.host, v, `actions/${hostActionId}/respond`, { decision: 'accept', note: '' });
    const beforeReview = structuredClone(v);
    v = await write(w, w.host, v, 'review', { outcome: 'not_improved', text: secret('未改善记录') });
    assert.equal(v.status, 'completed');
    assert.equal(v.entries.at(-1).outcome, 'not_improved');
    assert.equal(v.entries.at(-1).kind, 'review');
    assert.deepEqual(v.actions, beforeReview.actions);
    assert.equal(v.entries.find(item => item.kind === 'disagreement').text, disagreement.text);
    assert.equal(v.canAppeal, false, 'host view never offers guardian appeal');
    assert.equal((await get(g, p)).canAppeal, true);
    denied(await request(w.host, `${p}/appeal`, { expectedVersion: v.version, text: '教师不能代申诉' }), [403, 404]);
    v = await write(w, g, v, 'appeal', { text: secret('原监护人申诉') });
    assert.equal(v.status, 'confirmed');
    assert.equal(v.entries.at(-1).kind, 'appeal');
    assert.deepEqual(v.actions, beforeReview.actions);
    assert.equal(v.historyTruncated, false);
    assert.equal(v.entries.length, beforeReview.entries.length + 2);
    for (const outcome of ['improved', 'insufficient']) {
      v = await write(w, w.host, v, 'review', { outcome, text: secret(outcome) });
      assert.equal(v.status, 'completed');
      v = await write(w, g, v, 'appeal', { text: secret('再次核实') });
      assert.equal(v.status, 'confirmed');
    }
  });

  test('concurrent optimistic writes have one winner and never silently discard the losing fact', async () => {
    const w = await fixture(), p = `${bookings(w.schoolId, w.appointment.id)}/entries`;
    const bodies = [fact(w.appointment.version), fact(w.appointment.version)];
    const results = await Promise.all([request(w.host, p, bodies[0]), request(w.guardians[0], p, bodies[1])]);
    assert.equal(results.filter(result => [200, 201].includes(result.status)).length, 1);
    assert.equal(results.filter(result => result.status === 409).length, 1);
    const current = await get(w.host, bookings(w.schoolId, w.appointment.id));
    assert.equal(current.version, w.appointment.version + 1);
    assert.equal(current.entries.length, 1);
    const loser = results.findIndex(result => result.status === 409);
    const final = await post(loser ? w.guardians[0] : w.host, p, { ...bodies[loser], expectedVersion: current.version });
    assert.equal(final.version, current.version + 1);
    assert.deepEqual(new Set(final.entries.map(entry => entry.text)), new Set(bodies.map(body => body.text)));
  });

  test('nonparticipants and cross-school identities get 404 for detail, writes, replay and SQL, even with same child/class', async () => {
    const w = await fixture(), other = await world(1, ids.schoolB), g = w.guardians[0];
    const replayKey = key(), body = fact(w.appointment.version), p = bookings(w.schoolId, w.appointment.id);
    let v = await post(w.host, `${p}/entries`, body, replayKey);
    v = await post(g, `${p}/actions`, action(v.version, g.user.id));
    const protectedTexts = [v.topic, body.text, body.source, v.actions[0].description];
    for (const actor of [w.colleague, w.coGuardian, w.guardians[1], other.host, other.guardians[0]]) {
      denied(await http(p, { session: actor }), 404, protectedTexts);
      for (const [suffix, input] of [['entries', fact(v.version)], ['actions', action(v.version, g.user.id)], [`actions/${v.actions[0].id}/respond`, { expectedVersion: v.version, decision: 'accept', note: '' }], ['review', { expectedVersion: v.version, outcome: 'adjust', text: '不可见' }], ['appeal', { expectedVersion: v.version, text: '不可见' }], ['cancel', { expectedVersion: v.version }]]) denied(await request(actor, `${p}/${suffix}`, input), 404, protectedTexts);
      denied(await request(actor, `${p}/entries`, body, { idempotencyKey: replayKey }), 404, protectedTexts);
      for (const table of tables.slice(1)) assert.deepEqual(await sqlRows(actor, w.schoolId, table), [], `${table} SQL RLS must hide body from ${actor.user.id}`);
      await assert.rejects(scoped(actor, w.schoolId, client => client.query(
        'UPDATE core.appointments SET topic=$1 WHERE id=$2', ['unauthorized', v.id])), error => error.code === '42501',
      'runtime has SELECT only, not an unrestricted table-write bypass');
      await assert.rejects(scoped(actor, w.schoolId, client => client.query(
        'SELECT core.collaboration_command($1,$2,$3,$4,$5::jsonb,$6,$7)',
        [w.schoolId, 'entry', v.id, v.version, JSON.stringify(fact(v.version)), key(), 'collaboration.entry_added'])), error => error.code === '42501',
      'the privileged SQL command must independently reject nonparticipants');
    }
    denied(await http(bookings(ids.schoolB, v.id), { session: w.host }), 404, protectedTexts);
    assert.equal((await sqlRows(w.host, w.schoolId, 'appointments')).find(row => row.id === v.id).topic, v.topic);
    assert.equal((await sqlRows(g, w.schoolId, 'collaboration_entries')).length, 1);
    assert.equal((await sqlRows(g, w.schoolId, 'collaboration_actions')).length, 1);
    for (const actor of [w.colleague, w.coGuardian, w.guardians[1]]) assert.deepEqual((await get(actor, `${bookings(w.schoolId)}?limit=1`)).items, []);
  });

  test('current authorization precedes replay: revoked, expired, unverified, inactive, moved student and lost host assignment; no old fixture restored', async () => {
    const cases = [
      ['revoked link', 'guardian', "UPDATE core.guardian_links SET revoked_at=now(),version=version+1 WHERE school_id=$1 AND guardian_id=$2"],
      ['expired link', 'guardian', "UPDATE core.guardian_links SET valid_to=now()-interval '1 second' WHERE school_id=$1 AND guardian_id=$2"],
      ['unverified link', 'guardian', 'UPDATE core.guardian_links SET verified=false WHERE school_id=$1 AND guardian_id=$2'],
      ['revoked membership', 'guardian', 'UPDATE core.memberships SET revoked_at=now(),version=version+1 WHERE school_id=$1 AND user_id=$2'],
      ['expired membership', 'guardian', "UPDATE core.memberships SET valid_to=now()-interval '1 second' WHERE school_id=$1 AND user_id=$2"],
      ['inactive child', 'guardian', 'UPDATE core.students SET active=false WHERE school_id=$1 AND id=$3'],
      ['moved child', 'guardian', 'UPDATE core.students SET class_id=$4 WHERE school_id=$1 AND id=$3'],
      ['expired assignment', 'host', "UPDATE core.teaching_assignments SET valid_to=now()-interval '1 second' WHERE school_id=$1 AND teacher_id=$2"],
      ['inactive assignment', 'host', 'UPDATE core.teaching_assignments SET active=false WHERE school_id=$1 AND teacher_id=$2'],
    ];
    for (const [label, role, sql] of cases) {
      const w = await fixture(), actor = role === 'host' ? w.host : w.guardians[0], p = bookings(w.schoolId, w.appointment.id);
      const body = fact(w.appointment.version), replayKey = key();
      const view = await post(actor, `${p}/entries`, body, replayKey);
      const effects = await metadata(w, view.id);
      // Prior HTTP is fully awaited, and revocation uses the EXACT school lock.
      await adminWork(w.schoolId, client => {
        const params = [w.schoolId, actor.user.id, w.guardians[0].studentId, w.otherClassId];
        const arity = Math.max(...[...sql.matchAll(/\$(\d+)/g)].map(match => Number(match[1])));
        // Explicit casts resolve unused positional parameters in transfer queries.
        return client.query(`WITH context AS (SELECT $1::uuid,$2::uuid${arity >= 3 ? ',$3::uuid' : ''}${arity >= 4 ? ',$4::uuid' : ''}) ${sql}`, params.slice(0, arity));
      });
      denied(await http(p, { session: actor }), 404, [view.topic, body.text]);
      denied(await request(actor, `${p}/entries`, body, { idempotencyKey: replayKey }), 404, [view.topic, body.text]);
      denied(await request(actor, `${p}/entries`, fact(view.version)), 404);
      for (const table of tables.slice(1)) assert.deepEqual(await sqlRows(actor, w.schoolId, table), [], `${label} applies to SQL ${table}`);
      assert.deepEqual(await metadata(w, view.id), effects, `${label} rejected replay has zero effects`);
      if (role === 'guardian') denied(await request(actor, bookings(w.schoolId), bookInput(w.slot, actor)), 404);
    }
    for (const mode of ['expired session', 'inactive account']) {
      const w = await fixture(), g = w.guardians[0], p = bookings(w.schoolId, w.appointment.id), body = fact(w.appointment.version), replayKey = key();
      await post(g, `${p}/entries`, body, replayKey);
      await adminWork(w.schoolId, client => mode === 'expired session'
        ? client.query("UPDATE auth.sessions SET expires_at=now()-interval '1 second' WHERE token_hash=$1", [g.tokenHash])
        : client.query('UPDATE auth.accounts SET active=false WHERE id=$1', [g.user.id]));
      denied(await http(p, { session: g }), 401);
      denied(await request(g, `${p}/entries`, body, { idempotencyKey: replayKey }), 401);
    }
  });

  test('authorized pagination never leaks hidden appointments/slots, duplicates or cross-school cursors', async () => {
    const w = await world();
    const visible = [], hidden = [];
    for (let i = 0; i < 4; i++) {
      const slot = await createSlot(w, { startsAt: at(9 + i), endsAt: at(10 + i) });
      visible.push(await book(w, slot));
      hidden.push(await book(w, slot, w.guardians[1]));
    }
    const list = await pageAll(w.guardians[0], bookings(w.schoolId));
    assert.deepEqual(new Set(list.map(item => item.id)), new Set(visible.map(item => item.id)));
    for (const item of hidden) assert.ok(!JSON.stringify(list).includes(item.topic));
    assert.equal((await pageAll(w.host, bookings(w.schoolId))).length, 8);
    assert.equal((await pageAll(w.guardians[0], slots(w.schoolId))).length, 4);
    assert.deepEqual(await pageAll(w.colleague, slots(w.schoolId)), []);
    for (const path of [bookings(w.schoolId), slots(w.schoolId)]) {
      for (const limit of ['0', '-1', '51', '1.5', 'abc']) denied(await http(`${path}?limit=${limit}`, { session: w.host }), 400);
      denied(await http(`${path}?cursor=not-a-cursor`, { session: w.host }), 400);
      const first = await get(w.host, `${path}?limit=1`);
      assert.equal(first.items.length, 1);
      assert.ok(first.nextCursor);
      const b = await world(1, ids.schoolB);
      denied(await http(`${path.replace(w.schoolId, ids.schoolB)}?cursor=${encodeURIComponent(first.nextCursor)}`, { session: b.host }), 404);
    }
  });

  test('50 actions/entries remain intact; overflow rejects instead of hiding unanswered proposals', async () => {
    const w = await fixture(), p = bookings(w.schoolId, w.appointment.id);
    let v = w.appointment;
    for (let i = 0; i < 50; i++) {
      const next = await post(w.host, `${p}/actions`, action(v.version, w.guardians[0].user.id));
      assert.equal(next.version, v.version + 1);
      v = next;
    }
    assert.equal(v.actions.length, 50);
    assert.ok(v.actions.every(item => item.status === 'proposed'));
    const before = structuredClone(v);
    denied(await request(w.host, `${p}/actions`, action(v.version, w.host.user.id)), [400, 409]);
    assert.deepEqual(await get(w.host, p), before);
    for (let i = 0; i < 50; i++) v = await post(w.guardians[0], `${p}/entries`, { expectedVersion: v.version, kind: 'disagreement', text: secret(`不同意见${i}`) });
    assert.equal(v.entries.length, 50);
    assert.equal(v.actions.length, 50);
    assert.equal(v.historyTruncated, false);
    const full = structuredClone(v);
    denied(await request(w.host, `${p}/entries`, fact(v.version)), [400, 409]);
    assert.deepEqual(await get(w.guardians[0], p), full);
  });

  test('new tables FORCE RLS, composite tenant FKs, and Worker has neither body privileges nor a command bypass', async () => {
    const w = await fixture(), b = await world(1, ids.schoolB), bSlot = await createSlot(b);
    const bAppointment = await book(b, bSlot);
    const catalog = (await database('admin').query(`SELECT c.relname,c.relrowsecurity,c.relforcerowsecurity,
      has_table_privilege('stsf_worker',c.oid,'SELECT') AS worker_select,
      has_table_privilege('stsf_worker',c.oid,'INSERT,UPDATE,DELETE,TRUNCATE') AS worker_write,
      has_table_privilege('stsf_app',c.oid,'INSERT,UPDATE,DELETE,TRUNCATE') AS app_write
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='core' AND c.relname=ANY($1::text[])`, [tables])).rows;
    assert.equal(catalog.length, 4);
    for (const table of catalog) {
      assert.equal(table.relrowsecurity, true);
      assert.equal(table.relforcerowsecurity, true);
      assert.equal(table.worker_select, false);
      assert.equal(table.worker_write, false);
      assert.equal(table.app_write, false);
      await assert.rejects(scoped(w.host, w.schoolId, client => client.query(`SELECT * FROM core.${quote(table.relname)}`), 'worker'), error => error.code === '42501');
      await assert.rejects(scoped(w.host, w.schoolId, client => client.query(`DELETE FROM core.${quote(table.relname)}`)), error => error.code === '42501');
    }
    const constraints = (await database('admin').query(`SELECT c.relname,con.conname,
      ARRAY_TO_STRING(ARRAY(SELECT a.attname FROM unnest(con.conkey) AS k(attnum) JOIN pg_attribute a ON a.attrelid=con.conrelid AND a.attnum=k.attnum ORDER BY k.attnum), ',') AS local_columns,
      ARRAY_TO_STRING(ARRAY(SELECT a.attname FROM unnest(con.confkey) AS k(attnum) JOIN pg_attribute a ON a.attrelid=con.confrelid AND a.attnum=k.attnum ORDER BY k.attnum), ',') AS referenced_columns
      FROM pg_constraint con JOIN pg_class c ON c.oid=con.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='core' AND c.relname=ANY($1::text[]) AND con.contype='f'`, [tables])).rows;
    assert.ok(constraints.length >= 10);
    for (const fk of constraints) {
      const localColumns = fk.local_columns.split(',');
      const referencedColumns = fk.referenced_columns.split(',');
      assert.equal(localColumns[0], 'school_id', fk.conname);
      assert.equal(referencedColumns[0], 'school_id', fk.conname);
      assert.ok(localColumns.length >= 2, fk.conname);
    }
    const functions = (await database('admin').query(`SELECT p.proname,p.prosecdef,p.proconfig,
      has_function_privilege('stsf_worker',p.oid,'EXECUTE') AS worker_execute,
      has_function_privilege('stsf_app',p.oid,'EXECUTE') AS app_execute
      FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
      WHERE n.nspname='core' AND p.proname IN ('collaboration_command','collaboration_emit','collaboration_time','collaboration_appointment_context')`)).rows;
    assert.equal(functions.length, 4);
    for (const fn of functions) {
      assert.equal(fn.worker_execute, false);
      assert.ok(fn.proconfig.some(value => /^search_path=pg_catalog,\s*core$/.test(value)));
      if (['collaboration_emit', 'collaboration_time'].includes(fn.proname)) assert.equal(fn.app_execute, false);
      if (fn.proname === 'collaboration_command') { assert.equal(fn.app_execute, true); assert.equal(fn.prosecdef, true); }
    }
    // A separate rollback-only transaction for each violation: these are real FK
    // failures, not API projections or privilege errors masking a missing FK.
    const attempts = [
      ['INSERT INTO core.appointment_slots(school_id,id,class_id,host_id,starts_at,ends_at,capacity) VALUES ($1,$2,$3,$4,$5,$6,1)', [b.schoolId, key(), w.classId, b.host.user.id, at(9), at(10)]],
      ['INSERT INTO core.appointments(school_id,id,slot_id,student_id,guardian_id,topic,channel) VALUES ($1,$2,$3,$4,$5,$6,$7)', [b.schoolId, key(), w.slot.id, b.guardians[0].studentId, b.guardians[0].user.id, '合成跨校FK', 'phone']],
      ['INSERT INTO core.collaboration_entries(school_id,id,appointment_id,kind,text,author_id,version) VALUES ($1,$2,$3,$4,$5,$6,2)', [b.schoolId, key(), w.appointment.id, 'disagreement', '合成跨校FK', b.host.user.id]],
      ['INSERT INTO core.collaboration_actions(school_id,id,appointment_id,description,owner_id,due_at,success_criterion,proposed_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$5)', [b.schoolId, key(), w.appointment.id, '合成跨校FK', b.host.user.id, at(11), '合成标准']],
    ];
    for (const [sql, values] of attempts) await assert.rejects(scoped(b.host, b.schoolId, client => client.query(sql, values), 'admin'), error => error.code === '23503');
    const proposed = await post(w.host, `${bookings(w.schoolId, w.appointment.id)}/actions`, action(w.appointment.version, w.host.user.id));
    await assert.rejects(scoped(b.host, b.schoolId, client => client.query(
      'INSERT INTO core.collaboration_actions(school_id,id,appointment_id,description,owner_id,due_at,success_criterion,proposed_by,supersedes_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$5,$8)',
      [b.schoolId, key(), bAppointment.id, '合成跨预约替代FK', b.host.user.id, at(11), '合成标准', proposed.actions[0].id]), 'admin'), error => error.code === '23503');
    await assert.rejects(scoped(w.host, w.schoolId, client => client.query(
      'SELECT core.collaboration_command($1,$2,$3,$4,$5::jsonb,$6,$7)',
      [w.schoolId, 'entry', w.appointment.id, proposed.version, JSON.stringify(fact(proposed.version)), key(), 'collaboration.entry_added']), 'worker'), error => error.code === '42501');
  });

  test('slot cancellation audit failure rolls back every confirmed booking and its versions/events/key', async () => {
    const w = await fixture();
    const second = await book(w, w.slot, w.guardians[1]);
    const before = await metadata(w, w.slot.id), firstEvents = await metadata(w, w.appointment.id), secondEvents = await metadata(w, second.id);
    const path = `${slots(w.schoolId, w.slot.id)}/cancel`, input = { expectedVersion: w.slot.version }, idempotencyKey = key();
    await auditFailure(w.schoolId, w.slot.id, async () => {
      denied(await request(w.host, path, input, { idempotencyKey }), 500);
      assert.equal((await get(w.host, slots(w.schoolId, w.slot.id))).version, w.slot.version);
      assert.deepEqual(await get(w.guardians[0], bookings(w.schoolId, w.appointment.id)), w.appointment);
      assert.deepEqual(await get(w.guardians[1], bookings(w.schoolId, second.id)), second);
      assert.deepEqual(await metadata(w, w.slot.id), before);
      assert.deepEqual(await metadata(w, w.appointment.id), firstEvents);
      assert.deepEqual(await metadata(w, second.id), secondEvents);
    });
    const cancelled = await post(w.host, path, input, idempotencyKey);
    assert.equal(cancelled.version, w.slot.version + 1);
    assert.equal((await get(w.host, bookings(w.schoolId, second.id))).version, second.version + 1);
  });

  test('audit failure rolls back business, outbox and key atomically; successful metadata carries no body and Worker only acknowledges events', async () => {
    const w = await fixture(), p = bookings(w.schoolId, w.appointment.id), g = w.guardians[0];
    const body = fact(w.appointment.version), faultKey = key();
    // Establish the valid state first; the audit fault must only wrap the write
    // that is expected to fail, never the legitimate prior writes.
    const validFact = await post(w.host, `${p}/entries`, body, key());
    assert.equal(validFact.version, w.appointment.version + 1);
    const afterValidWrite = await metadata(w, w.appointment.id);
    await auditFailure(w.schoolId, w.appointment.id, async () => {
      denied(await request(w.host, `${p}/entries`, { ...body, expectedVersion: validFact.version }, { idempotencyKey: faultKey }), 500, [body.text, body.source]);
      assert.deepEqual(await get(w.host, p), validFact);
      assert.deepEqual(await metadata(w, w.appointment.id), afterValidWrite);
    });
    let v = validFact;
    assert.equal(v.version, w.appointment.version + 1);
    assert.equal(v.entries.length, 1);
    const proposed = action(v.version, g.user.id);
    v = await write(w, w.host, v, 'actions', proposed);
    const responseNote = secret('拒绝正文');
    v = await write(w, g, v, `actions/${v.actions[0].id}/respond`, { decision: 'decline', note: responseNote });
    const reviewText = secret('复核正文');
    v = await write(w, w.host, v, 'review', { outcome: 'not_improved', text: reviewText });
    const appealText = secret('申诉正文');
    v = await write(w, g, v, 'appeal', { text: appealText });
    const effects = await metadata(w, v.id);
    const secrets = [v.topic, body.text, body.source, proposed.description, proposed.successCriterion, responseNote, reviewText, appealText];
    for (const [table, data] of Object.entries(effects)) {
      for (const text of secrets) assert.ok(!JSON.stringify(data).includes(text), `${table} must contain metadata only`);
      assert.ok(data.length > 0, `${table} positive control`);
    }
    assert.equal(effects.audit_events.length, v.version);
    assert.equal(effects.outbox.length, v.version);
    const expectedEvents = ['appointment.booked', 'collaboration.entry_added', 'collaboration.action_proposed', 'collaboration.action_responded', 'collaboration.reviewed', 'collaboration.appealed'];
    assert.deepEqual(effects.outbox.map(event => event.event_type).sort(), expectedEvents.sort());
    for (const event of effects.outbox) {
      assert.equal(event.aggregate_id, v.id);
      assert.ok(Number.isInteger(event.aggregate_version));
      assert.deepEqual(event.payload, {}, 'no real notification payload is emitted');
    }
    const noticesBefore = (await database('admin').query('SELECT count(*)::int AS n FROM core.notifications')).rows[0].n;
    await drain();
    const events = (await database('admin').query('SELECT id,status FROM core.outbox WHERE aggregate_id=$1', [v.id])).rows;
    assert.equal(events.length, v.version);
    assert.ok(events.every(event => event.status === 'completed'));
    assert.equal((await database('admin').query('SELECT count(*)::int AS n FROM core.inbox WHERE event_id=ANY($1::uuid[])', [events.map(event => event.id)])).rows[0].n, events.length);
    assert.equal((await database('admin').query('SELECT count(*)::int AS n FROM core.notifications')).rows[0].n, noticesBefore);
    assert.deepEqual(await get(g, p), { ...v, canAppeal: false });
  });
});
