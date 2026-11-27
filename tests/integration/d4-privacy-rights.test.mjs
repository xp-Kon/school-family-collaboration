import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { randomBytes } from 'node:crypto';
import { after, describe, test } from 'node:test';
import {
  ids, key, school, http, denied, get, post, database, scoped, quote,
  auditFailure, drain, closeResources,
} from './d3-helpers.mjs';

// Independent acceptance for UC-06 privacy rights processing. All actors,
// classes, students and links below are NEW, in the runner's temporary
// cluster. Never repair D1-D3 seed relationships or touch a dev DB.
const requestsPath = (s, id) => `${school(s)}/privacy-requests${id ? `/${id}` : ''}`;
const newTables = ['privacy_requests', 'privacy_request_items'];
const itemKinds = ['online_data', 'derived_and_cache', 'ai_derived', 'backup_measures'];
const secret = label => `合成UC06-${label}-${key()}`;
const sha = value => createHash('sha256').update(value).digest('hex');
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
async function world(schoolId = ids.schoolA) {
  return adminWork(schoolId, async client => {
    const classId = key();
    await client.query('INSERT INTO core.classes(school_id,id,name) VALUES ($1,$2,$3)', [schoolId, classId, secret('示例班级')]);
    const actors = [];
    async function actor(role) {
      const id = key(), displayName = secret(role), token = randomBytes(32).toString('hex');
      const csrfToken = createHmac('sha256', token).update('stsf:csrf:v1').digest('hex');
      await client.query('INSERT INTO auth.accounts(id,actor_key,display_name) VALUES ($1,$2,$3)', [id, `uc06-${id}`, displayName]);
      await client.query("INSERT INTO core.memberships(school_id,id,user_id,display_name,role,valid_from) VALUES ($1,$2,$2,$3,$4,now()-interval '1 day')", [schoolId, id, displayName, role]);
      await client.query("INSERT INTO auth.sessions(token_hash,account_id,csrf_hash,expires_at) VALUES ($1,$2,$3,now()+interval '2 hours')", [sha(token), id, sha(csrfToken)]);
      const session = { user: { id, displayName }, csrfToken, cookie: `stsf_session=${token}`, tokenHash: sha(token) };
      actors.push(id);
      return session;
    }
    const teacher = await actor('teacher');
    const teacher2 = await actor('teacher');
    const guardian = await actor('guardian');
    const guardian2 = await actor('guardian');
    const studentId = key();
    await client.query('INSERT INTO core.students(school_id,id,class_id,name) VALUES ($1,$2,$3,$4)', [schoolId, studentId, classId, secret('学生')]);
    // P1-3 scope: both teachers currently teach the requested student's class.
    for (const t of [teacher, teacher2]) {
      await client.query("INSERT INTO core.teaching_assignments(school_id,teacher_id,class_id,valid_from) VALUES ($1,$2,$3,now()-interval '1 day')", [schoolId, t.user.id, classId]);
    }
    for (const g of [guardian, guardian2]) {
      await client.query("INSERT INTO core.guardian_links(school_id,id,guardian_id,student_id,verified,valid_from) VALUES ($1,$2,$3,$4,true,now()-interval '1 day')", [schoolId, key(), g.user.id, studentId]);
    }
    return { schoolId, classId, teacher, teacher2, guardian, guardian2, studentId, actorIds: actors };
  });
}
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
const submit = async (w, guardian, type, details) => {
  const result = await post(guardian, requestsPath(w.schoolId), { type, studentId: w.studentId, details });
  assert.equal(result.status, 'received');
  // The D1 submit response only carries {id,status}; the versioned view comes
  // from the same requester's authorized read.
  return await get(guardian, requestsPath(w.schoolId, result.id));
};
async function startReview(w, view, actor = w.teacher, extra = {}) {
  const result = await post(actor, `${requestsPath(w.schoolId, view.id)}/review`, { expectedVersion: view.version, note: secret('复核备注'), ...extra });
  assert.equal(result.status, 'in_review');
  assert.deepEqual(result.items.map(item => [item.kind, item.state]).sort(),
    itemKinds.map(kind => [kind, 'pending']).sort(), 'review start creates the full scope checklist as pending');
  assert.equal(result.version, view.version + 1);
  return result;
}

