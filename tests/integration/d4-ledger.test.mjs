import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { after, describe, test } from 'node:test';
import {
  ids, key, school, http, denied, get, post, database, scoped, quote, drain, closeResources,
} from './d3-helpers.mjs';

// Independent acceptance for FR-14 privacy ledger: processing register,
// guardian consent records (separate from business receipts) and retention
// policy registration. All actors, classes and links are NEW synthetic rows in
// the runner's temporary cluster.
const activitiesPath = (s, id) => `${school(s)}/processing-activities${id ? `/${id}` : ''}`;
const consentPath = (s, id) => `${school(s)}/consent-records${id ? `/${id}` : ''}`;
const retentionPath = s => `${school(s)}/retention-policies`;
const newTables = ['processing_activities', 'consent_records', 'retention_policies'];
const secret = label => `合成FR14-${label}-${key()}`;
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

async function world(schoolId = ids.schoolA) {
  return adminWork(schoolId, async client => {
    const classId = key();
    await client.query('INSERT INTO core.classes(school_id,id,name) VALUES ($1,$2,$3)', [schoolId, classId, secret('示例班级')]);
    const actors = [];
    async function actor(role) {
      const id = key(), displayName = secret(role), token = randomBytes(32).toString('hex');
      const csrfToken = createHmac('sha256', token).update('stsf:csrf:v1').digest('hex');
      await client.query('INSERT INTO auth.accounts(id,actor_key,display_name) VALUES ($1,$2,$3)', [id, `fr14-${id}`, displayName]);
      await client.query("INSERT INTO core.memberships(school_id,id,user_id,display_name,role,valid_from) VALUES ($1,$2,$2,$3,$4,now()-interval '1 day')", [schoolId, id, displayName, role]);
      await client.query("INSERT INTO auth.sessions(token_hash,account_id,csrf_hash,expires_at) VALUES ($1,$2,$3,now()+interval '2 hours')", [sha(token), id, sha(csrfToken)]);
      actors.push(id);
      return { user: { id, displayName }, csrfToken, cookie: `stsf_session=${token}`, tokenHash: sha(token) };
    }
    const teacher = await actor('teacher');
    const teacher2 = await actor('teacher');
    const guardian = await actor('guardian');
    const guardian2 = await actor('guardian');
    const studentId = key();
    await client.query('INSERT INTO core.students(school_id,id,class_id,name) VALUES ($1,$2,$3,$4)', [schoolId, studentId, classId, secret('学生')]);
    for (const g of [guardian, guardian2]) {
      await client.query("INSERT INTO core.guardian_links(school_id,id,guardian_id,student_id,verified,valid_from) VALUES ($1,$2,$3,$4,true,now()-interval '1 day')", [schoolId, key(), g.user.id, studentId]);
    }
    await client.query("INSERT INTO core.teaching_assignments(school_id,teacher_id,class_id,valid_from) VALUES ($1,$2,$3,now()-interval '1 day')", [schoolId, teacher.user.id, classId]);
    return { schoolId, classId, teacher, teacher2, guardian, guardian2, studentId, actorIds: actors };
  });
}

async function sqlRows(actor, schoolId, table) {
  assert.ok(newTables.includes(table));
  return scoped(actor, schoolId, async client =>
    (await client.query(`SELECT to_jsonb(t) AS row FROM core.${quote(table)} t`)).rows.map(row => row.row));
}

async function metadata(w, aggregateIds) {
  const result = {};
  for (const table of ['audit_events', 'outbox', 'idempotency_keys']) {
    const clause = table === 'idempotency_keys' ? 'actor_id=ANY($1::uuid[])' : 'aggregate_id=ANY($1::uuid[])';
    result[table] = (await database('admin').query(
      `SELECT to_jsonb(t) AS row FROM core.${quote(table)} t WHERE ${clause} ORDER BY to_jsonb(t)::text`,
      [table === 'idempotency_keys' ? w.actorIds : aggregateIds])).rows.map(row => row.row);
  }
  return result;
}

