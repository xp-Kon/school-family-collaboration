import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { after, describe, test } from 'node:test';
import {
  ids, key, school, http, denied, get, post, database, scoped, quote, drain, closeResources,
} from './d3-helpers.mjs';

// Independent acceptance for FR-12 governance and co-building. All actors are
// NEW synthetic accounts/memberships in the runner's temporary cluster.
const proposalsPath = (s, id) => `${school(s)}/governance-proposals${id ? `/${id}` : ''}`;
const feedbackPath = (s, id) => `${school(s)}/governance-proposals/${id}/feedback`;
const feedbackListPath = s => `${school(s)}/governance-feedback`;
const rulesPath = s => `${school(s)}/rule-versions`;
const newTables = ['governance_proposals', 'governance_feedback', 'rule_versions'];
const secret = label => `合成FR12-${label}-${key()}`;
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
    const actors = [];
    async function actor(role) {
      const id = key(), displayName = secret(role), token = randomBytes(32).toString('hex');
      const csrfToken = createHmac('sha256', token).update('stsf:csrf:v1').digest('hex');
      await client.query('INSERT INTO auth.accounts(id,actor_key,display_name) VALUES ($1,$2,$3)', [id, `fr12-${id}`, displayName]);
      await client.query("INSERT INTO core.memberships(school_id,id,user_id,display_name,role,valid_from) VALUES ($1,$2,$2,$3,$4,now()-interval '1 day')", [schoolId, id, displayName, role]);
      await client.query("INSERT INTO auth.sessions(token_hash,account_id,csrf_hash,expires_at) VALUES ($1,$2,$3,now()+interval '2 hours')", [sha(token), id, sha(csrfToken)]);
      actors.push(id);
      return { user: { id, displayName }, csrfToken, cookie: `stsf_session=${token}`, tokenHash: sha(token) };
    }
    return { schoolId, teacher: await actor('teacher'), teacher2: await actor('teacher'),
      guardian: await actor('guardian'), guardian2: await actor('guardian'), actorIds: actors };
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

async function suggestion(w, text = {}) {
  const body = secret('家长建议正文');
  const view = await post(w.guardian, proposalsPath(w.schoolId),
    { kind: 'suggestion', title: secret('家长建议'), body, ...text });
  assert.equal(view.state, 'open');
  assert.equal(view.version, 1);
  return { view, body };
}