describe('D4 independent UC-06 privacy rights processing', { concurrency: false }, () => {
  after(closeResources);

  test('access request lifecycle: review, per-scope checklist, honest fulfillment, requester sees the outcome', async () => {
    const w = await world();
    const details = secret('申请查阅孩子在平台内的处理记录');
    const view = await submit(w, w.guardian, 'access', details);
    assert.equal(view.status, 'received');
    const own = await get(w.guardian, requestsPath(w.schoolId, view.id));
    assert.equal(own.status, 'received');
    assert.equal(own.canProcess, false);
    assert.equal(own.items.length, 0, 'no checklist exists before a handler starts review');
    denied(await http(requestsPath(w.schoolId, view.id), { session: w.guardian2 }), 404, [details], 'a co-guardian cannot read another requester application');
    const listed = await get(w.teacher, requestsPath(w.schoolId));
    assert.equal(listed.items.find(item => item.id === view.id).status, 'received');
    const reviewed = await startReview(w, view);
    assert.equal(reviewed.handledByName, w.teacher.user.displayName);
    const first = await post(w.teacher, `${requestsPath(w.schoolId, view.id)}/items`,
      { expectedVersion: reviewed.version, kind: 'online_data', state: 'done' });
    const second = await post(w.teacher2, `${requestsPath(w.schoolId, view.id)}/items`,
      { expectedVersion: first.version, kind: 'derived_and_cache', state: 'done' }, key());
    const third = await post(w.teacher, `${requestsPath(w.schoolId, view.id)}/items`,
      { expectedVersion: second.version, kind: 'ai_derived', state: 'retained', basis: secret('依法履行留存义务的类别与依据') });
    assert.equal(third.status, 'in_review', 'recording items does not move the request status');
    denied(await request(w.teacher, `${requestsPath(w.schoolId, view.id)}/fulfill`, { expectedVersion: third.version }), 409, [],
      'backup scope is still pending, so honest fulfillment is impossible');
    const fourth = await post(w.teacher, `${requestsPath(w.schoolId, view.id)}/items`,
      { expectedVersion: third.version, kind: 'backup_measures', state: 'done' });
    const fulfilled = await post(w.teacher, `${requestsPath(w.schoolId, view.id)}/fulfill`, { expectedVersion: fourth.version });
    assert.equal(fulfilled.status, 'fulfilled');
    const afterList = await get(w.guardian, requestsPath(w.schoolId, view.id));
    assert.equal(afterList.status, 'fulfilled');
    assert.deepEqual(afterList.items.map(item => item.state).sort(), ['done', 'done', 'done', 'retained'].sort());
    assert.ok(afterList.items.every(item => item.kind !== 'ai_derived' || item.basis), 'the retained item keeps its recorded basis');
    const effects = await metadata(w, view.id);
    assert.equal(effects.audit_events.length, 7, 'received + review start + four item records + fulfillment');
    assert.deepEqual(effects.outbox.map(event => event.event_type).sort(),
      ['privacy.fulfilled', 'privacy.item_recorded', 'privacy.item_recorded', 'privacy.item_recorded', 'privacy.item_recorded',
        'privacy.review_started', 'privacy.received'].sort());
    for (const value of Object.values(effects).flat()) {
      assert.ok(!JSON.stringify(value).includes(details), 'audit/outbox/idempotency stay metadata-only');
      assert.ok(!JSON.stringify(value).includes('依法履行留存义务'), 'retention basis never travels through events');
    }
    await drain();
    const queued = (await database('admin').query('SELECT status FROM core.outbox WHERE aggregate_id=$1', [view.id])).rows;
    assert.equal(queued.length, 7);
    assert.ok(queued.every(event => event.status === 'completed'), 'worker acknowledges every declared privacy event');
    assert.equal((await database('admin').query('SELECT count(*)::int AS n FROM core.inbox WHERE event_id IN (SELECT id FROM core.outbox WHERE aggregate_id=$1)', [view.id])).rows[0].n, 7);
  });

  test('rejection carries a written reason and remedy channel; terminal states reject further writes', async () => {
    const w = await world();
    const details = secret('申请更正登记错误的联系方式');
    const view = await submit(w, w.guardian, 'correction', details);
    const reviewed = await startReview(w, view);
    denied(await request(w.teacher, `${requestsPath(w.schoolId, view.id)}/reject`,
      { expectedVersion: reviewed.version, reason: secret('依法需保留该材料'), remedy: '' }), 400, [], 'an empty remedy channel is a request-shape error');
    const rejected = await post(w.teacher, `${requestsPath(w.schoolId, view.id)}/reject`,
      { expectedVersion: reviewed.version, reason: secret('该材料依法需保留，无法按申请更正'), remedy: secret('可向学校合规邮箱提出复核申请') });
    assert.equal(rejected.status, 'rejected');
    assert.ok(rejected.outcomeReason);
    assert.ok(rejected.remedyChannel);
    const afterList = await get(w.guardian, requestsPath(w.schoolId, view.id));
    assert.equal(afterList.status, 'rejected');
    assert.equal(afterList.outcomeReason, rejected.outcomeReason);
    assert.equal(afterList.remedyChannel, rejected.remedyChannel);
    assert.equal(afterList.reviewNote, null, 'internal review notes are trimmed from requester views');
    denied(await request(w.teacher, `${requestsPath(w.schoolId, view.id)}/fulfill`, { expectedVersion: rejected.version }), 409, [], 'terminal states reject further writes');
    denied(await request(w.teacher, `${requestsPath(w.schoolId, view.id)}/review`, { expectedVersion: rejected.version }), 409);
    denied(await request(w.teacher, `${requestsPath(w.schoolId, view.id)}/items`,
      { expectedVersion: rejected.version, kind: 'online_data', state: 'done' }), 409);
  });

  test('verification pause keeps the bounded note; the pending-scope invariant blocks premature fulfillment', async () => {
    const w = await world();
    const note = secret('需要与记录人核实原始登记时间');
    const view = await submit(w, w.guardian, 'deletion', secret('申请删除阶段性练习记录'));
    const reviewed = await startReview(w, view);
    denied(await request(w.teacher, `${requestsPath(w.schoolId, view.id)}/verification`, { expectedVersion: reviewed.version, note: '' }), 400);
    const paused = await post(w.teacher, `${requestsPath(w.schoolId, view.id)}/verification`, { expectedVersion: reviewed.version, note });
    assert.equal(paused.status, 'needs_verification');
    denied(await request(w.teacher, `${requestsPath(w.schoolId, view.id)}/fulfill`, { expectedVersion: paused.version }), 409, [], 'no scope item has been resolved yet');
    denied(await request(w.teacher, `${requestsPath(w.schoolId, view.id)}/items`,
      { expectedVersion: paused.version, kind: 'unknown_scope', state: 'done' }), 400);
    denied(await request(w.teacher, `${requestsPath(w.schoolId, view.id)}/items`,
      { expectedVersion: paused.version, kind: 'online_data', state: 'retained' }), 400, [], 'a retained item requires its legal basis');
    denied(await request(w.teacher, `${requestsPath(w.schoolId, view.id)}/items`,
      { expectedVersion: paused.version, kind: 'online_data', state: 'done', basis: secret('多余依据') }), 400, [], 'a done item never carries a retention basis');
    let current = paused;
    for (const [index, kind] of itemKinds.entries()) {
      current = await post(w.teacher, `${requestsPath(w.schoolId, view.id)}/items`,
        { expectedVersion: current.version, kind, state: index === 3 ? 'retained' : 'done',
          ...(index === 3 ? { basis: secret('备份周期按经审核策略到期') } : {}) });
    }
    assert.equal(current.status, 'needs_verification', 'recording items does not move the request status');
    const fulfilled = await post(w.teacher, `${requestsPath(w.schoolId, view.id)}/fulfill`, { expectedVersion: current.version });
    assert.equal(fulfilled.status, 'fulfilled');
    assert.equal(fulfilled.reviewNote, note, 'the verification note stays visible to handlers');
    // #7: the masking must live in the database view itself, not only in the
    // application layer. A requester calling the SECURITY DEFINER context
    // function directly gets NULL; a handler still reads the bounded note.
    const requesterRow = await scoped(w.guardian, w.schoolId, async client =>
      (await client.query('SELECT status,review_note FROM core.privacy_request_context($1,$2)', [w.schoolId, fulfilled.id])).rows[0]);
    assert.equal(requesterRow?.status, 'fulfilled');
    assert.equal(requesterRow?.review_note, null, 'the SQL view returns no internal review note to a requester');
    const handlerRow = await scoped(w.teacher, w.schoolId, async client =>
      (await client.query('SELECT review_note FROM core.privacy_request_context($1,$2)', [w.schoolId, fulfilled.id])).rows[0]);
    assert.equal(handlerRow?.review_note, note, 'a handler reads the same note through the same view');
    denied(await request(w.teacher, `${requestsPath(w.schoolId, view.id)}/verification`, { expectedVersion: fulfilled.version, note }), 409);
  });

  test('school scope gates every handler action; requesters stay walled per application', async () => {
    const w = await world(), other = await world(ids.schoolB);
    const details = secret('申请查阅');
    const view = await submit(w, w.guardian, 'access', details);
    const otherView = await submit(other, other.guardian, 'access', secret('他校申请查阅'));
    for (const path of [`/review`, `/verification`, `/items`, `/fulfill`, `/reject`]) {
      denied(await request(w.guardian, `${requestsPath(w.schoolId, view.id)}${path}`,
        path === '/items' ? { expectedVersion: view.version, kind: 'online_data', state: 'done' } : { expectedVersion: view.version }), 404, [],
        'requesters can never process their own or any application');
      denied(await request(other.teacher, `${requestsPath(w.schoolId, view.id)}${path}`,
        path === '/items' ? { expectedVersion: view.version, kind: 'online_data', state: 'done' } : { expectedVersion: view.version }), 404, [],
        'cross-school teachers get the uniform invisible result for any payload');
    }
    denied(await http(`${requestsPath(other.schoolId, view.id)}`, { session: w.teacher }), 404, [], 'school A handler cannot read school B requests');
    denied(await http(requestsPath(other.schoolId), { session: w.teacher2 }), 404);
    denied(await http(`${requestsPath(w.schoolId, otherView.id)}`, { session: w.guardian }), 404, [], 'the id belongs to another school');
    denied(await http(`${requestsPath(w.schoolId, view.id)}`, { session: w.guardian2 }), 404, [details], 'a co-guardian cannot read the application');
    const teacherList = await get(w.teacher2, requestsPath(w.schoolId));
    // The two synthetic schools are shared by every suite; filter to this world's request.
    assert.ok(teacherList.items.some(item => item.id === view.id), 'same-school teachers share the handler worklist');
    assert.ok(!teacherList.items.some(item => item.id === otherView.id), 'the other school application stays out of the list');
    const guardianRows = await sqlRows(w.guardian, w.schoolId, 'privacy_requests');
    assert.equal(guardianRows.length, 1, 'SQL RLS shows a requester only their own applications');
    assert.deepEqual(await sqlRows(w.guardian2, w.schoolId, 'privacy_request_items'), [], 'items stay invisible without an own request');
    const teacherRows = await sqlRows(w.teacher2, w.schoolId, 'privacy_request_items');
    assert.ok(!teacherRows.some(row => row.request_id === view.id), 'no checklist exists before review starts');
    const otherRows = await sqlRows(other.teacher, other.schoolId, 'privacy_requests');
    assert.deepEqual(otherRows.map(row => row.id).filter(id => id === otherView.id), [otherView.id], 'cross-school SQL isolation keeps the other tenant out');
  });

  test('idempotency and optimistic versions guard every handler write', async () => {
    const w = await world();
    const view = await submit(w, w.guardian, 'access', secret('申请查阅'));
    const reviewKey = key();
    const reviewed = await post(w.teacher, `${requestsPath(w.schoolId, view.id)}/review`, { expectedVersion: view.version }, reviewKey);
    const effects = await metadata(w, view.id);
    assert.deepEqual(await post(w.teacher, `${requestsPath(w.schoolId, view.id)}/review`, { expectedVersion: view.version }, reviewKey), reviewed, 'same key replays identically');
    assert.deepEqual(await metadata(w, view.id), effects, 'replay writes nothing');
    denied(await request(w.teacher, `${requestsPath(w.schoolId, view.id)}/review`, { expectedVersion: view.version, note: secret('不同备注') }, { idempotencyKey: reviewKey }), 409);
    for (const path of [`/review`, `/verification`, `/items`, `/fulfill`, `/reject`]) {
      for (const idempotencyKey of [null, '', 'x'.repeat(129)]) {
        denied(await request(w.teacher, `${requestsPath(w.schoolId, view.id)}${path}`,
          path === '/items' ? { expectedVersion: reviewed.version, kind: 'online_data', state: 'done' }
            : path === '/verification' ? { expectedVersion: reviewed.version, note: 'x' }
            : path === '/reject' ? { expectedVersion: reviewed.version, reason: 'x', remedy: 'y' }
            : { expectedVersion: reviewed.version }, { idempotencyKey }), 400, [], 'malformed keys fail closed before object effects');
      }
    }
    denied(await request(w.teacher, `${requestsPath(w.schoolId, view.id)}/review`, { expectedVersion: reviewed.version }), 409, [], 'the pending change is already in review');
    denied(await request(w.teacher, `${requestsPath(w.schoolId, view.id)}/items`,
      { expectedVersion: reviewed.version + 1, kind: 'online_data', state: 'done' }), 409, [], 'stale versions conflict');
    denied(await request(w.teacher, `${requestsPath(w.schoolId, view.id)}/items`,
      { expectedVersion: 0, kind: 'online_data', state: 'done' }), 400);
    denied(await request(w.teacher, `${requestsPath(w.schoolId, view.id)}/items`,
      { expectedVersion: '1', kind: 'online_data', state: 'done' }), 400);
    assert.deepEqual(await metadata(w, view.id), effects, 'denials have zero side effects');
  });

  test('new tables FORCE RLS with composite tenant FKs; the command stays the single handler write path', async () => {
    const w = await world();
    const view = await submit(w, w.guardian, 'access', secret('申请查阅'));
    const catalog = (await database('admin').query(`SELECT c.relname,c.relrowsecurity,c.relforcerowsecurity,
      has_table_privilege('stsf_worker',c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE') AS worker_any,
      has_table_privilege('stsf_app',c.oid,'UPDATE,DELETE,TRUNCATE') AS app_mutate,
      has_table_privilege('stsf_app',c.oid,'INSERT') AS app_insert
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='core' AND c.relname=ANY($1::text[])`, [newTables])).rows;
    assert.equal(catalog.length, newTables.length);
    for (const table of catalog) {
      assert.equal(table.relrowsecurity, true);
      assert.equal(table.relforcerowsecurity, true);
      assert.equal(table.worker_any, false, `${table.relname} is fully invisible to the worker`);
      assert.equal(table.app_mutate, false, `${table.relname} has no direct mutation grant: the command is the single write path`);
    }
    assert.equal(catalog.find(table => table.relname === 'privacy_requests').app_insert, true, 'requester submission keeps its 001 INSERT grant');
    assert.equal(catalog.find(table => table.relname === 'privacy_request_items').app_insert, false, 'checklist writes run only through the command');
    const constraints = (await database('admin').query(`SELECT c.relname,con.conname,
      ARRAY_TO_STRING(ARRAY(SELECT a.attname FROM unnest(con.conkey) AS k(attnum) JOIN pg_attribute a ON a.attrelid=con.conrelid AND a.attnum=k.attnum ORDER BY k.attnum), ',') AS local_columns,
      ARRAY_TO_STRING(ARRAY(SELECT a.attname FROM unnest(con.confkey) AS k(attnum) JOIN pg_attribute a ON a.attrelid=con.conrelid AND a.attnum=k.attnum ORDER BY k.attnum), ',') AS referenced_columns
      FROM pg_constraint con JOIN pg_class c ON c.oid=con.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='core' AND c.relname=ANY($1::text[]) AND con.contype='f'`, [newTables])).rows;
    assert.ok(constraints.length >= 3);
    for (const fk of constraints) {
      assert.equal(fk.local_columns.split(',')[0], 'school_id', fk.conname);
      assert.equal(fk.referenced_columns.split(',')[0], 'school_id', fk.conname);
    }
    const functions = (await database('admin').query(`SELECT p.proname,p.prosecdef,p.proconfig,
      has_function_privilege('stsf_worker',p.oid,'EXECUTE') AS worker_execute,
      has_function_privilege('stsf_app',p.oid,'EXECUTE') AS app_execute
      FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
      WHERE n.nspname='core' AND p.proname IN ('privacy_command','privacy_emit','privacy_request_context')`)).rows;
    assert.equal(functions.length, 3);
    for (const fn of functions) {
      assert.equal(fn.worker_execute, false);
      assert.ok(fn.proconfig.some(value => /^search_path=pg_catalog,\s*core$/.test(value)));
    }
    for (const name of ['privacy_command', 'privacy_request_context']) {
      const fn = functions.find(entry => entry.proname === name);
      assert.equal(fn.app_execute, true);
      assert.equal(fn.prosecdef, true);
    }
    assert.equal(functions.find(fn => fn.proname === 'privacy_emit').app_execute, false, 'the emit helper stays private');
    await assert.rejects(scoped(w.teacher, w.schoolId, client => client.query(
      'SELECT core.privacy_command($1,$2,$3,$4,$5::jsonb,$6,$7)', [w.schoolId, 'fulfill', view.id, 1, '{}', key(), 'privacy.fulfilled']), 'worker'),
      error => error.code === '42501', 'the worker cannot invoke the command');
    await assert.rejects(scoped(w.teacher, w.schoolId, client => client.query(
      "UPDATE core.privacy_requests SET status='fulfilled' WHERE school_id=$1 AND id=$2", [w.schoolId, view.id]), 'app'),
      error => error.code === '42501', 'no direct table-write bypass exists');
    await assert.rejects(scoped(w.teacher, w.schoolId, client => client.query(
      'DELETE FROM core.privacy_request_items'), 'app'), error => error.code === '42501');
  });

  test('audit faults roll back the whole handler write including the version bump', async () => {
    const w = await world();
    const details = secret('申请查阅');
    const view = await submit(w, w.guardian, 'access', details);
    const before = await metadata(w, view.id);
    await auditFailure(w.schoolId, view.id, async () => {
      denied(await request(w.teacher, `${requestsPath(w.schoolId, view.id)}/review`, { expectedVersion: view.version }), 500, [details]);
      const after = await get(w.teacher, requestsPath(w.schoolId, view.id));
      assert.equal(after.status, 'received');
      assert.equal(after.version, view.version);
      assert.deepEqual(await metadata(w, view.id), before);
    });
    const reviewed = await startReview(w, view);
    assert.equal(reviewed.version, view.version + 1);
    assert.equal(reviewed.status, 'in_review');
  });
});