const activityBody = (overrides = {}) => ({
  code: `pa-${key().slice(0, 8)}`,
  purpose: secret('用于家校沟通的必要处理目的'),
  lawfulBasis: secret('履行教育管理职责所必需'),
  dataCategories: ['学生姓名', '家校沟通记录'],
  noticeVersion: 'notice-v1',
  scope: secret('本校在读学生的家校沟通范围'),
  ...overrides,
});
const consentBody = (code, overrides = {}) => ({
  processingCode: code,
  purpose: secret('本人同意学校为家校沟通处理必要信息'),
  noticeVersion: 'notice-v1',
  ...overrides,
});
const retentionBody = (overrides = {}) => ({
  dataCategory: `cat-${key().slice(0, 8)}`,
  retentionDays: 180,
  basis: secret('按教育管理必要性确定的最短保存期限'),
  ...overrides,
});

describe('D4 independent FR-14 privacy ledger', { concurrency: false }, () => {
  after(closeResources);

  test('register lifecycle: teacher records, every teacher reads, retire bumps the version, guardians stay invisible', async () => {
    const w = await world();
    const body = activityBody();
    const created = await post(w.teacher, activitiesPath(w.schoolId), body);
    assert.equal(created.status, 'active');
    assert.equal(created.version, 1);
    assert.equal(created.ownerId, w.teacher.user.id);
    assert.equal(created.ownerName, w.teacher.user.displayName);
    assert.deepEqual(created.dataCategories, ['学生姓名', '家校沟通记录']);
    assert.equal(created.canRetire, true);
    const listed = await get(w.teacher2, activitiesPath(w.schoolId));
    const seen = listed.items.find(item => item.id === created.id);
    assert.ok(seen, 'same-school teachers share the register');
    assert.equal(seen.ownerName, w.teacher.user.displayName);
    denied(await http(activitiesPath(w.schoolId), { session: w.guardian }), 404, [body.purpose], 'guardians cannot read the register');
    denied(await request(w.guardian, activitiesPath(w.schoolId), body), 404, [body.purpose], 'guardians cannot record processing activities');
    denied(await request(w.teacher, activitiesPath(w.schoolId), activityBody({ dataCategories: [] })), 400);
    denied(await request(w.teacher, activitiesPath(w.schoolId), activityBody({ code: '' })), 400);
    denied(await request(w.teacher, activitiesPath(w.schoolId), activityBody({ dataCategories: ['x'.repeat(61)] })), 400);
    denied(await request(w.teacher, activitiesPath(w.schoolId), activityBody({ code: body.code })), 409, [], 'a duplicate code in one school conflicts');
    denied(await request(w.teacher, activitiesPath(w.schoolId), activityBody({ ownerId: w.guardian.user.id })), 400, [], 'the owner must be a current teacher');
    const retired = await post(w.teacher2, `${activitiesPath(w.schoolId, created.id)}/retire`, { expectedVersion: 1 });
    assert.equal(retired.status, 'retired');
    assert.equal(retired.version, 2);
    assert.equal(retired.canRetire, false);
    denied(await request(w.teacher, `${activitiesPath(w.schoolId, created.id)}/retire`, { expectedVersion: 1 }), 409, [], 'a stale version cannot retire again');
    denied(await request(w.teacher, `${activitiesPath(w.schoolId, created.id)}/retire`, { expectedVersion: 2 }), 409, [], 'a retired entry never re-retires');
    assert.equal((await get(w.teacher, activitiesPath(w.schoolId))).items.find(item => item.id === created.id).status, 'retired');
    const effects = await metadata(w, [created.id]);
    assert.deepEqual(effects.outbox.map(event => [event.event_type, event.aggregate_version]).sort(),
      [['ledger.activity_recorded', 1], ['ledger.activity_recorded', 2]].sort());
    for (const value of Object.values(effects).flat()) {
      assert.ok(!JSON.stringify(value).includes(body.purpose), 'audit/outbox/idempotency stay metadata-only');
    }
  });

  test('consent records are visible only to the guardian who made them', async () => {
    const w = await world();
    const consent = await post(w.guardian, consentPath(w.schoolId), consentBody('pa-visible'));
    assert.equal(consent.guardianId, w.guardian.user.id);
    assert.equal(consent.withdrawnAt, null);
    assert.equal(consent.version, 1);
    const own = await get(w.guardian, consentPath(w.schoolId));
    assert.deepEqual(own.items.map(item => item.id), [consent.id]);
    const other = await get(w.guardian2, consentPath(w.schoolId));
    assert.deepEqual(other.items, [], 'a co-guardian never sees another guardian consent');
    denied(await http(consentPath(w.schoolId), { session: w.teacher }), 404, [consent.purpose], 'teachers have no consent list');
    denied(await request(w.teacher, consentPath(w.schoolId), consentBody('pa-teacher')), 404, [], 'teachers cannot record consent for a guardian');
    assert.deepEqual(await sqlRows(w.guardian2, w.schoolId, 'consent_records'), [], 'SQL RLS hides another guardian consent');
    assert.deepEqual(await sqlRows(w.teacher2, w.schoolId, 'consent_records'), [], 'SQL RLS hides consent from teachers');
    assert.equal((await sqlRows(w.guardian, w.schoolId, 'consent_records')).length, 1);
  });

  test('withdrawal is a versioned state change, never a delete', async () => {
    const w = await world();
    const replayKey = key();
    const body = consentBody('pa-withdraw');
    const consent = await post(w.guardian, consentPath(w.schoolId), body, replayKey);
    assert.deepEqual(await post(w.guardian, consentPath(w.schoolId), body, replayKey), consent, 'same idempotency key replays identically');
    denied(await request(w.guardian, `${consentPath(w.schoolId, consent.id)}/withdraw`, { expectedVersion: 1, extra: true }), 400);
    denied(await request(w.guardian, `${consentPath(w.schoolId, consent.id)}/withdraw`, { expectedVersion: 5 }), 409, [], 'a stale version conflicts');
    denied(await request(w.guardian2, `${consentPath(w.schoolId, consent.id)}/withdraw`, { expectedVersion: 1 }), 404, [], 'another guardian gets the invisible result');
    denied(await request(w.teacher, `${consentPath(w.schoolId, consent.id)}/withdraw`, { expectedVersion: 1 }), 404);
    const withdrawn = await post(w.guardian, `${consentPath(w.schoolId, consent.id)}/withdraw`, { expectedVersion: 1 });
    assert.ok(withdrawn.withdrawnAt);
    assert.equal(withdrawn.version, 2);
    assert.equal(withdrawn.grantedAt, consent.grantedAt);
    denied(await request(w.guardian, `${consentPath(w.schoolId, consent.id)}/withdraw`, { expectedVersion: 2 }), 409, [], 'a withdrawn consent cannot withdraw twice');
    const rows = await sqlRows(w.guardian, w.schoolId, 'consent_records');
    assert.equal(rows.length, 1, 'withdrawal keeps the row');
    assert.equal(rows[0].version, 2);
    assert.ok(rows[0].withdrawn_at, 'withdrawal only records the time');
    await assert.rejects(scoped(w.guardian, w.schoolId, client => client.query(
      "UPDATE core.consent_records SET withdrawn_at=NULL WHERE school_id=$1 AND id=$2", [w.schoolId, consent.id]), 'app'),
      error => error.code === '42501', 'no direct consent write grant exists');
    await assert.rejects(scoped(w.guardian, w.schoolId, client => client.query(
      'DELETE FROM core.consent_records'), 'app'), error => error.code === '42501');
    await assert.rejects(database('admin').query('DELETE FROM core.consent_records WHERE school_id=$1 AND id=$2', [w.schoolId, consent.id]),
      error => error.code === '55000', 'consent rows are never deleted, not even for the migration owner');
  });

  test('a business receipt is not consent: signing for a notice leaves the consent list empty', async () => {
    const w = await world();
    await post(w.teacher, activitiesPath(w.schoolId), activityBody({ code: 'pa-receipt' }));
    const notice = await post(w.teacher, `${school(w.schoolId)}/notifications`,
      { title: secret('秋季家校沟通安排'), body: secret('请阅读并签收'), kind: 'receipt', classId: w.classId, dueAt: null });
    const published = await post(w.teacher, `${school(w.schoolId)}/notifications/${notice.id}/publish`, { expectedVersion: notice.version });
    const receipt = await post(w.guardian, `${school(w.schoolId)}/notifications/${notice.id}/responses`,
      { expectedVersion: published.version, contentVersion: published.contentVersion, studentId: w.studentId, type: 'received', channel: 'online' });
    assert.ok(receipt.recipients.some(recipient => recipient.guardianId === w.guardian.user.id && recipient.receivedAt));
    assert.equal((await database('admin').query('SELECT count(*)::int AS n FROM core.responses WHERE school_id=$1 AND guardian_id=$2 AND type=$3',
      [w.schoolId, w.guardian.user.id, 'received'])).rows[0].n, 1, 'the business receipt exists');
    assert.deepEqual((await get(w.guardian, consentPath(w.schoolId))).items, [], 'a receipt never creates a consent record');
    const consent = await post(w.guardian, consentPath(w.schoolId), consentBody('pa-receipt'));
    assert.deepEqual((await get(w.guardian, consentPath(w.schoolId))).items.map(item => item.id), [consent.id],
      'only the guardian own consent act appears');
    assert.equal((await database('admin').query('SELECT count(*)::int AS n FROM core.consent_records WHERE school_id=$1 AND guardian_id=$2',
      [w.schoolId, w.guardian.user.id])).rows[0].n, 1);
  });

  test('retention policy: teacher defines, repeat submission appends an immutable version, members read', async () => {
    const w = await world();
    const body = retentionBody();
    const first = await post(w.teacher, retentionPath(w.schoolId), body);
    assert.equal(first.version, 1);
    assert.equal(first.retentionDays, 180);
    assert.deepEqual(first.history, []);
    const second = await post(w.teacher2, retentionPath(w.schoolId), retentionBody({ dataCategory: body.dataCategory, retentionDays: 365,
      basis: secret('依据更新后的保存期限规定'), notes: secret('到期后人工复核，不自动删除') }));
    assert.equal(second.version, 2);
    assert.equal(second.retentionDays, 365);
    assert.equal(second.history.length, 1);
    assert.equal(second.history[0].version, 1);
    assert.equal(second.history[0].retentionDays, 180, 'the old value stays as history');
    assert.equal(second.history[0].basis, first.basis);
    const asMember = await get(w.guardian, retentionPath(w.schoolId));
    const visible = asMember.items.find(item => item.dataCategory === body.dataCategory);
    assert.equal(visible.version, 2, 'every school member reads the current policy');
    const old = (await database('admin').query('SELECT count(*)::int AS n FROM core.retention_policies WHERE school_id=$1 AND data_category=$2',
      [w.schoolId, body.dataCategory])).rows[0].n;
    assert.equal(old, 2, 'the previous version row is preserved');
    denied(await request(w.guardian, retentionPath(w.schoolId), retentionBody()), 404, [], 'guardians cannot define retention');
    denied(await request(w.teacher, retentionPath(w.schoolId), retentionBody({ retentionDays: 29 })), 400);
    denied(await request(w.teacher, retentionPath(w.schoolId), retentionBody({ retentionDays: 3651 })), 400);
    denied(await request(w.teacher, retentionPath(w.schoolId), retentionBody({ basis: '' })), 400);
    await assert.rejects(scoped(w.teacher, w.schoolId, client => client.query(
      "UPDATE core.retention_policies SET retention_days=30 WHERE school_id=$1 AND data_category=$2", [w.schoolId, body.dataCategory]), 'app'),
      error => error.code === '42501', 'retention versions are append-only for the runtime role');
    await assert.rejects(database('admin').query('UPDATE core.retention_policies SET retention_days=30 WHERE school_id=$1 AND data_category=$2',
      [w.schoolId, body.dataCategory]), error => error.code === '55000', 'the append-only trigger protects every role');
  });

  test('school scope gates every ledger path with the uniform invisible result', async () => {
    const w = await world(), other = await world(ids.schoolB);
    const activity = await post(w.teacher, activitiesPath(w.schoolId), activityBody());
    const consent = await post(w.guardian, consentPath(w.schoolId), consentBody(activity.code));
    await post(w.teacher, retentionPath(w.schoolId), retentionBody());
    denied(await http(activitiesPath(other.schoolId), { session: w.teacher }), 404, [], 'school A teacher cannot read school B register');
    denied(await request(other.teacher, activitiesPath(w.schoolId), activityBody()), 404);
    denied(await request(other.teacher, `${activitiesPath(w.schoolId, activity.id)}/retire`, { expectedVersion: 1 }), 404);
    denied(await http(consentPath(other.schoolId), { session: w.guardian }), 404, [consent.purpose], 'the guardian has no membership in school B');
    denied(await http(retentionPath(other.schoolId), { session: w.guardian }), 404);
    const own = await get(other.teacher, activitiesPath(other.schoolId));
    assert.ok(!own.items.some(item => item.id === activity.id), 'the other school register stays out');
    assert.deepEqual((await sqlRows(other.teacher, other.schoolId, 'processing_activities')).map(row => row.id).filter(id => id === activity.id), []);
  });

  test('new tables FORCE RLS, composite tenant FKs and minimal grants; commands are the only write path', async () => {
    const w = await world();
    const activity = await post(w.teacher, activitiesPath(w.schoolId), activityBody());
    const consent = await post(w.guardian, consentPath(w.schoolId), consentBody(activity.code));
    const catalog = (await database('admin').query(`SELECT c.relname,c.relrowsecurity,c.relforcerowsecurity,
      has_table_privilege('stsf_worker',c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE') AS worker_any,
      has_table_privilege('stsf_app',c.oid,'UPDATE,DELETE,TRUNCATE') AS app_mutate,
      has_table_privilege('stsf_app',c.oid,'INSERT') AS app_insert
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='core' AND c.relname=ANY($1::text[])`, [newTables])).rows;
    assert.equal(catalog.length, newTables.length);
    for (const table of catalog) {
      assert.equal(table.relrowsecurity, true);
      assert.equal(table.relforcerowsecurity, true);
      assert.equal(table.worker_any, false, `${table.relname} is invisible to the worker`);
      assert.equal(table.app_mutate, false, `${table.relname} has no direct mutation grant`);
      assert.equal(table.app_insert, table.relname === 'consent_records', 'only the guardian consent INSERT is granted directly');
    }
    const constraints = (await database('admin').query(`SELECT c.relname,con.conname,
      ARRAY_TO_STRING(ARRAY(SELECT a.attname FROM unnest(con.conkey) AS k(attnum) JOIN pg_attribute a ON a.attrelid=con.conrelid AND a.attnum=k.attnum ORDER BY k.attnum), ',') AS local_columns,
      ARRAY_TO_STRING(ARRAY(SELECT a.attname FROM unnest(con.confkey) AS k(attnum) JOIN pg_attribute a ON a.attrelid=con.conrelid AND a.attnum=k.attnum ORDER BY k.attnum), ',') AS referenced_columns
      FROM pg_constraint con JOIN pg_class c ON c.oid=con.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='core' AND c.relname=ANY($1::text[]) AND con.contype='f'`, [newTables])).rows;
    assert.ok(constraints.length >= 3, 'the register, consent and retention all carry tenant foreign keys');
    for (const fk of constraints) {
      assert.equal(fk.local_columns.split(',')[0], 'school_id', fk.conname);
      assert.equal(fk.referenced_columns.split(',')[0], 'school_id', fk.conname);
      if (fk.relname !== 'retention_policies') assert.ok(fk.local_columns.includes(','), `${fk.conname} stays composite`);
    }
    const functions = (await database('admin').query(`SELECT p.proname,p.prosecdef,p.proconfig,
      has_function_privilege('stsf_worker',p.oid,'EXECUTE') AS worker_execute,
      has_function_privilege('stsf_app',p.oid,'EXECUTE') AS app_execute
      FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='core'
      AND p.proname IN ('ledger_activity_command','consent_withdraw_command','retention_policy_command',
        'processing_activity_context','privacy_ledger_emit')`)).rows;
    assert.equal(functions.length, 5);
    for (const fn of functions) {
      assert.equal(fn.worker_execute, false, `${fn.proname} is not callable by the worker`);
      assert.ok(fn.proconfig.some(value => /^search_path=pg_catalog,\s*core$/.test(value)));
      if (fn.proname !== 'privacy_ledger_emit') {
        assert.equal(fn.app_execute, true);
        assert.equal(fn.prosecdef, true);
      } else {
        assert.equal(fn.app_execute, false, 'the emit helper stays private');
      }
    }
    await assert.rejects(scoped(w.teacher, w.schoolId, client => client.query(
      'DELETE FROM core.processing_activities'), 'app'), error => error.code === '42501');
    await assert.rejects(scoped(w.teacher, w.schoolId, client => client.query(
      "INSERT INTO core.processing_activities(school_id,id,code,purpose,lawful_basis,data_categories,notice_version,scope,owner_id) VALUES ($1,$2,'bypass','purpose','basis',ARRAY['cat'],'n','scope',$3)",
      [w.schoolId, key(), w.teacher.user.id]), 'app'),
      error => error.code === '42501', 'no direct register write bypass exists');
    await assert.rejects(scoped(w.teacher, w.schoolId, client => client.query(
      'SELECT core.retention_policy_command($1,$2,$3::jsonb,$4,$5)', [w.schoolId, key(), '{}', key(), 'ledger.retention_defined']), 'worker'),
      error => error.code === '42501');
    assert.equal(consent.version, 1);
  });

  test('audit, outbox and idempotency stay metadata-only and the worker acknowledges every ledger event', async () => {
    const w = await world();
    const activityBodyValue = activityBody();
    const activity = await post(w.teacher, activitiesPath(w.schoolId), activityBodyValue);
    const consentBodyValue = consentBody(activity.code);
    const consent = await post(w.guardian, consentPath(w.schoolId), consentBodyValue);
    await post(w.guardian, `${consentPath(w.schoolId, consent.id)}/withdraw`, { expectedVersion: consent.version });
    const retentionBodyValue = retentionBody();
    const retentionOne = await post(w.teacher, retentionPath(w.schoolId), retentionBodyValue);
    const retentionTwo = await post(w.teacher, retentionPath(w.schoolId), retentionBody({ dataCategory: retentionBodyValue.dataCategory, retentionDays: 90 }));
    const effects = await metadata(w, [activity.id, consent.id, retentionOne.id, retentionTwo.id]);
    assert.ok(effects.audit_events.length >= 4);
    assert.ok(effects.outbox.some(event => event.event_type === 'ledger.consent_granted'));
    assert.ok(effects.outbox.some(event => event.event_type === 'ledger.consent_withdrawn'));
    assert.ok(effects.outbox.some(event => event.event_type === 'ledger.retention_defined' && event.aggregate_version === 2));
    for (const secretValue of [activityBodyValue.purpose, activityBodyValue.scope, consentBodyValue.purpose, retentionBodyValue.basis]) {
      for (const value of Object.values(effects).flat()) {
        assert.ok(!JSON.stringify(value).includes(secretValue), 'business text never travels through metadata');
      }
    }
    await drain();
    const aggregates = [activity.id, consent.id, retentionOne.id, retentionTwo.id];
    const queued = (await database('admin').query(`SELECT event_type,status FROM core.outbox
      WHERE aggregate_id=ANY($1::uuid[])`, [aggregates])).rows;
    assert.equal(queued.length, 5, 'activity + consent granted + consent withdrawn + two retention versions');
    assert.ok(queued.every(event => event.status === 'completed'), 'worker acknowledges every declared ledger event');
    const inbox = (await database('admin').query(`SELECT count(*)::int AS n FROM core.inbox
      WHERE event_id IN (SELECT id FROM core.outbox WHERE aggregate_id=ANY($1::uuid[]))`, [aggregates])).rows[0].n;
    assert.equal(inbox, queued.length);
  });
});