describe('D4 independent FR-12 governance and co-building', { concurrency: false }, () => {
  after(closeResources);

  test('proposal and feedback lifecycle: guardian suggestion, teacher minutes, members read the record', async () => {
    const w = await world();
    const { view: suggestionView, body } = await suggestion(w);
    assert.equal(suggestionView.canClose, false);
    assert.equal(suggestionView.proposerId, w.guardian.user.id);
    assert.equal(suggestionView.proposerName, w.guardian.user.displayName);
    const agenda = await post(w.teacher, proposalsPath(w.schoolId),
      { kind: 'agenda', title: secret('议题征集'), body: secret('议题说明') });
    assert.equal(agenda.kind, 'agenda');
    assert.equal(agenda.canClose, true);
    // Every member of the school sees open proposals.
    const teacherView = await get(w.teacher2, proposalsPath(w.schoolId, suggestionView.id));
    assert.equal(teacherView.body, body);
    assert.equal(teacherView.canClose, true);
    assert.equal((await get(w.guardian2, proposalsPath(w.schoolId, suggestionView.id))).id, suggestionView.id);
    const listed = await get(w.guardian2, proposalsPath(w.schoolId));
    assert.ok(listed.items.some(item => item.id === suggestionView.id), 'guardians see the public proposal board');
    assert.ok(listed.items.some(item => item.id === agenda.id));

    const own = await post(w.guardian, feedbackPath(w.schoolId, suggestionView.id), { text: secret('家长反馈') });
    const other = await post(w.guardian2, feedbackPath(w.schoolId, suggestionView.id), { text: secret('另一位家长反馈') });
    const teacherNote = await post(w.teacher2, feedbackPath(w.schoolId, suggestionView.id), { text: secret('教师反馈') });
    for (const view of [own, other, teacherNote]) assert.equal(view.proposalId, suggestionView.id);
    const teacherList = await get(w.teacher, `${feedbackListPath(w.schoolId)}?proposalId=${suggestionView.id}`);
    assert.deepEqual(teacherList.items.map(item => item.id).sort(), [own.id, other.id, teacherNote.id].sort(),
      'a teacher sees every feedback item of the school proposal');
    assert.equal(teacherList.items.find(item => item.id === own.id).authorName, w.guardian.user.displayName);
    const ownList = await get(w.guardian, `${feedbackListPath(w.schoolId)}?proposalId=${suggestionView.id}`);
    assert.deepEqual(ownList.items.map(item => item.id), [own.id], 'an author only sees their own feedback');

    const minutes = secret('议事记录与后续安排');
    denied(await request(w.guardian, `${proposalsPath(w.schoolId, suggestionView.id)}/close`, { expectedVersion: 1, minutes }), 404,
      [minutes], 'guardians never close a proposal');
    denied(await request(w.teacher, `${proposalsPath(w.schoolId, suggestionView.id)}/close`, { expectedVersion: 1 }), 400,
      [], 'closing without minutes is a request-shape error');
    const closed = await post(w.teacher, `${proposalsPath(w.schoolId, suggestionView.id)}/close`,
      { expectedVersion: 1, minutes });
    assert.equal(closed.state, 'closed');
    assert.equal(closed.version, 2);
    assert.equal(closed.minutes, minutes);
    assert.equal(closed.closedByName, w.teacher.user.displayName);
    assert.ok(closed.closedAt);
    const publicView = await get(w.guardian2, proposalsPath(w.schoolId, suggestionView.id));
    assert.equal(publicView.state, 'closed');
    assert.equal(publicView.minutes, minutes, 'the minutes are part of the public record once closed');
    denied(await request(w.teacher, `${proposalsPath(w.schoolId, suggestionView.id)}/close`,
      { expectedVersion: 2, minutes: secret('重复记录') }), 409, [], 'a closed proposal cannot be closed twice');

    const events = await metadata(w, [suggestionView.id, agenda.id, own.id, other.id, teacherNote.id]);
    assert.deepEqual(events.outbox.map(event => event.event_type).filter(type => type.startsWith('governance.')).sort(),
      ['governance.feedback_recorded', 'governance.feedback_recorded', 'governance.feedback_recorded',
        'governance.proposal_closed', 'governance.proposal_created', 'governance.proposal_created'].sort());
    await drain();
    const queued = (await database('admin').query(
      'SELECT status FROM core.outbox WHERE aggregate_id=ANY($1::uuid[])', [[suggestionView.id, agenda.id, own.id, other.id, teacherNote.id]])).rows;
    assert.equal(queued.length, 6);
    assert.ok(queued.every(event => event.status === 'completed'), 'worker acknowledges every declared governance event');
  });

  test('feedback stays author-or-teacher only: one guardian never sees another guardian row', async () => {
    const w = await world();
    const { view } = await suggestion(w);
    const a = await post(w.guardian, feedbackPath(w.schoolId, view.id), { text: secret('甲的私密意见') });
    const b = await post(w.guardian2, feedbackPath(w.schoolId, view.id), { text: secret('乙的私密意见') });
    const aRows = await sqlRows(w.guardian, w.schoolId, 'governance_feedback');
    assert.deepEqual(aRows.map(row => row.id), [a.id], 'SQL RLS shows a guardian only their own feedback');
    const bRows = await sqlRows(w.guardian2, w.schoolId, 'governance_feedback');
    assert.deepEqual(bRows.map(row => row.id), [b.id]);
    const teacherRows = await sqlRows(w.teacher2, w.schoolId, 'governance_feedback');
    assert.ok([a.id, b.id].every(id => teacherRows.some(row => row.id === id)), 'teachers see all school feedback through RLS');
    const bList = await get(w.guardian2, `${feedbackListPath(w.schoolId)}?proposalId=${view.id}`);
    assert.ok(!bList.items.some(item => item.id === a.id), 'feedback lists never widen visibility');
    const other = await world(ids.schoolB);
    denied(await http(`${feedbackListPath(other.schoolId)}?proposalId=${view.id}`, { session: other.teacher }), 404, [],
      'another school cannot read this feedback list');
    const scopedRows = await sqlRows(other.teacher, other.schoolId, 'governance_feedback');
    assert.deepEqual(scopedRows, [], 'cross-tenant feedback stays invisible even by SQL');
  });

  test('rule versions are append-only: history grows, a repeated version number conflicts', async () => {
    const w = await world();
    const ruleKey = `notice-${key()}`;
    const v1 = await post(w.teacher, rulesPath(w.schoolId), {
      ruleKey, versionNumber: 1, content: secret('第一版规则'), effectiveFrom: '2026-09-01T00:00:00+08:00' });
    assert.equal(v1.ruleKey, ruleKey);
    assert.equal(v1.versionNumber, 1);
    assert.equal(v1.createdBy, w.teacher.user.id);
    denied(await request(w.teacher, rulesPath(w.schoolId), {
      ruleKey, versionNumber: 1, content: secret('同名同号改写') , effectiveFrom: '2026-09-02T00:00:00+08:00' }), 409, [],
      'a repeated (ruleKey, versionNumber) is rejected, never overwritten');
    const v2 = await post(w.teacher, rulesPath(w.schoolId), {
      ruleKey, versionNumber: 2, content: secret('第二版规则'), effectiveFrom: '2026-10-01T00:00:00+08:00' });
    const history = await get(w.guardian, `${rulesPath(w.schoolId)}?ruleKey=${encodeURIComponent(ruleKey)}`);
    assert.deepEqual(history.items.map(item => item.versionNumber).sort(), [1, 2], 'members read the full version history');
    assert.ok(history.items.some(item => item.id === v1.id) && history.items.some(item => item.id === v2.id));
    denied(await request(w.guardian, rulesPath(w.schoolId), {
      ruleKey: `other-${key()}`, versionNumber: 1, content: secret('监护人发布的规则'), effectiveFrom: '2026-09-01T00:00:00+08:00' }), 404);
    await assert.rejects(scoped(w.teacher, w.schoolId, client =>
      client.query("UPDATE core.rule_versions SET content='改写' WHERE school_id=$1 AND id=$2", [w.schoolId, v1.id]), 'app'),
      error => ['42501', '55000'].includes(error.code), 'no runtime path rewrites published rules');
    await assert.rejects(scoped(w.teacher, w.schoolId, client =>
      client.query('DELETE FROM core.rule_versions'), 'app'), error => ['42501', '55000'].includes(error.code));
    const other = await world(ids.schoolB);
    const otherRules = await get(other.teacher, `${rulesPath(other.schoolId)}?ruleKey=${encodeURIComponent(ruleKey)}`);
    assert.deepEqual(otherRules.items, [], 'same rule key in another school is a separate history');
  });

  test('school scope and role/kind pairing gate every governance write', async () => {
    const w = await world(), other = await world(ids.schoolB);
    const { view } = await suggestion(w);
    denied(await http(proposalsPath(other.schoolId, view.id), { session: w.teacher }), 404);
    denied(await http(proposalsPath(w.schoolId, view.id), { session: other.teacher }), 404);
    denied(await request(other.teacher, `${proposalsPath(w.schoolId, view.id)}/close`, { expectedVersion: 1, minutes: secret('外校记录') }), 404);
    denied(await request(other.guardian, feedbackPath(w.schoolId, view.id), { text: secret('外校反馈') }), 404);
    denied(await request(w.guardian, proposalsPath(w.schoolId), { kind: 'agenda', title: secret('监护人的议题'), body: secret('说明') }), 404,
      [], 'guardians raise suggestions, not agenda items');
    denied(await request(w.teacher, proposalsPath(w.schoolId), { kind: 'suggestion', title: secret('教师建议'), body: secret('说明') }), 404,
      [], 'teachers publish agenda items; the suggestion channel belongs to guardians');
    const otherAgenda = await post(other.teacher, proposalsPath(other.schoolId),
      { kind: 'agenda', title: secret('他校议题'), body: secret('他校说明') });
    const list = await get(w.guardian, proposalsPath(w.schoolId));
    assert.ok(!list.items.some(item => item.id === otherAgenda.id));
  });

  test('idempotent replay and optimistic versions guard proposal and feedback writes', async () => {
    const w = await world();
    const createKey = key();
    const input = { kind: 'suggestion', title: secret('幂等建议'), body: secret('幂等正文') };
    const created = await post(w.guardian, proposalsPath(w.schoolId), input, createKey);
    assert.deepEqual(await post(w.guardian, proposalsPath(w.schoolId), input, createKey), created, 'same key replays identically');
    denied(await request(w.guardian, proposalsPath(w.schoolId), { ...input, body: secret('改写正文') }, { idempotencyKey: createKey }), 409);
    for (const idempotencyKey of [null, '', 'x'.repeat(129)]) {
      denied(await request(w.guardian, proposalsPath(w.schoolId), input, { idempotencyKey }), 400, [], 'malformed keys fail closed');
    }
    const feedbackKey = key();
    const feedbackInput = { text: secret('幂等反馈') };
    const first = await post(w.guardian, feedbackPath(w.schoolId, created.id), feedbackInput, feedbackKey);
    assert.deepEqual(await post(w.guardian, feedbackPath(w.schoolId, created.id), feedbackInput, feedbackKey), first);
    denied(await request(w.guardian, feedbackPath(w.schoolId, created.id), { text: secret('不同反馈') }, { idempotencyKey: feedbackKey }), 409);
    denied(await request(w.teacher, `${proposalsPath(w.schoolId, created.id)}/close`,
      { expectedVersion: 2, minutes: secret('过早记录') }), 409, [], 'stale versions conflict');
    const closeKey = key();
    const closeInput = { expectedVersion: 1, minutes: secret('议事记录') };
    const closed = await post(w.teacher, `${proposalsPath(w.schoolId, created.id)}/close`, closeInput, closeKey);
    assert.deepEqual(await post(w.teacher, `${proposalsPath(w.schoolId, created.id)}/close`, closeInput, closeKey), closed,
      'same key replays identically');
    const ruleKey = `rule-${key()}`;
    const rule = { ruleKey, versionNumber: 1, content: secret('规则正文'), effectiveFrom: '2026-11-01T00:00:00+08:00' };
    const ruleKeyIdem = key();
    const published = await post(w.teacher, rulesPath(w.schoolId), rule, ruleKeyIdem);
    assert.deepEqual(await post(w.teacher, rulesPath(w.schoolId), rule, ruleKeyIdem), published);
    denied(await request(w.teacher, rulesPath(w.schoolId), { ...rule, content: secret('不同正文') }, { idempotencyKey: ruleKeyIdem }), 409);
    const counts = (await database('admin').query(`SELECT
      (SELECT count(*)::int FROM core.audit_events WHERE aggregate_id=$1) AS proposal_audit,
      (SELECT count(*)::int FROM core.audit_events WHERE aggregate_id=$2) AS feedback_audit,
      (SELECT count(*)::int FROM core.audit_events WHERE aggregate_id=$3) AS rule_audit`,
      [created.id, first.id, published.id])).rows[0];
    assert.deepEqual(counts, { proposal_audit: 2, feedback_audit: 1, rule_audit: 1 }, 'replay writes no extra audit rows');
  });

  test('new tables FORCE RLS with composite tenant FKs and least-privilege grants', async () => {
    const w = await world();
    const { view } = await suggestion(w);
    await post(w.guardian, feedbackPath(w.schoolId, view.id), { text: secret('目录断言反馈') });
    const catalog = (await database('admin').query(`SELECT c.relname,c.relrowsecurity,c.relforcerowsecurity,
      has_table_privilege('stsf_worker',c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE') AS worker_any,
      has_table_privilege('stsf_app',c.oid,'UPDATE,DELETE,TRUNCATE') AS app_mutate,
      has_table_privilege('stsf_app',c.oid,'INSERT') AS app_insert
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='core' AND c.relname=ANY($1::text[])`, [newTables])).rows;
    assert.equal(catalog.length, newTables.length);
    for (const table of catalog) {
      assert.equal(table.relrowsecurity, true);
      assert.equal(table.relforcerowsecurity, true);
      assert.equal(table.worker_any, false, `${table.relname} is invisible to the worker`);
      assert.equal(table.app_mutate, false, `${table.relname} has no direct mutation grant`);
    }
    assert.equal(catalog.find(table => table.relname === 'governance_proposals').app_insert, false, 'proposal writes run only through the command');
    assert.equal(catalog.find(table => table.relname === 'governance_feedback').app_insert, true, 'feedback is a controlled INSERT');
    assert.equal(catalog.find(table => table.relname === 'rule_versions').app_insert, true, 'rule publishing is a controlled INSERT');
    const constraints = (await database('admin').query(`SELECT c.relname,con.conname,
      ARRAY_TO_STRING(ARRAY(SELECT a.attname FROM unnest(con.conkey) AS k(attnum) JOIN pg_attribute a ON a.attrelid=con.conrelid AND a.attnum=k.attnum ORDER BY k.attnum), ',') AS local_columns,
      ARRAY_TO_STRING(ARRAY(SELECT a.attname FROM unnest(con.confkey) AS k(attnum) JOIN pg_attribute a ON a.attrelid=con.conrelid AND a.attnum=k.attnum ORDER BY k.attnum), ',') AS referenced_columns
      FROM pg_constraint con JOIN pg_class c ON c.oid=con.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='core' AND c.relname=ANY($1::text[]) AND con.contype='f'`, [newTables])).rows;
    assert.ok(constraints.length >= 5);
    for (const fk of constraints) {
      assert.equal(fk.local_columns.split(',')[0], 'school_id', fk.conname);
      assert.equal(fk.referenced_columns.split(',')[0], 'school_id', fk.conname);
    }
    const functions = (await database('admin').query(`SELECT p.proname,p.prosecdef,p.proconfig,
      has_function_privilege('stsf_worker',p.oid,'EXECUTE') AS worker_execute,
      has_function_privilege('stsf_app',p.oid,'EXECUTE') AS app_execute
      FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
      WHERE n.nspname='core' AND p.proname IN
        ('governance_proposal_command','governance_emit','governance_proposal_context','governance_feedback_context')`)).rows;
    assert.equal(functions.length, 4);
    for (const fn of functions) {
      assert.equal(fn.worker_execute, false);
      assert.ok(fn.proconfig.some(value => /^search_path=pg_catalog,\s*core$/.test(value)));
    }
    for (const name of ['governance_proposal_command', 'governance_proposal_context', 'governance_feedback_context']) {
      const fn = functions.find(entry => entry.proname === name);
      assert.equal(fn.app_execute, true);
      assert.equal(fn.prosecdef, true);
    }
    assert.equal(functions.find(fn => fn.proname === 'governance_emit').app_execute, false, 'the emit helper stays private');
    await assert.rejects(scoped(w.guardian, w.schoolId, client => client.query(
      'SELECT core.governance_proposal_command($1,$2,$3,$4,$5::jsonb,$6,$7)',
      [w.schoolId, 'close', view.id, 1, JSON.stringify({ minutes: 'x' }), key(), 'governance.proposal_closed']), 'worker'),
      error => error.code === '42501', 'the worker cannot invoke the command');
    await assert.rejects(scoped(w.teacher, w.schoolId, client => client.query(
      "INSERT INTO core.governance_proposals(school_id,id,title,body,kind,proposer_id) VALUES ($1,$2,'直写','正文','suggestion',$3)",
      [w.schoolId, key(), w.teacher.user.id]), 'app'), error => error.code === '42501', 'no direct proposal-write bypass exists');
    await assert.rejects(scoped(w.teacher, w.schoolId, client => client.query(
      "INSERT INTO core.memberships(school_id,id,user_id,display_name,role) VALUES ($1,$2,$3,'越权','guardian')",
      [w.schoolId, key(), w.teacher.user.id]), 'app'), error => error.code === '42501');
  });

  test('audit, outbox and idempotency stay metadata-only: no title, body, minutes or feedback text', async () => {
    const w = await world();
    const title = secret('不应出现在事件里的标题');
    const body = secret('不应出现在事件里的正文');
    const minutes = secret('不应出现在事件里的议事记录');
    const feedbackText = secret('不应出现在事件里的反馈');
    const ruleContent = secret('不应出现在事件里的规则');
    const proposal = await post(w.guardian, proposalsPath(w.schoolId), { kind: 'suggestion', title, body });
    const feedback = await post(w.guardian, feedbackPath(w.schoolId, proposal.id), { text: feedbackText });
    const closed = await post(w.teacher, `${proposalsPath(w.schoolId, proposal.id)}/close`, { expectedVersion: 1, minutes });
    assert.equal(closed.state, 'closed');
    const rule = await post(w.teacher, rulesPath(w.schoolId), {
      ruleKey: `privacy-${key()}`, versionNumber: 1, content: ruleContent, effectiveFrom: '2026-11-01T00:00:00+08:00' });
    const effects = await metadata(w, [proposal.id, feedback.id, rule.id]);
    assert.ok(effects.audit_events.length >= 4);
    assert.ok(effects.outbox.length >= 4);
    for (const value of Object.values(effects).flat()) {
      const serialized = JSON.stringify(value);
      for (const text of [title, body, minutes, feedbackText, ruleContent]) {
        assert.ok(!serialized.includes(text), 'business text never travels through audit/outbox/idempotency');
      }
    }
    assert.ok(effects.outbox.every(event => event.payload && Object.keys(event.payload).length === 0), 'event payloads carry no business text');
  });
});