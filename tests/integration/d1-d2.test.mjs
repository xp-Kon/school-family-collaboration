import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import {
  ids, key, webOrigin, schoolPath, noticePath, http, expectStatus, expectError,
  login, get, post, input, draft, publish, published, responseBody, recipient,
  untouched, database, scoped, count, workerOnce, drainWorker, closeTestResources,
} from './helpers.mjs';

// One file, sequential subtests, one runtime connection. Only explicitly
// labelled receipt races use Promise.all. Revocation is deliberately last.
describe('D1/D2 independent synthetic acceptance (AT-01/02/05/06/24/25)', { concurrency: false }, () => {
  let teacherA, teacherB, guardianA, guardianA2, guardianB;
  before(async () => {
    teacherA = await login('teacher-a');
    teacherB = await login('teacher-b');
    guardianA = await login('guardian-a');
    guardianA2 = await login('guardian-a2');
    guardianB = await login('guardian-b');
  });
  after(closeTestResources);

  test('session identity is server-derived; anonymous and forged actors cannot authorize', async () => {
    const me = await get(teacherA, '/v1/session');
    assert.equal(me.user.id, teacherA.user.id);
    assert.ok(me.memberships.some((membership) => membership.schoolId === ids.schoolA && membership.role === 'teacher'));
    const absentId = key();
    const routes = [
      ['/v1/session', 'GET'],
      [`${schoolPath(ids.schoolA)}/context`, 'GET'],
      [noticePath(ids.schoolA), 'GET'],
      [noticePath(ids.schoolA, absentId), 'GET'],
      [`${noticePath(ids.schoolA, absentId)}/preview`, 'GET'],
      [noticePath(ids.schoolA), 'POST', input(ids.classA)],
      [`${noticePath(ids.schoolA, absentId)}/publish`, 'POST', { expectedVersion: 1 }],
      [`${noticePath(ids.schoolA, absentId)}/responses`, 'POST', { expectedVersion: 1, contentVersion: 1, studentId: ids.studentA, type: 'read', channel: 'online' }],
    ];
    for (const [path, method, body] of routes) {
      expectError(await http(path, { method, body, headers: { 'X-Actor-Id': teacherA.user.id, 'X-Role': 'teacher', 'X-School-Id': ids.schoolA } }), 401);
    }
    for (const body of [
      { actorKey: 'not-a-demo-actor' },
      { userId: teacherA.user.id, role: 'teacher' },
      { actorKey: 'guardian-a', userId: teacherA.user.id, role: 'teacher' },
    ]) {
      expectError(await http('/v1/demo/login', { method: 'POST', body }), [400, 401]);
    }
    expectError(await http(noticePath(ids.schoolA), {
      method: 'POST', session: guardianA, body: input(ids.classA),
      headers: { 'X-Actor-Id': teacherA.user.id, 'X-Role': 'teacher' },
    }), [403, 404]);
  });

  test('Origin, CSRF and mutation idempotency headers fail closed without effects', async () => {
    for (const origin of [null, 'null', 'https://attacker.invalid', `${webOrigin}.attacker.invalid`]) {
      expectError(await http('/v1/demo/login', { method: 'POST', origin, body: { actorKey: 'teacher-a' } }), 403);
    }
    const beforeCount = await count(teacherA, ids.schoolA, 'notifications');
    for (const override of [
      { origin: null }, { origin: 'https://attacker.invalid' },
      { csrf: null }, { csrf: 'forged-csrf-token' }, { csrf: guardianA.csrfToken },
    ]) {
      expectError(await http(noticePath(ids.schoolA), {
        method: 'POST', session: teacherA, body: input(ids.classA), ...override,
      }), 403);
    }
    expectError(await http(noticePath(ids.schoolA), {
      method: 'POST', session: teacherA, body: input(ids.classA), idempotencyKey: null,
    }), 400);
    assert.equal(await count(teacherA, ids.schoolA, 'notifications'), beforeCount);
    const disposable = await login('guardian-b');
    await post(disposable, '/v1/logout', {});
    expectError(await http('/v1/session', { session: disposable }), 401);
    expectError(await http(noticePath(ids.schoolB), { session: disposable }), 401);
  });

  test('AT-01 school, class, object and role boundaries apply before reads or writes', async () => {
    const context = await get(teacherA, `${schoolPath(ids.schoolA)}/context`);
    assert.ok(context.classes.some((item) => item.id === ids.classA));
    assert.ok(context.classes.every((item) => item.id !== ids.classAOther && item.id !== ids.classB));
    assert.ok(context.students.every((item) => item.classId === ids.classA));
    const children = await get(guardianA, `${schoolPath(ids.schoolA)}/context`);
    assert.deepEqual(children.students.map((child) => child.id).sort(), [ids.studentA, ids.studentA2].sort());
    const bNotice = await published(teacherB, ids.schoolB, ids.classB, { body: `B校禁止泄露-${key()}` });
    const aDraft = await draft(teacherA, ids.schoolA, ids.classA);
    const deniedPaths = [
      `${schoolPath(ids.schoolB)}/context`, noticePath(ids.schoolB),
      noticePath(ids.schoolB, bNotice.id), noticePath(ids.schoolA, bNotice.id),
      `${noticePath(ids.schoolB, bNotice.id)}/preview`,
    ];
    for (const path of deniedPaths) expectError(await http(path, { session: teacherA }), 404, [bNotice.title, bNotice.body]);
    for (const [schoolId, classId] of [[ids.schoolB, ids.classB], [ids.schoolA, ids.classB], [ids.schoolA, ids.classAOther]]) {
      expectError(await http(noticePath(schoolId), { method: 'POST', session: teacherA, body: input(classId) }), [403, 404]);
    }
    for (const action of ['publish', 'revise', 'withdraw']) {
      const body = action === 'revise'
        ? { expectedVersion: bNotice.version, title: '越权修订', body: '不应保存', dueAt: null }
        : { expectedVersion: bNotice.version };
      expectError(await http(`${noticePath(ids.schoolB, bNotice.id)}/${action}`, { method: 'POST', session: teacherA, body }), 404, [bNotice.title, bNotice.body]);
      expectError(await http(`${noticePath(ids.schoolA, aDraft.id)}/${action}`, { method: 'POST', session: guardianA, body: { ...body, expectedVersion: aDraft.version } }), [403, 404]);
    }
    expectError(await http(noticePath(ids.schoolA, aDraft.id), { session: guardianA }), 404, [aDraft.title, aDraft.body]);
    expectError(await http(`${noticePath(ids.schoolA, aDraft.id)}/preview`, { session: guardianA }), [403, 404]);
    expectError(await http(noticePath(ids.schoolA, aDraft.id), { session: guardianB }), 404);
    const list = await get(guardianA, noticePath(ids.schoolA));
    assert.ok(list.items.every((item) => item.schoolId === ids.schoolA && item.status === 'published' && item.id !== aDraft.id));
    for (const item of list.items) assert.ok(item.recipients.every((row) => row.guardianId === guardianA.user.id));
  });

  test('AT-01 pagination is tenant-bound and malformed limits/UUIDs return 400', async () => {
    await draft(teacherB, ids.schoolB, ids.classB);
    await draft(teacherB, ids.schoolB, ids.classB);
    const first = await get(teacherB, `${noticePath(ids.schoolB)}?limit=1`);
    assert.equal(first.items.length, 1);
    assert.equal(typeof first.nextCursor, 'string');
    assert.ok(first.nextCursor.length > 0);
    expectError(await http(`${noticePath(ids.schoolA)}?limit=1&cursor=${encodeURIComponent(first.nextCursor)}`, { session: teacherA }), [400, 404]);
    for (const limit of ['0', '-1', '51', '1.5', 'abc', '1e2']) {
      expectError(await http(`${noticePath(ids.schoolA)}?limit=${limit}`, { session: teacherA }), 400);
    }
    for (const path of [
      noticePath('not-a-uuid'), noticePath(ids.schoolA, 'not-a-uuid'),
      `${noticePath(ids.schoolA)}?cursor=not-a-valid-cursor`,
    ]) expectError(await http(path, { session: teacherA }), 400);
    const second = await get(teacherB, `${noticePath(ids.schoolB)}?limit=1&cursor=${encodeURIComponent(first.nextCursor)}`);
    assert.equal(second.items.length, 1);
    assert.notEqual(second.items[0].id, first.items[0].id);
    assert.ok([...first.items, ...second.items].every((item) => item.schoolId === ids.schoolB));
  });

  test('invalid fields cannot create a draft or bypass explicit lifecycle actions', async () => {
    const beforeCount = await count(teacherA, ids.schoolA, 'notifications');
    for (const override of [
      { title: '' }, { title: 'x'.repeat(10_001) }, { body: 'x'.repeat(60_001) },
      { kind: 'uncontracted-kind' }, { classId: 'bad-uuid' }, { dueAt: 'not-a-date' },
      { status: 'published' }, { schoolId: ids.schoolB },
    ]) {
      expectError(await http(noticePath(ids.schoolA), { method: 'POST', session: teacherA, body: input(ids.classA, override) }), 400);
    }
    assert.equal(await count(teacherA, ids.schoolA, 'notifications'), beforeCount);
    const notice = await draft(teacherA, ids.schoolA, ids.classA);
    expectError(await http(`${noticePath(ids.schoolA, notice.id)}/revise`, {
      method: 'POST', session: teacherA,
      body: { expectedVersion: notice.version, title: '草稿不能走已发布修订', body: '明确动作', dueAt: null },
    }), 409);
    for (const expectedVersion of [0, -1, 1.5, '1']) {
      expectError(await http(`${noticePath(ids.schoolA, notice.id)}/publish`, { method: 'POST', session: teacherA, body: { expectedVersion } }), 400);
    }
    assert.equal((await get(teacherA, noticePath(ids.schoolA, notice.id))).status, 'draft');
  });

  test('AT-25 create and publish replay the same ID, reject changed bodies and stale actions', async () => {
    const path = noticePath(ids.schoolA);
    const body = input(ids.classA);
    const createKey = key();
    const beforeCount = await count(teacherA, ids.schoolA, 'notifications');
    const first = await post(teacherA, path, body, createKey);
    const replay = await post(teacherA, path, body, createKey);
    assert.equal(first.status, 'draft');
    assert.equal(replay.id, first.id);
    assert.deepEqual(replay, first);
    assert.equal(await count(teacherA, ids.schoolA, 'notifications'), beforeCount + 1);
    expectError(await http(path, { method: 'POST', session: teacherA, body: { ...body, title: `${body.title}-changed` }, idempotencyKey: createKey }), 409);
    const preview = await get(teacherA, `${noticePath(ids.schoolA, first.id)}/preview`);
    assert.deepEqual(preview, { students: 2, recipients: 3, simulatedMessages: 3 });
    const publishKey = key();
    const actionPath = `${noticePath(ids.schoolA, first.id)}/publish`;
    const actionBody = { expectedVersion: first.version };
    const live = await post(teacherA, actionPath, actionBody, publishKey);
    const publishedReplay = await post(teacherA, actionPath, actionBody, publishKey);
    assert.equal(live.status, 'published');
    assert.deepEqual(publishedReplay, live);
    assert.equal(live.recipients.length, 3);
    assert.deepEqual(live.recipients.map((row) => `${row.guardianId}:${row.studentId}`).sort(), [
      `${guardianA.user.id}:${ids.studentA}`, `${guardianA.user.id}:${ids.studentA2}`, `${guardianA2.user.id}:${ids.studentA}`,
    ].sort());
    for (const row of live.recipients) untouched(row);
    expectError(await http(actionPath, { method: 'POST', session: teacherA, body: { expectedVersion: live.version }, idempotencyKey: publishKey }), 409);
    expectError(await http(actionPath, { method: 'POST', session: teacherA, body: { expectedVersion: live.version } }), 409);
    for (const action of ['revise', 'withdraw']) {
      const staleBody = action === 'revise'
        ? { expectedVersion: first.version, title: '过期修订', body: '不应保存', dueAt: null }
        : { expectedVersion: first.version };
      expectError(await http(`${noticePath(ids.schoolA, first.id)}/${action}`, { method: 'POST', session: teacherA, body: staleBody }), 409);
    }
    assert.equal((await get(teacherA, noticePath(ids.schoolA, first.id))).version, live.version);
  });

  test('AT-05 GET, read, received and participation are four distinct operations', async () => {
    const notice = await published(teacherA, ids.schoolA, ids.classA);
    const path = noticePath(ids.schoolA, notice.id);
    const beforeResponses = await count(teacherA, ids.schoolA, 'responses');
    for (let iteration = 0; iteration < 3; iteration += 1) {
      const view = await get(guardianA, path);
      assert.equal(view.recipients.length, 2);
      assert.ok(view.recipients.every((row) => row.guardianId === guardianA.user.id));
      for (const row of view.recipients) untouched(row);
      await get(guardianA, noticePath(ids.schoolA));
    }
    assert.equal(await count(teacherA, ids.schoolA, 'responses'), beforeResponses, 'GET must not write read receipts');
    const received = await post(guardianA, `${path}/responses`, responseBody(notice, ids.studentA));
    const receivedRow = recipient(received, guardianA.user.id, ids.studentA);
    assert.ok(receivedRow.receivedAt);
    assert.equal(receivedRow.readAt, null, 'receipt does not fabricate a read fact');
    assert.equal(receivedRow.participation, null, 'receipt does not authorize participation');
    untouched(recipient(received, guardianA.user.id, ids.studentA2));
    const read = await post(guardianA, `${path}/responses`, responseBody(notice, ids.studentA2, { type: 'read' }));
    const readRow = recipient(read, guardianA.user.id, ids.studentA2);
    assert.ok(readRow.readAt);
    assert.equal(readRow.receivedAt, null);
    assert.equal(readRow.participation, null);
    const participation = await post(guardianA, `${path}/responses`, responseBody(notice, ids.studentA2, { type: 'participation', value: 'yes' }));
    const participationRow = recipient(participation, guardianA.user.id, ids.studentA2);
    assert.equal(participationRow.participation, 'yes');
    assert.equal(participationRow.receivedAt, null);
    assert.equal(participationRow.readAt, readRow.readAt);
    const both = await post(guardianA, `${path}/responses`, responseBody(notice, ids.studentA2));
    assert.ok(recipient(both, guardianA.user.id, ids.studentA2).receivedAt);
    assert.equal(recipient(both, guardianA.user.id, ids.studentA).receivedAt, receivedRow.receivedAt);
    const teacherView = await get(teacherA, path);
    assert.equal(teacherView.version, notice.version, 'responses do not increment notification version');
    untouched(recipient(teacherView, guardianA2.user.id, ids.studentA));
  });

  test('AT-06/25 concurrent retries and same-value business retries have exactly one effect', async () => {
    const notice = await published(teacherA, ids.schoolA, ids.classA);
    const path = `${noticePath(ids.schoolA, notice.id)}/responses`;
    const body = responseBody(notice, ids.studentA, { type: 'participation', value: 'yes' });
    const idempotencyKey = key();
    const beforeCount = await count(teacherA, ids.schoolA, 'responses');
    const results = await Promise.all(Array.from({ length: 8 }, () => http(path, { method: 'POST', session: guardianA, body, idempotencyKey })));
    for (const result of results) {
      const view = expectStatus(result, [200, 201]);
      assert.equal(view.id, notice.id);
      assert.equal(view.version, notice.version);
      assert.equal(recipient(view, guardianA.user.id, ids.studentA).participation, 'yes');
    }
    assert.equal(await count(teacherA, ids.schoolA, 'responses'), beforeCount + 1);
    const businessRetries = await Promise.all(Array.from({ length: 6 }, () => http(path, { method: 'POST', session: guardianA, body })));
    for (const result of businessRetries) expectStatus(result, [200, 201]);
    assert.equal(await count(teacherA, ids.schoolA, 'responses'), beforeCount + 1);
    for (const conflictKey of [idempotencyKey, key()]) {
      expectError(await http(path, { method: 'POST', session: guardianA, body: { ...body, value: 'no' }, idempotencyKey: conflictKey }), 409);
    }
    // AT-05/06: a second guardian's conflicting authorization is not silently
    // accepted as a last-write-wins resolution of the child's activity consent.
    expectError(await http(path, { method: 'POST', session: guardianA2, body: { ...body, value: 'no' } }), 409);
    const after = await get(teacherA, noticePath(ids.schoolA, notice.id));
    assert.equal(recipient(after, guardianA.user.id, ids.studentA).participation, 'yes');
    assert.equal(recipient(after, guardianA2.user.id, ids.studentA).participation, null);
    assert.equal(await count(teacherA, ids.schoolA, 'responses'), beforeCount + 1);
  });

  test('AT-06 concurrent received confirmations preserve one timestamp and one stored fact', async () => {
    const notice = await published(teacherA, ids.schoolA, ids.classA, { kind: 'receipt' });
    const path = `${noticePath(ids.schoolA, notice.id)}/responses`;
    const body = responseBody(notice, ids.studentA);
    const beforeCount = await count(teacherA, ids.schoolA, 'responses');
    const sharedKey = key();
    const timestamps = new Set();
    for (const idempotencyKeys of [Array(8).fill(sharedKey), Array.from({ length: 8 }, key)]) {
      const results = await Promise.all(idempotencyKeys.map((idempotencyKey) => http(path, {
        method: 'POST', session: guardianA, body, idempotencyKey,
      })));
      for (const result of results) {
        const view = expectStatus(result, [200, 201]);
        const row = recipient(view, guardianA.user.id, ids.studentA);
        assert.ok(row.receivedAt);
        assert.equal(row.readAt, null);
        assert.equal(row.participation, null);
        assert.equal(view.version, notice.version);
        timestamps.add(row.receivedAt);
        untouched(recipient(view, guardianA.user.id, ids.studentA2));
      }
      assert.equal(await count(teacherA, ids.schoolA, 'responses'), beforeCount + 1);
    }
    assert.equal(timestamps.size, 1, 'business retry must not rewrite the original receipt timestamp');
  });

  test('response validation rejects unsupported types, stale versions and guardian impersonation', async () => {
    const notice = await published(teacherA, ids.schoolA, ids.classA);
    const path = `${noticePath(ids.schoolA, notice.id)}/responses`;
    const beforeCount = await count(teacherA, ids.schoolA, 'responses');
    for (const override of [
      { studentId: 'bad-uuid' }, { guardianId: 'bad-uuid' }, { type: 'sent' },
      { channel: 'sms' }, { type: 'participation' }, { type: 'participation', value: 'maybe' },
      { expectedVersion: -1 }, { contentVersion: 1.5 },
    ]) expectError(await http(path, { method: 'POST', session: guardianA, body: responseBody(notice, ids.studentA, override) }), 400);
    for (const override of [{ expectedVersion: notice.version + 1 }, { contentVersion: notice.contentVersion + 1 }]) {
      expectError(await http(path, { method: 'POST', session: guardianA, body: responseBody(notice, ids.studentA, override) }), 409);
    }
    for (const studentId of [ids.studentAOther, ids.studentB]) {
      expectError(await http(path, { method: 'POST', session: guardianA, body: responseBody(notice, studentId) }), [403, 404]);
    }
    expectError(await http(path, { method: 'POST', session: guardianA2, body: responseBody(notice, ids.studentA2) }), [403, 404]);
    expectError(await http(path, { method: 'POST', session: guardianA, body: responseBody(notice, ids.studentA, { guardianId: guardianA2.user.id }) }), [403, 404]);
    for (const channel of ['phone', 'paper']) {
      expectError(await http(path, { method: 'POST', session: guardianA, body: responseBody(notice, ids.studentA, { channel }) }), [400, 403]);
    }
    assert.equal(await count(teacherA, ids.schoolA, 'responses'), beforeCount);
    for (const kind of ['information', 'receipt']) {
      const restricted = await published(teacherA, ids.schoolA, ids.classA, { kind });
      const restrictedPath = `${noticePath(ids.schoolA, restricted.id)}/responses`;
      for (const type of kind === 'information' ? ['received', 'participation'] : ['participation']) {
        expectError(await http(restrictedPath, { method: 'POST', session: guardianA, body: responseBody(restricted, ids.studentA, { type, ...(type === 'participation' ? { value: 'yes' } : {}) }) }), 400);
      }
      const read = await post(guardianA, restrictedPath, responseBody(restricted, ids.studentA, { type: 'read' }));
      assert.ok(recipient(read, guardianA.user.id, ids.studentA).readAt);
    }
  });

  test('teachers can record phone/paper evidence, never impersonate online confirmation', async () => {
    const notice = await published(teacherA, ids.schoolA, ids.classA);
    const path = `${noticePath(ids.schoolA, notice.id)}/responses`;
    expectError(await http(path, { method: 'POST', session: teacherA, body: responseBody(notice, ids.studentA, { guardianId: guardianA.user.id }) }), [400, 403]);
    expectError(await http(path, { method: 'POST', session: teacherA, body: responseBody(notice, ids.studentA, { channel: 'phone' }) }), 400);
    expectError(await http(path, { method: 'POST', session: teacherA, body: responseBody(notice, ids.studentA, { guardianId: guardianB.user.id, channel: 'paper' }) }), [403, 404]);
    for (const [studentId, channel] of [[ids.studentA, 'phone'], [ids.studentA2, 'paper']]) {
      const view = await post(teacherA, path, responseBody(notice, studentId, { guardianId: guardianA.user.id, channel }));
      const row = recipient(view, guardianA.user.id, studentId);
      assert.ok(row.receivedAt);
      assert.equal(row.channel, channel);
      assert.equal(row.readAt, null);
      assert.equal(row.participation, null);
    }
  });

  test('AT-05 revision preserves history but requires fresh per-child confirmation; withdrawal hides it', async () => {
    const v1 = await published(teacherA, ids.schoolA, ids.classA);
    const path = noticePath(ids.schoolA, v1.id);
    for (const studentId of [ids.studentA, ids.studentA2]) await post(guardianA, `${path}/responses`, responseBody(v1, studentId));
    const oldResponses = await count(teacherA, ids.schoolA, 'responses');
    const oldVersions = await count(teacherA, ids.schoolA, 'notification_versions');
    const revisionBody = { expectedVersion: v1.version, title: `${v1.title}-新版`, body: '活动安排已更正，请重新确认。', dueAt: null };
    const reviseKey = key();
    const v2 = await post(teacherA, `${path}/revise`, revisionBody, reviseKey);
    assert.equal(v2.id, v1.id);
    assert.equal(v2.status, 'published');
    assert.equal(v2.contentVersion, v1.contentVersion + 1);
    assert.ok(v2.version > v1.version);
    assert.equal(v2.classId, v1.classId);
    assert.equal(v2.kind, v1.kind);
    assert.equal(v2.title, revisionBody.title);
    assert.equal(v2.body, revisionBody.body);
    assert.equal(v2.recipients.length, 3);
    for (const row of v2.recipients) untouched(row);
    assert.equal(await count(teacherA, ids.schoolA, 'responses'), oldResponses, 'old facts must remain stored');
    assert.equal(await count(teacherA, ids.schoolA, 'notification_versions'), oldVersions + 1);
    assert.deepEqual(await post(teacherA, `${path}/revise`, revisionBody, reviseKey), v2);
    expectError(await http(`${path}/revise`, { method: 'POST', session: teacherA, body: { ...revisionBody, body: 'same key, another body' }, idempotencyKey: reviseKey }), 409);
    for (const override of [
      { contentVersion: v1.contentVersion }, { expectedVersion: v1.version },
    ]) expectError(await http(`${path}/responses`, { method: 'POST', session: guardianA, body: responseBody(v2, ids.studentA, override) }), 409);
    const fresh = await post(guardianA, `${path}/responses`, responseBody(v2, ids.studentA));
    assert.ok(recipient(fresh, guardianA.user.id, ids.studentA).receivedAt);
    untouched(recipient(fresh, guardianA.user.id, ids.studentA2));
    assert.equal(await count(teacherA, ids.schoolA, 'responses'), oldResponses + 1);
    const withdrawKey = key();
    const withdrawalBody = { expectedVersion: v2.version };
    const withdrawn = await post(teacherA, `${path}/withdraw`, withdrawalBody, withdrawKey);
    assert.equal(withdrawn.status, 'withdrawn');
    assert.ok(withdrawn.version > v2.version);
    assert.deepEqual(await post(teacherA, `${path}/withdraw`, withdrawalBody, withdrawKey), withdrawn);
    assert.equal(await count(teacherA, ids.schoolA, 'responses'), oldResponses + 1);
    expectError(await http(path, { session: guardianA }), 404);
    expectError(await http(`${path}/responses`, { method: 'POST', session: guardianA, body: responseBody(v2, ids.studentA2) }), [404, 409]);
    assert.ok((await get(guardianA, noticePath(ids.schoolA))).items.every((item) => item.id !== v1.id));
    assert.equal((await get(teacherA, path)).status, 'withdrawn');
  });

  test('AT-01 real PostgreSQL runtime roles and every core business table enforce RLS', async () => {
    const pool = database();
    const roleResult = await pool.query(`
      SELECT rolname, rolsuper, rolbypassrls, rolcreatedb, rolcreaterole
      FROM pg_catalog.pg_roles WHERE rolname IN (current_user, 'stsf_app', 'stsf_worker')
    `);
    assert.ok(roleResult.rows.some((row) => row.rolname === 'stsf_app'));
    assert.ok(roleResult.rows.some((row) => row.rolname === 'stsf_worker'));
    assert.equal((await pool.query('SELECT current_user AS name')).rows[0].name, 'stsf_app', 'SQL tests must not use the admin connection');
    for (const role of roleResult.rows) {
      assert.equal(role.rolsuper, false, role.rolname);
      assert.equal(role.rolbypassrls, false, role.rolname);
      assert.equal(role.rolcreatedb, false, role.rolname);
      assert.equal(role.rolcreaterole, false, role.rolname);
    }
    const tables = (await pool.query(`
      SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity, owner.rolname AS owner
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_catalog.pg_roles owner ON owner.oid = c.relowner
      WHERE n.nspname = 'core' AND c.relkind IN ('r', 'p')
    `)).rows;
    const contractTables = ['notifications', 'notification_versions', 'recipients', 'responses', 'guardian_links', 'memberships', 'outbox', 'inbox', 'audit_events', 'privacy_requests'];
    for (const name of contractTables) assert.ok(tables.some((table) => table.relname === name), `${name} exists`);
    for (const table of tables) {
      assert.equal(table.relrowsecurity, true, `${table.relname} enables RLS`);
      assert.equal(table.relforcerowsecurity, true, `${table.relname} forces RLS`);
      assert.ok(!['stsf_app', 'stsf_worker'].includes(table.owner), `${table.relname} is not owned by a runtime role`);
    }
    assert.deepEqual((await pool.query('SELECT school_id, id FROM core.notifications')).rows, [], 'absent context exposes no notifications');
    await scoped(teacherB, ids.schoolB, async (client) => {
      assert.ok((await client.query('SELECT id FROM core.notifications WHERE school_id = $1', [ids.schoolB])).rows.length > 0, 'B fixtures really exist');
    });
    await scoped(teacherA, ids.schoolA, async (client) => {
      const all = (await client.query('SELECT school_id, id FROM core.notifications')).rows;
      assert.ok(all.length > 0, 'A fixtures really exist');
      assert.ok(all.every((row) => row.school_id === ids.schoolA));
      assert.deepEqual((await client.query('SELECT school_id, id FROM core.notifications WHERE school_id = $1', [ids.schoolB])).rows, []);
    });
  });

  test('transaction-local context disappears on pool reuse after both commit and rollback', async () => {
    for (const ending of ['COMMIT', 'ROLLBACK']) {
      const client = await database().connect();
      let pid;
      try {
        pid = (await client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
        await client.query('BEGIN');
        await client.query("SELECT set_config('app.school_id', $1, true), set_config('app.actor_id', $2, true)", [ids.schoolA, teacherA.user.id]);
        assert.ok((await client.query('SELECT id FROM core.notifications')).rows.length > 0);
        await client.query(ending);
      } finally {
        try { await client.query('ROLLBACK'); } finally { client.release(); }
      }
      const reused = await database().connect();
      try {
        assert.equal((await reused.query('SELECT pg_backend_pid() AS pid')).rows[0].pid, pid, 'max=1 must actually reuse the same connection');
        const context = (await reused.query("SELECT current_setting('app.school_id', true) AS school, current_setting('app.actor_id', true) AS actor")).rows[0];
        assert.ok(context.school == null || context.school === '');
        assert.ok(context.actor == null || context.actor === '');
        assert.deepEqual((await reused.query('SELECT school_id, id FROM core.notifications')).rows, []);
      } finally { reused.release(); }
    }
  });

  test('runtime app cannot rewrite historical audit or read any existing private-domain table', async (t) => {
    const pool = database();
    const privileges = (await pool.query(`
      SELECT has_table_privilege(current_user, 'core.audit_events', 'UPDATE') AS can_update,
             has_table_privilege(current_user, 'core.audit_events', 'DELETE') AS can_delete,
             has_table_privilege(current_user, 'core.audit_events', 'TRUNCATE') AS can_truncate
    `)).rows[0];
    assert.deepEqual(privileges, { can_update: false, can_delete: false, can_truncate: false });
    await assert.rejects(pool.query('SELECT * FROM core.inbox LIMIT 0'), error => error.code === '42501', 'Core must not gain access to Worker deduplication data');
    // WHERE false checks privileges without modifying any audit fact, even if broken.
    for (const sql of ['UPDATE core.audit_events SET school_id = school_id WHERE false', 'DELETE FROM core.audit_events WHERE false']) {
      await assert.rejects(pool.query(sql), (error) => error.code === '42501', 'must be PostgreSQL permission_denied');
    }
    const privateTables = (await pool.query(`
      SELECT n.nspname, c.relname
      FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname ~ '^(private|protected)($|_)' AND c.relkind IN ('r', 'p', 'v', 'm')
    `)).rows;
    t.diagnostic(`Private-domain catalog coverage: ${privateTables.length} existing tables/views; protected cases are a D1/D2 non-goal.`);
    const quote = (name) => `"${name.replaceAll('"', '""')}"`;
    for (const table of privateTables) {
      await assert.rejects(pool.query(`SELECT * FROM ${quote(table.nspname)}.${quote(table.relname)} LIMIT 0`), (error) => error.code === '42501', 'runtime app has no private-domain read privilege');
    }
  });

  test('AT-24 synthetic worker acceptance is not read; repeat execution has no duplicate Inbox effect', async () => {
    await drainWorker();
    const notice = await published(teacherA, ids.schoolA, ids.classA);
    const path = noticePath(ids.schoolA, notice.id);
    assert.ok(notice.recipients.every((row) => row.delivery === 'queued'));
    const beforeInbox = await count(teacherA, ids.schoolA, 'inbox');
    await drainWorker();
    const afterInbox = await count(teacherA, ids.schoolA, 'inbox');
    assert.ok(afterInbox > beforeInbox, 'accepted synthetic deliveries have a persisted Inbox effect');
    const delivered = await get(teacherA, path);
    assert.equal(delivered.recipients.length, 3);
    for (const row of delivered.recipients) {
      assert.equal(row.delivery, 'accepted');
      untouched(row);
    }
    await workerOnce();
    await workerOnce();
    assert.equal(await count(teacherA, ids.schoolA, 'inbox'), afterInbox);
    assert.deepEqual((await get(teacherA, path)).recipients, delivered.recipients);
  });

  test('AT-24 withdrawn and superseded queued versions produce no delivery effect', async () => {
    await drainWorker();
    const controlStart = await count(teacherA, ids.schoolA, 'inbox');
    await published(teacherA, ids.schoolA, ids.classA);
    await drainWorker();
    const afterControl = await count(teacherA, ids.schoolA, 'inbox');
    const oneCurrentVersionEffect = afterControl - controlStart;
    assert.ok(oneCurrentVersionEffect > 0);
    const old = await published(teacherA, ids.schoolA, ids.classA);
    const current = await post(teacherA, `${noticePath(ids.schoolA, old.id)}/revise`, {
      expectedVersion: old.version, title: `${old.title}-v2`, body: '只允许投递此当前版本', dueAt: null,
    });
    const canceled = await published(teacherA, ids.schoolA, ids.classA);
    await post(teacherA, `${noticePath(ids.schoolA, canceled.id)}/withdraw`, { expectedVersion: canceled.version });
    await drainWorker();
    const consumed = await count(teacherA, ids.schoolA, 'inbox');
    assert.ok(consumed > afterControl, 'Inbox records consumed events, including events with suppressed delivery');
    await scoped(teacherA, ids.schoolA, async client => {
      const previous = await client.query('SELECT delivery FROM core.recipients WHERE school_id=$1 AND notification_id=$2 AND content_version=$3', [ids.schoolA, old.id, old.contentVersion]);
      assert.equal(previous.rows.length, 3);
      assert.ok(previous.rows.every(row => row.delivery === 'suppressed'), 'superseded queued recipients must never be accepted');
    });
    const live = await get(teacherA, noticePath(ids.schoolA, current.id));
    assert.equal(live.contentVersion, current.contentVersion);
    for (const row of live.recipients) { assert.equal(row.delivery, 'accepted'); untouched(row); }
    const withdrawn = await get(teacherA, noticePath(ids.schoolA, canceled.id));
    assert.ok(withdrawn.recipients.every((row) => row.delivery !== 'accepted'));
    await drainWorker();
    assert.equal(await count(teacherA, ids.schoolA, 'inbox'), consumed);
  });

  test('AT-02 LAST: revoke guardian-a2; cached replay, fresh login and queued delivery all reauthorize', async () => {
    await drainWorker();
    const notice = await published(teacherA, ids.schoolA, ids.classA);
    const path = noticePath(ids.schoolA, notice.id);
    const receiptBody = responseBody(notice, ids.studentA);
    const receiptKey = key();
    await post(guardianA2, `${path}/responses`, receiptBody, receiptKey);
    assert.equal((await get(guardianA2, path)).recipients.length, 1);
    assert.equal(recipient(await get(teacherA, path), guardianA2.user.id, ids.studentA).delivery, 'queued');
    const context = await get(teacherA, `${schoolPath(ids.schoolA)}/context`);
    const a2Context = await get(guardianA2, `${schoolPath(ids.schoolA)}/context`);
    const ownLinks = new Set(a2Context.relationships.filter((link) => link.active && link.studentId === ids.studentA).map((link) => link.id));
    const candidates = context.relationships.filter((link) => ownLinks.has(link.id) && link.guardianName === guardianA2.user.displayName);
    assert.equal(candidates.length, 1, 'select only guardian-a2 verified link; never revoke guardian-a');
    const link = candidates[0];
    const revokePath = `${schoolPath(ids.schoolA)}/relationships/${link.id}/revoke`;
    const revokeBody = { expectedVersion: link.version, reason: '独立验收：仅撤销合成 guardian-a2 关系' };
    expectError(await http(revokePath, { method: 'POST', session: guardianA2, body: revokeBody }), [403, 404]);
    expectError(await http(`${schoolPath(ids.schoolB)}/relationships/${link.id}/revoke`, { method: 'POST', session: teacherA, body: revokeBody }), 404);
    expectError(await http(revokePath, { method: 'POST', session: teacherA, body: { ...revokeBody, expectedVersion: link.version + 1 } }), 409);
    const beforeResponses = await count(teacherA, ids.schoolA, 'responses');
    assert.equal((await post(teacherA, revokePath, revokeBody)).ok, true);
    for (const session of [guardianA2, await login('guardian-a2')]) {
      expectError(await http(path, { session }), [403, 404]);
      expectError(await http(`${path}/responses`, { method: 'POST', session, body: receiptBody, idempotencyKey: receiptKey }), [403, 404]);
      expectError(await http(`${path}/responses`, { method: 'POST', session, body: receiptBody }), [403, 404]);
      const list = await http(noticePath(ids.schoolA), { session });
      if (list.status === 200) {
        assert.deepEqual(list.data.items, [], 'no current links means no visible notifications');
      } else expectError(list, [403, 404]);
      expectError(await http(`${schoolPath(ids.schoolA)}/privacy-requests`, {
        method: 'POST', session, body: { type: 'access', studentId: ids.studentA, details: '撤权后不应建立新请求' },
      }), [403, 404]);
    }
    assert.equal(await count(teacherA, ids.schoolA, 'responses'), beforeResponses);
    await drainWorker();
    const after = await get(teacherA, path);
    assert.equal(recipient(after, guardianA2.user.id, ids.studentA).delivery, 'suppressed', 'queued authorization must be checked again by the worker');
    for (const studentId of [ids.studentA, ids.studentA2]) {
      assert.equal(recipient(after, guardianA.user.id, studentId).delivery, 'accepted');
    }
    assert.equal((await get(guardianA, path)).recipients.length, 2, 'main guardian still has both child links');
    const inboxCount = await count(teacherA, ids.schoolA, 'inbox');
    await workerOnce();
    assert.equal(await count(teacherA, ids.schoolA, 'inbox'), inboxCount);
  });
});
