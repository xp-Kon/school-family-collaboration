import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { readFile } from 'node:fs/promises';
import { basename, dirname } from 'node:path';
import {
  contract, ids, protectedActorKeys, key, secret, school, cases, requiredTables, quote,
  isolatedEnvironment, database, http, success, absent, denied, login, get, post, read,
  input, submit, claim, entry, transition, grant, tables, columns, foreignKeys, settings,
  scoped, sessionToken, sessionHash, rawRows, visibleRows, snapshot, auditFailure,
  crossConnectDenied, closeResources,
} from './protected-helpers.mjs';

// Sorted after d3.test.mjs. Protected seeds are independent; never restore any
// Core guardian relationship or import a business service to simulate acceptance.
// This is the first synthetic D4 protection slice, not full D4/P0 certification.
describe('independent synthetic Protected D4 security and workflow acceptance', { concurrency: false }, () => {
  let student, otherStudent, manager, second, reader, otherStaff;
  before(async () => {
    isolatedEnvironment();
    [student, otherStudent, manager, second, reader, otherStaff] = await Promise.all(
      ['student-a', 'student-b', 'protector-a', 'protector-a2', 'protector-reader-a', 'protector-b'].map(actor => login(actor)));
    assert.equal(student.actor.id, ids.studentActorA);
    assert.equal(otherStudent.actor.id, ids.studentActorB);
    assert.equal(manager.actor.id, ids.protectorA);
    assert.equal(second.actor.id, ids.protectorA2);
    assert.equal(reader.actor.id, ids.readerA);
    assert.equal(otherStaff.actor.id, ids.protectorB);
    assert.equal(manager.canManageAccess, true);
    assert.equal(second.canReceive, true);
    assert.equal(reader.canManageAccess, false);
    assert.notEqual(student.schoolId, otherStudent.schoolId);
  });
  after(closeResources);

  test('separate policy, roles, hashed HttpOnly session, strict login and cross-cookie rejection', async () => {
    const actors = success(await http(`${contract.prefix}/demo/actors`), 200);
    assert.deepEqual(actors.actors.map(actor => actor.key).sort(), [...protectedActorKeys].sort());
    assert.ok(actors.actors.every(actor => ['student', 'protector'].includes(actor.role)));
    const policy = await get(student, `${school(student.schoolId)}/policy`);
    assert.equal(policy.version, contract.policyVersion);
    assert.equal(policy.synthetic, true);
    for (const field of ['confidentialityNotice', 'availabilityNotice', 'emergencyGuidance']) assert.ok(policy[field].length > 0);
    assert.ok(policy.involvedPeople.some(person => person.id === ids.teacherA));
    assert.ok(policy.involvedPeople.some(person => person.id === ids.guardianA));
    for (const staff of [manager, second]) assert.equal(policy.staff.find(person => person.id === staff.actor.id)?.canReceive, true);
    denied(await http(`${school(otherStudent.schoolId)}/policy`, { session: student }), 404);
    denied(await http(`${school(student.schoolId)}/policy`), 401);
    for (const origin of [null, 'null', 'https://attacker.invalid', `${process.env.WEB_ORIGIN}/`]) {
      denied(await http(`${contract.prefix}/demo/login`, { method: 'POST', body: { actorKey: 'student-a' }, origin }), 403);
    }
    for (const body of [{ actorKey: 'teacher-a' }, { actorKey: 'guardian-a' }, { actorKey: 'student-a', role: 'protector' }, { actorKey: 'student-a', schoolId: otherStudent.schoolId }]) {
      denied(await http(`${contract.prefix}/demo/login`, { method: 'POST', body }), 400);
    }
    for (const actor of [student, manager]) {
      const stored = await rawRows('sessions');
      assert.ok(stored.length > 0);
      absent(stored, [sessionToken(actor)]);
      assert.ok(JSON.stringify(stored).includes(sessionHash(actor)), 'persist SHA-256 session reference, not bearer plaintext');
      const response = await get(actor, `${contract.prefix}/session`);
      assert.equal(response.actor.id, actor.actor.id);
      assert.equal(response.csrfToken, actor.csrfToken);
      denied(await http('/v1/session', { session: actor, core: true }), 401);
    }
    for (const actorKey of ['teacher-a', 'guardian-a']) {
      const core = await login(actorKey, true);
      denied(await http(`${contract.prefix}/session`, { session: core }), 401);
      denied(await http(cases(student.schoolId), { session: core }), 401);
      assert.equal(success(await http('/v1/session', { session: core, core: true }), 200).user.id, core.user.id);
      assert.ok(core.memberships.every(item => ['teacher', 'guardian'].includes(item.role)), 'Protected roles never become CoreRole memberships');
    }
    const temporary = await login('student-a');
    success(await http(`${contract.prefix}/logout`, { session: temporary, method: 'POST', body: {} }));
    denied(await http(`${contract.prefix}/session`, { session: temporary }), 401);
    denied(await http(cases(student.schoolId), { session: temporary, method: 'POST', body: input() }), 401);
  });

  test('identity switch terminates the session behind the cookie that was actually presented', async () => {
    // A fresh pair of identities, never the shared sessions of this suite: A is a
    // school-A student, B a school-B protector, so the switch is also cross-school.
    const first = await login('student-a');
    assert.equal(first.actor.id, ids.studentActorA);
    assert.equal((await get(first, `${contract.prefix}/session`)).actor.id, ids.studentActorA);
    const switched = await http(`${contract.prefix}/demo/login`, { method: 'POST', body: { actorKey: 'protector-b' }, session: first });
    const data = success(switched);
    const cookieHeader = switched.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
    assert.ok(cookieHeader.startsWith(`${contract.cookie.name}=`), 'switching identity sets the new Protected cookie');
    const second = { ...first, ...data, cookie: cookieHeader };
    assert.equal(second.actor.id, ids.protectorB);
    assert.notEqual(second.schoolId, first.schoolId);
    assert.equal((await get(second, `${contract.prefix}/session`)).actor.id, ids.protectorB);
    // The previous identity cookie is dead immediately, not at its 8-hour expiry.
    denied(await http(`${contract.prefix}/session`, { session: first }), 401);
    denied(await http(`${school(first.schoolId)}/policy`, { session: first }), 401);
    denied(await http(cases(first.schoolId), { session: first, method: 'POST', body: input() }), 401);
    const stored = await rawRows('sessions', sessionHash(first));
    assert.equal(stored.length, 1, 'the presented token still has its single persisted session row');
    assert.ok(stored[0].revoked_at, 'the previous identity session is revoked, not merely unreachable');
  });

  test('ALL protected writes enforce Origin, session, CSRF, idempotency and strict input without business effects', async () => {
    const waiting = await submit(student);
    let record = await claim(manager, await submit(student));
    const granted = await grant(manager, record, reader);
    record = granted.record;
    const ephemeral = await login('student-a');
    const path = cases(record.schoolId, record.id);
    const operations = [
      [student, cases(student.schoolId), input()],
      [manager, `${cases(waiting.schoolId, waiting.id)}/claim`, { expectedVersion: waiting.version }],
      [student, `${path}/statements`, { expectedVersion: record.version, text: secret('补充') }],
      [manager, `${path}/entries`, { expectedVersion: record.version, kind: 'observation', text: secret('观察') }],
      [manager, `${path}/transitions`, { expectedVersion: record.version, status: 'in_progress' }],
      [student, `${path}/appeals`, { expectedVersion: record.version, text: secret('申诉') }],
      [manager, `${path}/access-grants`, { expectedVersion: record.version, granteeId: second.actor.id, permission: 'read', expiresAt: new Date(Date.now() + 60_000).toISOString() }],
      [manager, `${path}/access-grants/${granted.access.id}/revoke`, { expectedVersion: record.version }],
      [manager, `${path}/identity-access`, { expectedVersion: record.version, purpose: 'safeguarding_response', reason: secret('理由') }],
      [manager, `${path}/handover`, { expectedVersion: record.version, staffId: second.actor.id }],
      [ephemeral, `${contract.prefix}/logout`, {}],
    ];
    const before = await snapshot(record);
    for (const [session, endpoint, body] of operations) {
      denied(await http(endpoint, { method: 'POST', body, csrf: session.csrfToken }), 401);
      for (const override of [{ origin: null }, { origin: 'null' }, { origin: 'https://attacker.invalid' },
        { csrf: null }, { csrf: 'invalid' }, { csrf: otherStudent.csrfToken }]) {
        denied(await http(endpoint, { session, method: 'POST', body, ...override }), 403, [record.statement]);
      }
      denied(await http(endpoint, { session, method: 'POST', body, idempotencyKey: null }), 400);
      denied(await http(endpoint, { session, method: 'POST', body: { ...body, arbitraryField: secret('不允许字段') } }), 400);
      if ('expectedVersion' in body) {
        for (const expectedVersion of [0, -1, 1.5, '1', null, Number.MAX_SAFE_INTEGER + 1]) {
          denied(await http(endpoint, { session, method: 'POST', body: { ...body, expectedVersion } }), 400);
        }
      }
    }
    const after = await snapshot(record);
    for (const table of ['cases', 'entries', 'case_access', 'case_conflicts', 'outbox', 'idempotency_keys', 'identity_reads']) assert.deepEqual(after[table], before[table], table);
    assert.equal((await read(student, waiting)).status, 'waiting');
    assert.equal((await get(ephemeral, `${contract.prefix}/session`)).actor.id, student.actor.id);
  });

  test('create is student-own, idempotent, bounded and strict; invisible school/case errors do not expose text', async () => {
    const body = input({ involvedActorIds: [ids.teacherA, ids.guardianA] });
    const createKey = key();
    const record = await submit(student, body, createKey);
    const before = await rawRows('cases');
    assert.equal((await post(student, cases(student.schoolId), body, createKey)).id, record.id);
    assert.equal((await rawRows('cases')).length, before.length);
    denied(await http(cases(student.schoolId), { session: student, method: 'POST', body: { ...body, statement: secret('变化') }, idempotencyKey: createKey }), 409);
    const own = await read(student, record);
    assert.equal(own.canManageAccess, false);
    assert.equal(own.canReadIdentity, false);
    assert.deepEqual(own.accessGrants, []);
    assert.ok(own.entries.every(item => ['statement', 'response', 'appeal'].includes(item.kind)));
    for (const override of [{ statement: '' }, { statement: ' '.repeat(4) }, { statement: 'x'.repeat(contract.maxStatementLength + 1) },
      { involvedActorIds: ['not-a-uuid'] }, { noticeVersion: 'old' }, { acknowledged: false }, { acknowledged: 'true' },
      { studentId: otherStudent.studentId }, { schoolId: otherStudent.schoolId }, { ownerId: manager.actor.id }, { status: 'closed' }, { purpose: 'anything' }]) {
      denied(await http(cases(student.schoolId), { session: student, method: 'POST', body: { ...body, ...override } }), 400);
    }
    for (const session of [manager, second, reader]) denied(await http(cases(student.schoolId), { session, method: 'POST', body }), [403, 404]);
    const other = await submit(otherStudent);
    for (const session of [student, manager, reader]) {
      for (const endpoint of [cases(other.schoolId), cases(other.schoolId, other.id), cases(student.schoolId, other.id), `${school(other.schoolId)}/intake-queue`]) {
        denied(await http(endpoint, { session }), 404, [other.statement, otherStudent.actor.displayName]);
      }
    }
    for (const session of [otherStudent, otherStaff]) denied(await http(cases(student.schoolId, record.id), { session }), 404, [record.statement]);
    const maximum = await submit(student, { statement: '合'.repeat(contract.maxStatementLength) });
    assert.equal(maximum.statement.length, contract.maxStatementLength);
    denied(await http(`${cases(student.schoolId)}/not-a-uuid`, { session: student }), 400);
  });

  test('queue is metadata-only and filtered before pagination; no receiver has body access until explicit claim', async () => {
    const records = [await submit(student), await submit(student), await submit(student)];
    for (const actor of [manager, second]) {
      const first = await get(actor, `${school(student.schoolId)}/intake-queue?limit=1`);
      assert.equal(first.items.length, 1);
      assert.ok(first.nextCursor);
      const next = await get(actor, `${school(student.schoolId)}/intake-queue?limit=1&cursor=${encodeURIComponent(first.nextCursor)}`);
      assert.equal(next.items.length, 1);
      assert.notEqual(next.items[0].id, first.items[0].id);
      for (const item of [...first.items, ...next.items]) assert.deepEqual(Object.keys(item).sort(), ['id', 'staffing', 'submittedAt', 'version']);
      absent([first, next], records.map(record => record.statement));
      for (const record of records) denied(await http(cases(record.schoolId, record.id), { session: actor }), 404, [record.statement]);
      denied(await http(`${school(otherStaff.schoolId)}/intake-queue?cursor=${encodeURIComponent(first.nextCursor)}`, { session: otherStaff }), 404);
    }
    for (const actor of [student, reader]) denied(await http(`${school(student.schoolId)}/intake-queue`, { session: actor }), [403, 404]);
    const first = await get(student, `${cases(student.schoolId)}?limit=1`);
    const secondPage = await get(student, `${cases(student.schoolId)}?limit=1&cursor=${encodeURIComponent(first.nextCursor)}`);
    assert.equal(first.items.length, 1);
    assert.equal(secondPage.items.length, 1);
    assert.notEqual(first.items[0].id, secondPage.items[0].id);
    absent(first, [otherStudent.actor.id, otherStudent.studentId]);
    const received = await claim(manager, records[0]);
    assert.equal(received.statement, records[0].statement);
    assert.equal(received.canWrite, true);
    assert.ok(received.accessGrants.some(access => access.actorId === manager.actor.id && access.purpose === 'case_support' && Date.parse(access.expiresAt) > Date.now()));
    assert.ok(!(await get(manager, `${school(student.schoolId)}/intake-queue?limit=50`)).items.some(item => item.id === received.id));
    denied(await http(cases(received.schoolId, received.id), { session: second }), 404, [received.statement]);
    assert.ok(!(await get(second, `${cases(student.schoolId)}?limit=50`)).items.some(item => item.id === received.id));
  });

  test('closed cases never re-enter the intake queue or become claimable once owner authorization expires', async () => {
    const record = await submit(student);
    let lifecycle = await claim(manager, record);
    lifecycle = await transition(manager, lifecycle, 'in_progress');
    lifecycle = await entry(manager, lifecycle, 'review');
    lifecycle = await entry(manager, lifecycle, 'response');
    lifecycle = await transition(manager, lifecycle, 'review_pending');
    const closed = await transition(manager, lifecycle, 'closed');
    assert.equal(closed.status, 'closed');
    // Advance ONLY the closed case's existing owner write authorization. Status,
    // owner, version and case evidence stay exactly as the supported lifecycle left them.
    const access = closed.accessGrants.find(item => item.actorId === manager.actor.id && item.revokedAt === null);
    assert.ok(access);
    const stored = await rawRows('case_access', access.id);
    assert.equal(stored.length, 1);
    const catalog = await columns('case_access');
    const expiration = catalog.filter(column => column.type === 'timestamp with time zone' &&
      typeof stored[0][column.name] === 'string' && Date.parse(stored[0][column.name]) === Date.parse(access.expiresAt));
    const identifier = catalog.filter(column => stored[0][column.name] === access.id);
    assert.equal(expiration.length, 1, 'discover the actual authorization expiry column by its API value');
    assert.equal(identifier.length, 1);
    assert.equal((await database('admin').query(`UPDATE protection.case_access SET ${quote(expiration[0].name)}=created_at+interval '1 millisecond'
      WHERE ${quote(identifier[0].name)}=$1`, [access.id])).rowCount, 1);
    // Positive control in the same school: a genuinely waiting case is still visible.
    const waiting = await submit(student);
    for (const actor of [manager, second]) {
      const queued = await scoped(actor, waiting, client => client.query('SELECT id FROM protection.queue($1) WHERE id=$2', [waiting.schoolId, waiting.id]));
      assert.equal(queued.rowCount, 1, 'waiting case remains queue-visible for an eligible receiver');
      const guarded = await scoped(actor, closed, client => client.query('SELECT id FROM protection.queue($1) WHERE id=$2', [closed.schoolId, closed.id]));
      assert.equal(guarded.rowCount, 0, 'closed case is excluded by protection.queue itself, not only by the API layer');
      assert.ok(!(await get(actor, `${school(closed.schoolId)}/intake-queue?limit=50`)).items.some(item => item.id === closed.id));
      denied(await http(`${cases(closed.schoolId, closed.id)}/claim`, { session: actor, method: 'POST', body: { expectedVersion: closed.version } }), 404, [closed.statement]);
      denied(await http(cases(closed.schoolId, closed.id), { session: actor }), 404, [closed.statement]);
    }
    const own = await read(student, closed);
    assert.equal(own.status, 'closed');
    assert.ok(['waiting', 'unavailable'].includes(own.staffing));
  });

  test('involved manager is explicitly denied even with an adversarial same-case grant; all receivers involved is unavailable', async () => {
    let record = await submit(student, { involvedActorIds: [manager.actor.id, ids.teacherA, ids.guardianA] });
    const queue = await get(manager, `${school(student.schoolId)}/intake-queue?limit=50`);
    assert.ok(!queue.items.some(item => item.id === record.id));
    denied(await http(`${cases(record.schoolId, record.id)}/claim`, { session: manager, method: 'POST', body: { expectedVersion: record.version } }), 404, [record.statement]);
    record = await claim(second, record);
    assert.equal(second.canManageAccess, true);
    const grantPath = `${cases(record.schoolId, record.id)}/access-grants`;
    denied(await http(grantPath, { session: second, method: 'POST', body: { expectedVersion: record.version, granteeId: manager.actor.id, permission: 'write', expiresAt: new Date(Date.now() + 60_000).toISOString() } }), [403, 404], [record.statement]);
    const granted = await grant(second, record, reader, 'write');
    record = granted.record;
    const sourceRows = await rawRows('case_access', granted.access.id);
    assert.equal(sourceRows.length, 1);
    const source = sourceRows[0];
    const catalog = await columns('case_access');
    const granteeColumns = (await foreignKeys()).filter(fk => fk.child === 'case_access' && fk.parent === 'actors')
      .flatMap(fk => fk.child_columns).filter(name => source[name] === reader.actor.id);
    assert.equal(new Set(granteeColumns).size, 1, 'discover actual grantee FK, not grant creator');
    const idColumns = catalog.filter(column => source[column.name] === granted.access.id);
    assert.equal(idColumns.length, 1);
    const injectedId = key();
    const injected = { ...source, [granteeColumns[0]]: manager.actor.id, [idColumns[0].name]: injectedId };
    const writable = catalog.filter(column => !column.generated && !column.identity).map(column => quote(column.name));
    let inserted = false;
    try {
      // Deliberately adversarial authorization fixture, only this NEW case.
      // Never alter conflicts, case status, table grants, roles or RLS policies.
      const result = await database('admin').query(`INSERT INTO protection.case_access (${writable.join(',')}) SELECT ${writable.join(',')}
        FROM jsonb_populate_record(NULL::protection.case_access,$1::jsonb)`, [JSON.stringify(injected)]);
      assert.equal(result.rowCount, 1);
      inserted = true;
      for (const endpoint of [cases(record.schoolId, record.id), `${cases(record.schoolId, record.id)}/identity-access`, `${cases(record.schoolId, record.id)}/entries`, grantPath, `${cases(record.schoolId, record.id)}/handover`]) {
        const write = endpoint !== cases(record.schoolId, record.id);
        const bodies = endpoint.endsWith('/identity-access') ? { expectedVersion: record.version, purpose: 'safeguarding_response', reason: secret('冲突者理由') }
          : endpoint.endsWith('/entries') ? { expectedVersion: record.version, kind: 'observation', text: secret('不可写') }
          : endpoint.endsWith('/handover') ? { expectedVersion: record.version, staffId: second.actor.id }
          : { expectedVersion: record.version, granteeId: reader.actor.id, permission: 'write', expiresAt: new Date(Date.now() + 60_000).toISOString() };
        denied(await http(endpoint, { session: manager, method: write ? 'POST' : 'GET', body: write ? bodies : undefined }), 404, [record.statement]);
      }
      assert.deepEqual(await visibleRows(manager, record, 'entries'), [], 'conflict denial also holds at SQL RLS');
    } finally {
      if (inserted) assert.equal((await database('admin').query(`DELETE FROM protection.case_access WHERE ${quote(idColumns[0].name)}=$1`, [injectedId])).rowCount, 1);
    }
    const policy = await get(student, `${school(student.schoolId)}/policy`);
    const unavailable = await submit(student, { involvedActorIds: policy.staff.map(person => person.id) });
    assert.equal(unavailable.staffing, 'unavailable');
    assert.equal(unavailable.status, 'waiting');
    assert.equal(unavailable.nextAction, 'await_staff');
    for (const actor of [manager, second]) {
      denied(await http(`${cases(unavailable.schoolId, unavailable.id)}/claim`, { session: actor, method: 'POST', body: { expectedVersion: unavailable.version } }), 404);
      assert.ok(!(await get(actor, `${school(student.schoolId)}/intake-queue?limit=50`)).items.some(item => item.id === unavailable.id));
    }
  });

  test('manual lifecycle preserves provenance; closure needs review, response and referral receipt; student appeal reopens', async () => {
    let record = await claim(manager, await submit(student));
    const originalStatement = record.entries.find(item => item.kind === 'statement');
    assert.ok(originalStatement);
    const path = cases(record.schoolId, record.id);
    for (const status of ['review_pending', 'closed']) denied(await http(`${path}/transitions`, { session: manager, method: 'POST', body: { expectedVersion: record.version, status } }), 409);
    denied(await http(`${path}/appeals`, { session: student, method: 'POST', body: { expectedVersion: record.version, text: secret('过早申诉') } }), 409);
    record = await transition(manager, record, 'in_progress');
    const texts = Object.fromEntries(['observation', 'protection_action', 'referral', 'decision', 'review', 'response', 'receipt'].map(kind => [kind, secret(kind)]));
    for (const kind of ['observation', 'protection_action', 'referral', 'decision']) record = await entry(manager, record, kind, texts[kind]);
    const supplement = secret('学生补充');
    record = await post(student, `${path}/statements`, { expectedVersion: record.version, text: supplement });
    record = await read(manager, record);
    record = await transition(manager, record, 'review_pending');
    const rejectClose = async () => denied(await http(`${path}/transitions`, { session: manager, method: 'POST', body: { expectedVersion: record.version, status: 'closed' } }), 409);
    await rejectClose();
    record = await entry(manager, record, 'review', texts.review);
    await rejectClose();
    record = await entry(manager, record, 'response', texts.response);
    await rejectClose();
    record = await entry(manager, record, 'receipt', texts.receipt);
    record = await transition(manager, record, 'closed');
    assert.equal(record.nextAction, 'closed');
    assert.deepEqual(record.entries.find(item => item.id === originalStatement.id), originalStatement);
    assert.equal(record.statement, originalStatement.text);
    const studentView = await read(student, record);
    assert.ok(studentView.entries.some(item => item.text === supplement && item.kind === 'statement'));
    assert.ok(studentView.entries.some(item => item.text === texts.response && item.kind === 'response'));
    assert.ok(studentView.entries.every(item => ['statement', 'response', 'appeal'].includes(item.kind)));
    assert.deepEqual(studentView.accessGrants, []);
    absent(studentView, Object.entries(texts).filter(([kind]) => kind !== 'response').map(([, text]) => text));
    const appealKey = key();
    const appealBody = { expectedVersion: record.version, text: secret('学生申诉') };
    const appeal = await post(student, `${path}/appeals`, appealBody, appealKey);
    assert.equal(appeal.status, 'appealed');
    assert.equal(appeal.version, record.version + 1);
    assert.ok(appeal.entries.some(item => item.kind === 'appeal' && item.text === appealBody.text));
    assert.equal((await post(student, `${path}/appeals`, appealBody, appealKey)).version, appeal.version);
    const resumed = await transition(manager, await read(manager, appeal), 'in_progress');
    assert.equal(resumed.status, 'in_progress');
    assert.deepEqual(resumed.entries.find(item => item.id === originalStatement.id), originalStatement);
  });

  test('entry kinds, length, role, version and fixed-purpose boundaries are enforced without automatic conflict retry', async () => {
    let record = await claim(manager, await submit(student));
    const path = cases(record.schoolId, record.id);
    const entryBody = { expectedVersion: record.version, kind: 'observation', text: secret('合法观察') };
    for (const override of [{ kind: 'statement' }, { kind: 'appeal' }, { kind: 'ai_assessment' }, { text: '' }, { text: 'x'.repeat(contract.maxEntryLength + 1) }, { purpose: 'case_support' }]) {
      denied(await http(`${path}/entries`, { session: manager, method: 'POST', body: { ...entryBody, ...override } }), 400);
    }
    for (const kind of ['observation', 'decision', 'response', 'review', 'receipt']) {
      denied(await http(`${path}/entries`, { session: student, method: 'POST', body: { ...entryBody, kind } }), [403, 404]);
    }
    denied(await http(`${path}/statements`, { session: manager, method: 'POST', body: { expectedVersion: record.version, text: secret('staff冒充陈述') } }), [403, 404]);
    denied(await http(`${path}/transitions`, { session: student, method: 'POST', body: { expectedVersion: record.version, status: 'in_progress' } }), [403, 404]);
    denied(await http(`${path}/entries`, { session: manager, method: 'POST', body: { ...entryBody, expectedVersion: record.version + 1 } }), 409);
    const writeKey = key();
    record = await post(manager, `${path}/entries`, entryBody, writeKey);
    const before = await rawRows('entries', record.id);
    assert.equal((await post(manager, `${path}/entries`, entryBody, writeKey)).id, record.id);
    assert.deepEqual(await rawRows('entries', record.id), before);
    denied(await http(`${path}/entries`, { session: manager, method: 'POST', body: entryBody }), 409);
    denied(await http(`${path}/entries`, { session: manager, method: 'POST', body: { ...entryBody, text: secret('同key异文') }, idempotencyKey: writeKey }), 409);
    record = await entry(manager, record, 'observation', '合'.repeat(contract.maxEntryLength));
    for (const text of ['', 'x'.repeat(contract.maxEntryLength + 1)]) denied(await http(`${path}/statements`, { session: student, method: 'POST', body: { expectedVersion: record.version, text } }), 400);
    const grantBody = { expectedVersion: record.version, granteeId: reader.actor.id, permission: 'read', expiresAt: new Date(Date.now() + 60_000).toISOString() };
    for (const override of [{ expiresAt: new Date(Date.now() - 1_000).toISOString() }, { expiresAt: new Date(Date.now() + (contract.maxGrantHours + 1) * 3_600_000).toISOString() },
      { expiresAt: 'not-date' }, { permission: 'admin' }, { purpose: 'safeguarding_response' }]) denied(await http(`${path}/access-grants`, { session: manager, method: 'POST', body: { ...grantBody, ...override } }), 400);
    for (const granteeId of [otherStaff.actor.id, student.actor.id, ids.teacherA, ids.guardianA]) denied(await http(`${path}/access-grants`, { session: manager, method: 'POST', body: { ...grantBody, granteeId } }), [403, 404]);
    const access = await grant(manager, record, reader);
    record = access.record;
    const readonly = await read(reader, record);
    assert.equal(readonly.canWrite, false);
    assert.equal(readonly.canManageAccess, false);
    assert.equal(readonly.canReadIdentity, false);
    for (const [suffix, body] of [
      ['entries', { expectedVersion: record.version, kind: 'observation', text: secret('只读写') }],
      ['transitions', { expectedVersion: record.version, status: 'in_progress' }],
      ['access-grants', { ...grantBody, expectedVersion: record.version, granteeId: second.actor.id }],
      ['handover', { expectedVersion: record.version, staffId: second.actor.id }],
    ]) denied(await http(`${path}/${suffix}`, { session: reader, method: 'POST', body }), [403, 404]);
  });

  test('case/grant path binding prevents cross-case revocation and every unclaimed staff or foreign-school mutation', async () => {
    const first = await claim(manager, await submit(student));
    const authorized = await grant(manager, first, reader, 'write');
    const secondCase = await claim(manager, await submit(student));
    const path = cases(secondCase.schoolId, secondCase.id);
    const beforeFirst = await read(manager, authorized.record);
    const beforeSecond = await read(manager, secondCase);
    for (const grantId of [authorized.access.id, key()]) {
      denied(await http(`${path}/access-grants/${grantId}/revoke`, { session: manager, method: 'POST', body: { expectedVersion: secondCase.version } }), 404, [authorized.record.statement]);
    }
    const operations = [
      ['entries', { expectedVersion: secondCase.version, kind: 'observation', text: secret('无个案ACL不得写') }],
      ['transitions', { expectedVersion: secondCase.version, status: 'in_progress' }],
      ['access-grants', { expectedVersion: secondCase.version, granteeId: reader.actor.id, permission: 'write', expiresAt: new Date(Date.now() + 60_000).toISOString() }],
      [`access-grants/${authorized.access.id}/revoke`, { expectedVersion: secondCase.version }],
      ['identity-access', { expectedVersion: secondCase.version, purpose: 'safeguarding_response', reason: secret('无个案ACL不得查身份') }],
      ['handover', { expectedVersion: secondCase.version, staffId: reader.actor.id }],
    ];
    for (const session of [second, otherStaff]) {
      for (const [suffix, body] of operations) {
        denied(await http(`${path}/${suffix}`, { session, method: 'POST', body }), 404, [secondCase.statement]);
      }
    }
    for (const suffix of ['statements', 'appeals']) {
      denied(await http(`${path}/${suffix}`, { session: otherStudent, method: 'POST', body: { expectedVersion: secondCase.version, text: secret('他校学生不得替本人陈述') } }), 404, [secondCase.statement]);
    }
    assert.deepEqual(await read(manager, authorized.record), beforeFirst);
    assert.deepEqual(await read(manager, secondCase), beforeSecond);
    assert.equal((await read(reader, authorized.record)).canWrite, true, 'unrelated same-school grant remains valid');
  });

  test('identity requires manager AND case ACL AND fixed safeguarding purpose; reasons/results never enter metadata caches', async () => {
    const waiting = await submit(student);
    const identity = `${cases(waiting.schoolId, waiting.id)}/identity-access`;
    const reason = secret('身份查看理由');
    denied(await http(identity, { session: manager, method: 'POST', body: { expectedVersion: waiting.version, purpose: 'safeguarding_response', reason } }), 404);
    let record = await claim(manager, waiting);
    record = (await grant(manager, record, reader)).record;
    const body = { expectedVersion: record.version, purpose: 'safeguarding_response', reason };
    for (const actor of [student, reader, second, otherStaff]) denied(await http(identity, { session: actor, method: 'POST', body }), [403, 404], [record.statement]);
    for (const override of [{ purpose: 'case_support' }, { purpose: 'research' }, { purpose: undefined }, { reason: '' }, { reason: 'x'.repeat(contract.maxIdentityReasonLength + 1) }]) {
      denied(await http(identity, { session: manager, method: 'POST', body: { ...body, ...override } }), 400);
    }
    const idempotencyKey = key();
    const view = await post(manager, identity, body, idempotencyKey);
    assert.deepEqual(Object.keys(view).sort(), ['displayName', 'studentId']);
    assert.equal(view.studentId, student.studentId);
    assert.ok(view.displayName.length > 0);
    const reads = await rawRows('identity_reads', record.id);
    const effects = await rawRows('outbox', record.id);
    assert.ok(reads.length > 0, 'real identity read has its separate access evidence');
    assert.deepEqual(await post(manager, identity, body, idempotencyKey), view);
    assert.deepEqual(await rawRows('outbox', record.id), effects, 'identity replay never repeats a business event');
    assert.equal((await rawRows('identity_reads', record.id)).length, reads.length + 1, 'every actual identity disclosure, including replay, retains separate private access evidence');
    assert.equal((await read(manager, record)).version, record.version, 'identity replay does not change case state');
    for (const table of ['audit_events', 'outbox', 'idempotency_keys']) {
      const rows = await rawRows(table, record.id);
      assert.ok(rows.length > 0, `${table}: positive privacy inspection`);
      absent(rows, [reason, view.displayName, view.studentId, record.statement]);
    }
  });

  test('revocation and real-time expiry immediately invalidate reads, writes and identical-key replay', async () => {
    for (const mode of ['revoke', 'expire']) {
      let record = await claim(manager, await submit(student));
      const expiry = new Date(Date.now() + (mode === 'expire' ? 2_000 : 60_000)).toISOString();
      const access = await grant(manager, record, reader, 'write', expiry);
      record = access.record;
      const oldReader = await login('protector-reader-a');
      const path = cases(record.schoolId, record.id);
      const writeKey = key();
      const body = { expectedVersion: record.version, kind: 'observation', text: secret(`撤权前-${mode}`) };
      record = await post(oldReader, `${path}/entries`, body, writeKey);
      assert.equal((await read(oldReader, record)).canWrite, true);
      if (mode === 'revoke') {
        const current = await read(manager, record);
        record = await post(manager, `${path}/access-grants/${access.access.id}/revoke`, { expectedVersion: current.version });
        assert.ok(record.accessGrants.find(item => item.id === access.access.id)?.revokedAt);
      } else {
        // Exercise the actual clock, not an UPDATE that fakes business status.
        await delay(Math.max(0, Date.parse(expiry) - Date.now()) + 60);
      }
      for (const session of [oldReader, await login('protector-reader-a')]) {
        denied(await http(path, { session }), 404, [record.statement, body.text]);
        denied(await http(`${path}/entries`, { session, method: 'POST', body, idempotencyKey: writeKey }), 404, [record.statement, body.text]);
        denied(await http(`${path}/entries`, { session, method: 'POST', body: { ...body, expectedVersion: record.version } }), 404);
        assert.ok(!(await get(session, `${cases(record.schoolId)}?limit=50`)).items.some(item => item.id === record.id));
      }
      assert.deepEqual(await visibleRows(oldReader, record, 'entries'), []);
      const active = await read(manager, record);
      assert.equal(active.entries.filter(item => item.text === body.text).length, 1);
    }
  });

  test('expired owner access is visibly waiting/unavailable and the original successful claim cannot be replayed', async () => {
    const waiting = await submit(student);
    const claimKey = key();
    const record = await claim(manager, waiting, claimKey);
    const access = record.accessGrants.find(item => item.actorId === manager.actor.id && item.revokedAt === null);
    assert.ok(access);
    const stored = await rawRows('case_access', access.id);
    assert.equal(stored.length, 1);
    const catalog = await columns('case_access');
    const expiration = catalog.filter(column => column.type === 'timestamp with time zone' &&
      typeof stored[0][column.name] === 'string' && Date.parse(stored[0][column.name]) === Date.parse(access.expiresAt));
    const identifier = catalog.filter(column => stored[0][column.name] === access.id);
    assert.equal(expiration.length, 1, 'discover the actual authorization expiry column by its API value');
    assert.equal(identifier.length, 1);
    const before = await rawRows('cases', record.id);
    // Advance only this new case's existing owner AUTHORIZATION expiry. No case
    // status/owner/version writes, no fake handling, no shared seed change.
    assert.equal((await database('admin').query(`UPDATE protection.case_access SET ${quote(expiration[0].name)}=created_at+interval '1 millisecond'
      WHERE ${quote(identifier[0].name)}=$1`, [access.id])).rowCount, 1);
    for (const session of [manager, await login('protector-a')]) {
      denied(await http(cases(record.schoolId, record.id), { session }), 404, [record.statement]);
      denied(await http(`${cases(record.schoolId, record.id)}/claim`, { session, method: 'POST', body: { expectedVersion: waiting.version }, idempotencyKey: claimKey }), 404, [record.statement]);
      denied(await http(`${cases(record.schoolId, record.id)}/entries`, { session, method: 'POST', body: { expectedVersion: record.version, kind: 'observation', text: secret('过期不得写') } }), 404);
    }
    const own = await read(student, record);
    assert.ok(['waiting', 'unavailable'].includes(own.staffing));
    assert.equal(own.nextAction, 'await_staff');
    assert.notEqual(own.status, 'closed');
    assert.deepEqual(await rawRows('cases', record.id), before, 'availability is derived from current authorization, not rewritten business status');
    assert.deepEqual(await visibleRows(manager, record, 'entries'), []);
  });

  test('handover returns minimal metadata; old owner and replay lose authority before current version is considered', async () => {
    let record = await claim(manager, await submit(student));
    const path = cases(record.schoolId, record.id);
    const body = { expectedVersion: record.version, kind: 'observation', text: secret('交接前记录') };
    const writeKey = key();
    record = await post(manager, `${path}/entries`, body, writeKey);
    const identityBody = { expectedVersion: record.version, purpose: 'safeguarding_response', reason: secret('交接前身份理由') };
    const identityKey = key();
    const identity = await post(manager, `${path}/identity-access`, identityBody, identityKey);
    record = await read(manager, record);
    for (const staffId of [otherStaff.actor.id, reader.actor.id, student.actor.id]) denied(await http(`${path}/handover`, { session: manager, method: 'POST', body: { expectedVersion: record.version, staffId } }), [403, 404]);
    const handoverBody = { expectedVersion: record.version, staffId: second.actor.id };
    const transferKey = key();
    const transferred = await post(manager, `${path}/handover`, handoverBody, transferKey);
    assert.deepEqual(Object.keys(transferred).sort(), ['id', 'status', 'version']);
    assert.equal(transferred.id, record.id);
    assert.equal(transferred.status, 'transferred');
    assert.equal(transferred.version, record.version + 1);
    absent(transferred, [record.statement, body.text, identity.displayName]);
    for (const session of [manager, await login('protector-a')]) {
      denied(await http(path, { session }), 404, [record.statement]);
      for (const [suffix, payload, idempotencyKey] of [['entries', body, writeKey], ['identity-access', identityBody, identityKey], ['handover', handoverBody, transferKey]]) {
        denied(await http(`${path}/${suffix}`, { session, method: 'POST', body: payload, idempotencyKey }), 404, [record.statement, body.text, identity.displayName, identityBody.reason]);
      }
    }
    const taken = await read(second, record);
    assert.equal(taken.owner.id, second.actor.id);
    assert.equal(taken.canWrite, true);
    assert.ok(taken.entries.some(item => item.text === body.text));
    assert.equal((await entry(second, taken, 'observation')).version, taken.version + 1);
    assert.deepEqual(await visibleRows(manager, record, 'entries'), []);
  });

  test('50 genuinely concurrent sessions claim the SAME school/case/version with exactly one durable winner', async () => {
    const record = await submit(student);
    const initial = await snapshot(record);
    const clients = await Promise.all(Array.from({ length: 50 }, (_, index) => login(index % 2 ? 'protector-a' : 'protector-a2')));
    const requests = clients.map(session => ({ session, method: 'POST', body: { expectedVersion: record.version }, idempotencyKey: key() }));
    const path = `${cases(record.schoolId, record.id)}/claim`;
    const results = await Promise.all(requests.map(options => http(path, options)));
    const winners = results.map((result, index) => ({ result, index })).filter(({ result }) => [200, 201].includes(result.status));
    assert.equal(winners.length, 1, `one winner among 50, actual HTTP statuses: ${results.map(result => result.status)}`);
    for (const result of results.filter(result => ![200, 201].includes(result.status))) denied(result, [404, 409], [record.statement]);
    const winner = winners[0];
    const current = await read(clients[winner.index], record);
    assert.equal(current.version, record.version + 1);
    assert.equal(current.status, 'received');
    assert.equal(current.owner.id, clients[winner.index].actor.id);
    const final = await snapshot(record);
    assert.equal(final.case_access.length, initial.case_access.length + 1);
    assert.equal(final.outbox.length, initial.outbox.length + 1);
    assert.equal(final.entries.length, initial.entries.length, 'claim does not manufacture investigation entries');
    assert.equal(success(await http(path, requests[winner.index])).id, record.id);
    assert.equal((await rawRows('outbox', record.id)).length, final.outbox.length);
  });

  test('recent 50 history is bounded only in views; persisted statement/observation/decision entries are immutable', async () => {
    let record = await claim(manager, await submit(student));
    const original = record.entries.find(item => item.kind === 'statement');
    const seen = new Map(record.entries.map(item => [item.id, item]));
    const texts = [];
    for (let index = 0; index < 51; index++) {
      const text = secret(`不可变历史-${index}`);
      texts.push(text);
      record = await entry(manager, record, index % 2 ? 'decision' : 'observation', text);
      for (const item of record.entries) {
        if (seen.has(item.id)) assert.deepEqual(item, seen.get(item.id));
        seen.set(item.id, item);
      }
    }
    assert.equal(record.entries.length, 50);
    assert.equal(record.historyTruncated, true);
    assert.equal(new Set(record.entries.map(item => item.id)).size, 50);
    assert.ok(!record.entries.some(item => item.id === original.id));
    assert.ok(record.entries.some(item => item.text === texts.at(-1)));
    assert.ok(!record.entries.some(item => item.text === texts[0]));
    const stored = await rawRows('entries', record.id);
    assert.equal(stored.length, 52);
    assert.ok(JSON.stringify(stored).includes(original.id));
    for (const text of texts) assert.ok(JSON.stringify(stored).includes(text));
    const own = await read(student, record);
    absent(own, texts);
    assert.ok(own.entries.every(item => ['statement', 'response', 'appeal'].includes(item.kind)));
    assert.equal(own.statement, original.text);
    const catalog = await columns('entries');
    const textColumn = catalog.find(column => stored.some(row => row[column.name] === texts.at(-1)));
    assert.ok(textColumn, 'discover persisted free-text column from the known API value');
    for (const sql of [`UPDATE protection.entries SET ${quote(textColumn.name)}=${quote(textColumn.name)}`, 'DELETE FROM protection.entries']) {
      await assert.rejects(scoped(manager, record, client => client.query(sql)), error => error.code === '42501' || error.code === 'P0001');
    }
    assert.deepEqual(await rawRows('entries', record.id), stored);
  });

  test('failed private-read audit denies body/list/identity; write audit faults roll back every dependent table and retry key', async () => {
    let record = await claim(manager, await submit(student));
    const path = cases(record.schoolId, record.id);
    const replayKey = key();
    const replayBody = { expectedVersion: record.version, kind: 'observation', text: secret('先前成功幂等正文') };
    record = await post(manager, `${path}/entries`, replayBody, replayKey);
    const revokable = await grant(manager, record, reader);
    record = revokable.record;
    const marker = secret('审计故障正文');
    const operations = [
      [manager, `${path}/entries`, { expectedVersion: record.version, kind: 'observation', text: marker }],
      [student, `${path}/statements`, { expectedVersion: record.version, text: marker }],
      [manager, `${path}/transitions`, { expectedVersion: record.version, status: 'in_progress' }],
      [manager, `${path}/access-grants`, { expectedVersion: record.version, granteeId: second.actor.id, permission: 'read', expiresAt: new Date(Date.now() + 60_000).toISOString() }],
      [manager, `${path}/access-grants/${revokable.access.id}/revoke`, { expectedVersion: record.version }],
      [manager, `${path}/identity-access`, { expectedVersion: record.version, purpose: 'safeguarding_response', reason: marker }],
      [manager, `${path}/handover`, { expectedVersion: record.version, staffId: second.actor.id }],
    ];
    const baseline = await snapshot(record);
    const retryKey = key();
    await auditFailure(record, async () => {
      for (const session of [manager, student]) denied(await http(path, { session }), 500, [record.statement, marker]);
      denied(await http(`${cases(student.schoolId)}?limit=50`, { session: student }), 500, [record.statement]);
      denied(await http(`${path}/entries`, { session: manager, method: 'POST', body: replayBody, idempotencyKey: replayKey }), 500, [replayBody.text]);
      for (const [session, endpoint, body] of operations) {
        denied(await http(endpoint, { session, method: 'POST', body, idempotencyKey: endpoint.endsWith('/entries') ? retryKey : key() }), 500, [marker, record.statement]);
        assert.deepEqual(await snapshot(record), baseline, 'failed audit transaction may leave no case/ACL/entry/outbox/cache/identity effects');
      }
    });
    record = await post(manager, operations[0][1], operations[0][2], retryKey);
    assert.equal(record.version, operations[0][2].expectedVersion + 1);
    assert.equal(record.entries.filter(item => item.text === marker).length, 1);
    const queueCase = await submit(student);
    const queueBefore = await snapshot(queueCase);
    await auditFailure(queueCase, async () => {
      denied(await http(`${cases(queueCase.schoolId, queueCase.id)}/claim`, { session: manager, method: 'POST', body: { expectedVersion: queueCase.version } }), 500, [queueCase.statement]);
      assert.deepEqual(await snapshot(queueCase), queueBefore);
    });
    assert.equal((await claim(manager, queueCase)).status, 'received');
  });

  test('all protected tables FORCE RLS, app is non-owner/non-bypass, tenant FKs and append-only history are database enforced', async () => {
    const roles = (await database().query(`SELECT current_user AS name,current_database() AS database,rolsuper,rolbypassrls,rolcreatedb,rolcreaterole
      FROM pg_roles WHERE rolname=current_user`)).rows[0];
    assert.equal(roles.name, contract.database.runtimeRole);
    assert.equal(roles.database, contract.database.name);
    for (const field of ['rolsuper', 'rolbypassrls', 'rolcreatedb', 'rolcreaterole']) assert.equal(roles[field], false);
    const catalog = await tables();
    for (const name of requiredTables) assert.ok(catalog.some(table => table.name === name), `${name} exists`);
    for (const table of catalog) {
      assert.equal(table.rls, true, table.name);
      assert.equal(table.force, true, table.name);
      assert.notEqual(table.owner, contract.database.runtimeRole);
      assert.equal((await database().query('SELECT has_table_privilege(current_user,$1,\'TRUNCATE\') AS allowed', [`protection.${table.name}`])).rows[0].allowed, false);
      try { assert.deepEqual((await database().query(`SELECT * FROM protection.${quote(table.name)}`)).rows, [], `${table.name}: no context`); }
      catch (error) { assert.equal(error.code, '42501', `${table.name}: only explicit SQL permission denial may replace empty RLS result`); }
    }
    const record = await claim(manager, await submit(student));
    assert.ok((await visibleRows(manager, record, 'entries')).length > 0, 'positive authorized SQL control prevents vacuous denial tests');
    for (const table of catalog) {
      for (const options of [{ purpose: 'research' }, { omit: ['school'] }, { omit: ['actor'] }, { omit: ['purpose'] }]) {
        try {
          const result = await scoped(manager, record, client => client.query(`SELECT * FROM protection.${quote(table.name)}`), options);
          assert.deepEqual(result.rows, [], `${table.name}: wrong/missing context denied`);
        } catch (error) { assert.equal(error.code, '42501', `${table.name}: no permissive fallback on invalid purpose`); }
      }
      try {
        const result = await scoped(manager, record, client => client.query(`SELECT to_jsonb(t) AS row FROM protection.${quote(table.name)} t
          WHERE EXISTS (SELECT 1 FROM jsonb_each_text(to_jsonb(t)) e WHERE e.value=$1)`, [otherStudent.schoolId]));
        assert.deepEqual(result.rows, [], `${table.name}: foreign tenant rows are never visible`);
      } catch (error) { assert.equal(error.code, '42501', `${table.name}: tenant SQL denial`); }
    }
    for (const table of ['cases', 'entries', 'case_access']) {
      assert.deepEqual(await visibleRows(manager, record, table, { purpose: 'core_notification' }), [], 'Core notification purpose never authorizes protected case data');
      assert.deepEqual(await visibleRows(manager, record, table, { schoolId: otherStudent.schoolId }), [], 'actor/context tenant mismatch');
    }
    const studentRows = await visibleRows(student, record, 'entries');
    assert.ok(studentRows.length > 0);
    record.entries.filter(item => item.kind === 'statement').forEach(item => assert.ok(JSON.stringify(studentRows).includes(item.text)));
    // Pool context must not survive transaction rollback.
    assert.deepEqual((await database().query('SELECT * FROM protection.entries')).rows, []);
    const fks = await foreignKeys();
    for (const table of ['sessions', 'cases', 'case_conflicts', 'case_access', 'entries', 'identity_reads']) {
      const edges = fks.filter(fk => fk.child === table && ['actors', 'cases'].includes(fk.parent));
      assert.ok(edges.length > 0, `${table}: actual authorization/aggregate FK`);
      for (const edge of edges) {
        assert.equal(edge.parent_schema, 'protection');
        assert.equal(edge.validated, true);
        assert.ok(edge.child_columns.length >= 2 && edge.parent_columns.length >= 2, `${table}: composite tenant FK, not just globally unique UUID`);
        const tenantIndex = edge.child_columns.findIndex(name => /school|tenant/.test(name));
        assert.ok(tenantIndex >= 0 && /school|tenant/.test(edge.parent_columns[tenantIndex]));
      }
    }
    for (const table of ['entries', 'audit_events', 'identity_reads']) {
      const privileges = (await database().query(`SELECT has_table_privilege(current_user,$1,'UPDATE') AS update,has_table_privilege(current_user,$1,'DELETE') AS delete`, [`protection.${table}`])).rows[0];
      assert.deepEqual(privileges, { update: false, delete: false }, `${table} is append-only to runtime`);
    }
    assert.ok((await settings()).length >= 3);
  });

  test('Core/Worker cannot CONNECT to Protected, Protected cannot CONNECT to Core, and no Core projection or free-text metadata exists', async () => {
    for (const role of ['app', 'core', 'worker']) assert.equal((await database(role).query('SELECT 1 AS alive')).rows[0].alive, 1, 'positive credentials/network control');
    await crossConnectDenied('core', 'app');
    await crossConnectDenied('worker', 'app');
    await crossConnectDenied('app', 'core');
    assert.deepEqual((await database('core').query("SELECT nspname FROM pg_namespace WHERE nspname='protection'")).rows, []);
    const unexpected = (await database().query("SELECT usename FROM pg_stat_activity WHERE datname=current_database() AND usename IN ('stsf_app','stsf_worker')")).rows;
    assert.deepEqual(unexpected, []);
    const coreCatalog = await tables('coreAdmin', 'core');
    assert.ok(coreCatalog.some(table => table.name === 'audit_events'));
    const counts = new Map();
    for (const table of coreCatalog) counts.set(table.name, (await rawRows(table.name, undefined, 'coreAdmin', 'core')).length);
    let record = await submit(student, { involvedActorIds: [ids.teacherA, ids.guardianA] });
    record = await claim(manager, record);
    const staffText = secret('不得进入Core调查');
    record = await entry(manager, record, 'observation', staffText);
    const reason = secret('不得进入缓存身份理由');
    const identity = await post(manager, `${cases(record.schoolId, record.id)}/identity-access`, { expectedVersion: record.version, purpose: 'safeguarding_response', reason });
    for (const table of ['audit_events', 'outbox', 'idempotency_keys']) {
      const metadata = await rawRows(table, record.id);
      assert.ok(metadata.length > 0);
      absent(metadata, [record.statement, staffText, reason, identity.displayName, identity.studentId]);
    }
    for (const table of coreCatalog) {
      const rows = await rawRows(table.name, undefined, 'coreAdmin', 'core');
      absent(rows, [record.id, record.statement, staffText, reason]);
      assert.equal(rows.length, counts.get(table.name), `Protected does not create automatic Core ${table.name} content/notification/log rows`);
    }
  });

  test('real PostgreSQL fault logs retain diagnostics without private statement or identity-reason text', async () => {
    const logPath = process.env.TEST_PROTECTED_DATABASE_LOG_FILE;
    assert.ok(logPath);
    assert.equal(basename(logPath), 'postgres.log');
    assert.ok(basename(dirname(logPath)).startsWith('protected-test-'));
    const log = await readFile(logPath, 'utf8');
    assert.ok(log.includes('synthetic protected audit failure'), 'verify the actual fault reached the inspected database log');
    assert.ok(!log.includes('合成受限验收-'), 'generated private text must not be logged even on database errors');
    const reasons = await rawRows('identity_reads');
    assert.ok(reasons.some(row => String(row.reason).includes('合成受限验收-')));
    for (const row of reasons) assert.ok(!log.includes(row.reason), 'private identity reasons do not appear in diagnostics');
  });

  test('runtime SQL cannot probe a conflicted owner or bypass student and staff lifecycle boundaries', async () => {
    const waiting = await submit(student, { involvedActorIds: [manager.actor.id] });
    await assert.rejects(scoped(student, waiting, client => client.query("UPDATE protection.cases SET status='closed',version=version+1 WHERE school_id=$1 AND id=$2", [waiting.schoolId, waiting.id])), error => error.code === 'P0409');
    let record = await claim(second, waiting);
    const authorized = await scoped(second, record, client => client.query('SELECT protection.owner_available($1,$2) AS available', [record.schoolId, record.id]));
    assert.equal(authorized.rows[0].available, true);
    const excluded = await scoped(manager, record, client => client.query('SELECT protection.owner_available($1,$2) AS available', [record.schoolId, record.id]));
    assert.equal(excluded.rows[0].available, false);
    await assert.rejects(scoped(manager, record, client => client.query('SELECT protection.owner_available_internal($1,$2)', [record.schoolId, record.id])), error => error.code === '42501');
    record = await transition(second, record, 'in_progress');
    record = await transition(second, record, 'review_pending');
    await assert.rejects(scoped(second, record, client => client.query("UPDATE protection.cases SET status='closed',version=version+1 WHERE school_id=$1 AND id=$2", [record.schoolId, record.id])), error => error.code === 'P0409');
    assert.equal((await read(second, record)).status, 'review_pending');
  });

  test('LAST: actor deactivation invalidates old sessions and replay; inactive owner is visibly waiting/unavailable, never handled', async () => {
    let record = await claim(second, await submit(student));
    const path = cases(record.schoolId, record.id);
    const body = { expectedVersion: record.version, kind: 'observation', text: secret('失活前观察') };
    const writeKey = key();
    record = await post(second, `${path}/entries`, body, writeKey);
    const actorRows = await rawRows('actors', second.actor.id);
    assert.equal(actorRows.length, 1);
    const actorRow = actorRows[0];
    const catalog = await columns('actors');
    const activeColumns = catalog.filter(column => column.type === 'boolean' && /active/.test(column.name) && actorRow[column.name] === true);
    const idColumns = catalog.filter(column => actorRow[column.name] === second.actor.id);
    assert.equal(activeColumns.length, 1, 'discover actual actor membership activation column');
    assert.equal(idColumns.length, 1);
    const active = quote(activeColumns[0].name);
    const actorId = quote(idColumns[0].name);
    let disabled = false;
    try {
      // Authorization-only fault, one synthetic Protected actor. Do not edit
      // case status, owner, memberships in Core, or grant runtime SQL privileges.
      assert.equal((await database('admin').query(`UPDATE protection.actors SET ${active}=false WHERE ${actorId}=$1 AND ${active}=true`, [second.actor.id])).rowCount, 1);
      disabled = true;
      denied(await http(`${contract.prefix}/session`, { session: second }), 401);
      denied(await http(path, { session: second }), [401, 404], [record.statement, body.text]);
      denied(await http(`${path}/entries`, { session: second, method: 'POST', body, idempotencyKey: writeKey }), [401, 404], [body.text]);
      denied(await http(`${path}/entries`, { session: second, method: 'POST', body: { ...body, expectedVersion: record.version } }), [401, 404]);
      const own = await read(student, record);
      assert.ok(['waiting', 'unavailable'].includes(own.staffing));
      assert.equal(own.nextAction, 'await_staff');
      assert.notEqual(own.status, 'closed');
      assert.deepEqual(await visibleRows(second, record, 'entries'), []);
    } finally {
      if (disabled) assert.equal((await database('admin').query(`UPDATE protection.actors SET ${active}=true WHERE ${actorId}=$1 AND ${active}=false`, [second.actor.id])).rowCount, 1);
    }
  });
});
