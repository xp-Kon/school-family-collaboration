import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { after, describe, test } from 'node:test';
import {
  ids, key, school, http, denied, get, post, database, scoped, quote,
  auditFailure, drain, closeResources,
} from './d3-helpers.mjs';

// Independent acceptance for the restricted student support plan (IN-03). All
// actors, classes, students and links below are NEW, in the runner's temporary
// cluster. Facts and interpretations stay separate; no score/label columns.
const plans = (s, id) => `${school(s)}/support-plans${id ? `/${id}` : ''}`;
const tables = ['support_plans', 'support_actions', 'support_observations', 'support_interpretations', 'support_reviews'];
const secret = label => `合成支持-${label}-${key()}`;
const at = (day, hour) => `2027-02-${String(day).padStart(2, '0')}T${String(hour).padStart(2, '0')}:00:00+08:00`;
const request = (session, path, body, extra = {}) => http(path, { session, method: 'POST', body, ...extra });
const planInput = (w, extra = {}) => ({ studentId: w.studentId, goal: secret('目标'), studentParticipation: secret('适龄参与说明'), ...extra });
const actionInput = (version, source, ownerId, extra = {}) => ({ expectedVersion: version, source, ownerId,
  description: secret(`行动-${source}`), reviewAt: at(20, 18), successCriterion: secret('成功判断依据'), ...extra });
const respondInput = (version, extra = {}) => ({ expectedVersion: version, decision: 'accept', note: secret('回应说明'), ...extra });
const observationInput = (version, verification = 'unverified', extra = {}) => ({ expectedVersion: version,
  text: secret('观察事实'), source: secret('观察来源'), occurredAt: at(15, 8), verification, ...extra });
const interpretationInput = (version, basisObservationIds, extra = {}) => ({ expectedVersion: version,
  text: secret('解释'), basis: secret('解释依据'), uncertainty: secret('不确定性说明'), basisObservationIds, ...extra });
const reviewInput = (version, outcome, extra = {}) => ({ expectedVersion: version, outcome, text: secret('复核结论'), ...extra });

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
    const classId = key(), otherClassId = key();
    for (const id of [classId, otherClassId]) await client.query('INSERT INTO core.classes(school_id,id,name) VALUES ($1,$2,$3)', [schoolId, id, secret('班级')]);
    const actors = [];
    async function actor(role) {
      const id = key(), displayName = secret(role), token = randomBytes(32).toString('hex');
      const csrfToken = createHmac('sha256', token).update('stsf:csrf:v1').digest('hex');
      await client.query('INSERT INTO auth.accounts(id,actor_key,display_name) VALUES ($1,$2,$3)', [id, `d4s-${id}`, displayName]);
      await client.query("INSERT INTO core.memberships(school_id,id,user_id,display_name,role,valid_from) VALUES ($1,$2,$2,$3,$4,now()-interval '1 day')", [schoolId, id, displayName, role]);
      await client.query("INSERT INTO auth.sessions(token_hash,account_id,csrf_hash,expires_at) VALUES ($1,$2,$3,now()+interval '2 hours')", [createHash('sha256').update(token).digest('hex'), id, createHash('sha256').update(csrfToken).digest('hex')]);
      const session = { user: { id, displayName }, csrfToken, cookie: `stsf_session=${token}` };
      actors.push(id);
      return session;
    }
    const host = await actor('teacher'), colleague = await actor('teacher'), far = await actor('teacher');
    for (const teacher of [host, colleague]) await client.query("INSERT INTO core.teaching_assignments(school_id,teacher_id,class_id,valid_from) VALUES ($1,$2,$3,now()-interval '1 day')", [schoolId, teacher.user.id, classId]);
    await client.query("INSERT INTO core.teaching_assignments(school_id,teacher_id,class_id,valid_from) VALUES ($1,$2,$3,now()-interval '1 day')", [schoolId, far.user.id, otherClassId]);
    const studentId = key();
    await client.query('INSERT INTO core.students(school_id,id,class_id,name) VALUES ($1,$2,$3,$4)', [schoolId, studentId, classId, secret('学生')]);
    const guardians = [];
    for (let i = 0; i < 2; i++) {
      const guardian = await actor('guardian');
      await client.query("INSERT INTO core.guardian_links(school_id,id,guardian_id,student_id,verified,valid_from) VALUES ($1,$2,$3,$4,true,now()-interval '1 day')", [schoolId, key(), guardian.user.id, studentId]);
      guardians.push(guardian);
    }
    const outsideStudent = key();
    await client.query('INSERT INTO core.students(school_id,id,class_id,name) VALUES ($1,$2,$3,$4)', [schoolId, outsideStudent, otherClassId, secret('外班学生')]);
    const guardianO = await actor('guardian');
    await client.query("INSERT INTO core.guardian_links(school_id,id,guardian_id,student_id,verified,valid_from) VALUES ($1,$2,$3,$4,true,now()-interval '1 day')", [schoolId, key(), guardianO.user.id, outsideStudent]);
    return { schoolId, classId, otherClassId, host, colleague, far, guardians, guardianO, studentId, outsideStudent, actorIds: actors };
  });
}
async function fixture() {
  const w = await world();
  return { ...w, plan: await post(w.host, plans(w.schoolId), planInput(w)) };
}
async function metadata(w, planId) {
  const result = {};
  for (const table of ['audit_events', 'outbox', 'idempotency_keys']) {
    const clause = table === 'idempotency_keys' ? 'actor_id=ANY($1::uuid[])' : 'aggregate_id=$1';
    result[table] = (await database('admin').query(`SELECT to_jsonb(t) AS row FROM core.${quote(table)} t WHERE ${clause} ORDER BY to_jsonb(t)::text`, [table === 'idempotency_keys' ? w.actorIds : planId])).rows.map(row => row.row);
  }
  return result;
}
async function write(w, actor, view, suffix, body) {
  const path = `${plans(w.schoolId, view.id)}/${suffix}`, idempotencyKey = key();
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
async function pageAll(actor, path, limit = 1) {
  const items = [], cursors = new Set();
  let cursor;
  do {
    const page = await get(actor, `${path}?limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    assert.ok(page.items.length <= limit);
    assert.ok(page.items.length > 0 || page.nextCursor === null, 'authorize before pagination; no empty pages hiding visible rows');
    items.push(...page.items);
    cursor = page.nextCursor;
    if (cursor) { assert.ok(!cursors.has(cursor), 'cursor must advance'); cursors.add(cursor); }
    assert.ok(cursors.size < 50, 'bounded traversal');
  } while (cursor);
  assert.equal(new Set(items.map(item => item.id)).size, items.length);
  return items;
}

describe('D4 restricted student support plans (IN-03)', { concurrency: false }, () => {
  after(closeResources);

  test('frozen policy; create is teacher+own-class gated and school/role scope precedes payload validation', async () => {
    const w = await world(), b = await world(ids.schoolB);
    const planB = await post(b.host, plans(b.schoolId), planInput(b));
    const policy = await get(w.host, `${school(w.schoolId)}/support-policy`);
    for (const [name, value] of Object.entries({ version: 'synthetic-support-v1', synthetic: true, timezone: 'Asia/Shanghai',
      maxActions: 50, maxObservations: 50, maxInterpretations: 50, maxReviews: 20,
      maxGoalLength: 500, maxTextLength: 1000, maxCriterionLength: 500, maxSourceLength: 500 })) assert.equal(policy[name], value);
    assert.deepEqual(policy.sources, ['school_duty', 'family_voluntary', 'student_initiated']);
    assert.deepEqual(policy.outcomes, ['no_improvement', 'insufficient_information', 'needs_adjustment', 'effective_completed']);
    assert.match(policy.notice, /不得标为家庭自愿/);
    assert.match(policy.notice, /风险标签/);
    denied(await http(`${school(ids.schoolB)}/support-policy`, { session: w.host }), 404);
    denied(await http(`${school(w.schoolId)}/support-policy`), 401);
    // Scope precedes validation: cross-school and guardian callers stay invisible
    // even with an invalid payload; visible callers get 400 for the same payload.
    for (const [session, body] of [[b.host, { studentId: 'junk' }], [w.guardians[0], { studentId: 'junk' }]]) {
      denied(await request(session, plans(w.schoolId), body), 404);
    }
    denied(await request(w.host, plans(w.schoolId), { studentId: 'junk' }), 400);
    denied(await request(w.host, plans(w.schoolId), planInput(w, { extraField: 'x' })), 400);
    denied(await request(w.host, plans(w.schoolId), planInput(w, { goal: '长'.repeat(501) })), 400);
    denied(await request(w.guardians[0], plans(w.schoolId), planInput(w)), 404);
    denied(await request(w.host, plans(w.schoolId), planInput(w, { studentId: w.outsideStudent })), 404);
    denied(await request(w.host, plans(ids.schoolB), planInput(w)), 404);
    const plan = await post(w.host, plans(w.schoolId), planInput(w));
    assert.equal(plan.status, 'active');
    assert.equal(plan.version, 1);
    assert.equal(plan.ownerId, w.host.user.id);
    assert.equal(plan.nextStep, 'continue_plan');
    assert.equal(plan.canPropose, true);
    assert.equal(plan.canReview, true);
    assert.equal(plan.historyTruncated, false);
    assert.deepEqual([...plan.guardians.map(row => row.id)].sort(), [w.guardians[0].user.id, w.guardians[1].user.id].sort());
    denied(await request(w.host, plans(w.schoolId), { ...planInput(w), followsPlanId: planB.id }), 404);
    const follow = await post(w.host, plans(w.schoolId), { ...planInput(w), followsPlanId: plan.id });
    assert.equal(follow.followsPlanId, plan.id);
    // Idempotency key format (400) is validated before object visibility (404).
    const reviewBody = reviewInput(plan.version, 'no_improvement');
    for (const session of [w.host, w.far]) denied(await http(`${plans(w.schoolId, plan.id)}/reviews`,
      { session, method: 'POST', body: reviewBody, idempotencyKey: 'bad key!' }), 400);
    denied(await http(`${plans(w.schoolId, plan.id)}/reviews`, { session: w.host, method: 'POST', body: reviewBody, idempotencyKey: null }), 400);
    // Visibility: same-class teachers and linked guardians only.
    for (const session of [w.host, w.colleague, w.guardians[0], w.guardians[1]]) assert.equal((await get(session, plans(w.schoolId, plan.id))).id, plan.id);
    for (const session of [w.far, w.guardianO, b.host]) denied(await http(plans(w.schoolId, plan.id), { session }), 404);
    denied(await http(plans(w.schoolId, 'not-a-uuid'), { session: w.host }), 400);
    denied(await http(plans(w.schoolId, plan.id)), 401);
    assert.deepEqual((await pageAll(w.guardians[0], plans(w.schoolId))).map(item => item.id).sort(), [plan.id, follow.id].sort());
    assert.deepEqual(await pageAll(w.far, plans(w.schoolId)), []);
    assert.deepEqual(await pageAll(w.guardianO, plans(w.schoolId)), []);
    denied(await http(`${school(w.schoolId)}/support-plans`, { session: b.host }), 404);
  });

  test('lifecycle: three action sources, owner-only responses, separated facts, full review outcome enum', async () => {
    const w = await fixture(), p = plans(w.schoolId, w.plan.id);
    let v = w.plan;
    v = await write(w, w.host, v, 'actions', actionInput(v.version, 'school_duty', w.host.user.id));
    const [duty] = v.actions;
    assert.equal(duty.ownerRole, 'teacher');
    assert.equal(duty.status, 'proposed');
    assert.equal((await get(w.host, p)).nextStep, 'confirm_own_action');
    const forGuardian = await get(w.guardians[0], p);
    assert.equal(forGuardian.nextStep, 'awaiting_responses');
    assert.equal(forGuardian.canReview, false);
    assert.deepEqual(forGuardian.guardians.map(row => row.id), [w.guardians[0].user.id], 'a guardian sees only their own link');
    v = await write(w, w.host, v, 'actions', actionInput(v.version, 'family_voluntary', w.guardians[0].user.id));
    v = await write(w, w.host, v, 'actions', actionInput(v.version, 'student_initiated', w.guardians[1].user.id, { studentVoice: secret('学生适龄表达') }));
    assert.ok(v.actions[2].studentVoice);
    // 学校职责不得转移给家庭：source/owner matrix is rejected on input.
    for (const input of [actionInput(v.version, 'school_duty', w.guardians[0].user.id),
      actionInput(v.version, 'school_duty', w.far.user.id),
      actionInput(v.version, 'family_voluntary', w.host.user.id),
      actionInput(v.version, 'family_voluntary', w.guardianO.user.id),
      actionInput(v.version, 'student_initiated', w.guardians[0].user.id),
      actionInput(v.version, 'school_duty', w.host.user.id, { studentVoice: secret('越位代述') })]) {
      denied(await request(w.host, `${p}/actions`, input), 400);
    }
    // 监护人只能提出由本人负责的行动（自我行动拒绝）。
    denied(await request(w.guardians[0], `${p}/actions`, actionInput(v.version, 'family_voluntary', w.guardians[1].user.id)), 404);
    denied(await request(w.guardians[0], `${p}/actions`, actionInput(v.version, 'school_duty', w.host.user.id)), 404);
    assert.equal((await get(w.host, p)).version, v.version, 'rejections never bump the version');
    // 并发冲突：同一 version 的两个写入恰好一胜一 409，无自动重试。
    const raceInput = observationInput(v.version), racePath = `${p}/observations`;
    const race = await Promise.all([key(), key()].map(idempotencyKey => request(w.host, racePath, raceInput, { idempotencyKey })));
    assert.equal(race.filter(result => result.status === 200).length, 1);
    for (const result of race.filter(result => result.status === 409)) denied(result, 409);
    assert.equal(race.filter(result => result.status === 409).length, 1);
    v = await get(w.host, p);
    assert.equal(v.observations.length, 1);
    v = await write(w, w.guardians[0], v, 'observations', observationInput(v.version));
    const observationId = v.observations[0].id;
    denied(await request(w.far, `${p}/observations`, observationInput(v.version)), 404);
    denied(await request(w.guardianO, `${p}/observations`, observationInput(v.version)), 404);
    denied(await request(w.host, `${p}/interpretations`, interpretationInput(v.version, [observationId, key()])), 404);
    denied(await request(w.host, `${p}/interpretations`, interpretationInput(v.version, Array.from({ length: 11 }, () => key()))), 400);
    v = await write(w, w.host, v, 'interpretations', interpretationInput(v.version, [observationId]));
    assert.deepEqual(v.interpretations[0].basisObservationIds, [observationId]);
    // 未确认行动由负责人本人接受或拒绝；非负责人一律不可见。
    const g1Action = v.actions.find(item => item.ownerId === w.guardians[0].user.id);
    assert.equal((await get(w.guardians[0], p)).actions.find(item => item.id === g1Action.id).canRespond, true);
    denied(await request(w.guardians[1], `${p}/actions/${g1Action.id}/respond`, respondInput(v.version)), 404);
    denied(await request(w.host, `${p}/actions/${g1Action.id}/respond`, respondInput(v.version)), 404);
    denied(await request(w.guardians[0], `${p}/actions/${key()}/respond`, respondInput(v.version)), 404);
    const acceptNote = secret('自愿承担');
    v = await write(w, w.guardians[0], v, `actions/${g1Action.id}/respond`, respondInput(v.version, { note: acceptNote }));
    const accepted = v.actions.find(item => item.id === g1Action.id);
    assert.equal(accepted.status, 'accepted');
    assert.equal(accepted.responseNote, acceptNote);
    assert.ok(accepted.respondedAt);
    const dutyAction = v.actions.find(item => item.source === 'school_duty');
    v = await write(w, w.host, v, `actions/${dutyAction.id}/respond`, { expectedVersion: v.version, decision: 'decline', note: '' });
    assert.equal(v.actions.find(item => item.id === dutyAction.id).status, 'declined');
    const g2Action = v.actions.find(item => item.ownerId === w.guardians[1].user.id);
    v = await write(w, w.guardians[1], v, `actions/${g2Action.id}/respond`, respondInput(v.version, { note: secret('知情确认') }));
    assert.equal((await get(w.host, p)).nextStep, 'continue_plan');
    // 复核仅限计划负责人；结论允许全部四条路径，非成功结论不关闭计划。
    for (const outcome of ['no_improvement', 'insufficient_information', 'needs_adjustment']) {
      v = await write(w, w.host, v, 'reviews', reviewInput(v.version, outcome));
      assert.equal((await get(w.host, p)).status, 'active', `${outcome} keeps the plan open`);
    }
    for (const session of [w.colleague, w.guardians[0]]) denied(await request(session, `${p}/reviews`, reviewInput(v.version, 'no_improvement')), 404);
    v = await write(w, w.host, v, 'reviews', reviewInput(v.version, 'effective_completed'));
    const closed = await get(w.guardians[0], p);
    assert.equal(closed.status, 'closed');
    assert.equal(closed.nextStep, 'closed');
    assert.equal(closed.canReview, false);
    denied(await request(w.host, `${p}/actions`, actionInput(v.version, 'school_duty', w.host.user.id)), 409);
    denied(await request(w.host, `${p}/reviews`, reviewInput(v.version, 'no_improvement')), 409);
    // 审计/outbox/幂等存储只含元数据。
    const effects = await metadata(w, v.id);
    const view = await get(w.host, p);
    const secrets = [view.goal, view.studentParticipation];
    for (const action of view.actions) secrets.push(action.description, action.successCriterion, action.studentVoice ?? '', action.responseNote ?? '');
    for (const row of [...view.observations, ...view.interpretations, ...view.reviews]) secrets.push(row.text, row.source ?? '', row.basis ?? '', row.uncertainty ?? '');
    for (const [table, data] of Object.entries(effects)) {
      for (const text of secrets) assert.ok(text === '' || !JSON.stringify(data).includes(text), `${table} must contain metadata only`);
      assert.ok(data.length > 0, `${table} positive control`);
    }
    assert.equal(effects.audit_events.length, v.version);
    assert.equal(effects.outbox.length, v.version);
    assert.deepEqual(effects.outbox.map(event => event.event_type).sort(), [
      'support.plan_created',
      ...Array(3).fill('support.action_proposed'), ...Array(3).fill('support.action_responded'),
      ...Array(2).fill('support.observation_added'), 'support.interpretation_added', ...Array(4).fill('support.reviewed'),
    ].sort());
    for (const event of effects.outbox) {
      assert.equal(event.aggregate_id, v.id);
      assert.deepEqual(event.payload, {}, 'no real notification payload is emitted');
    }
    for (const row of effects.idempotency_keys) assert.deepEqual(Object.keys(row.result), ['id'], 'idempotency stores the id only');
    const noticesBefore = (await database('admin').query('SELECT count(*)::int AS n FROM core.notifications')).rows[0].n;
    await drain();
    const events = (await database('admin').query('SELECT id,status FROM core.outbox WHERE aggregate_id=$1', [v.id])).rows;
    assert.equal(events.length, v.version);
    assert.ok(events.every(event => event.status === 'completed'));
    assert.equal((await database('admin').query('SELECT count(*)::int AS n FROM core.inbox WHERE event_id=ANY($1::uuid[])', [events.map(event => event.id)])).rows[0].n, events.length);
    assert.equal((await database('admin').query('SELECT count(*)::int AS n FROM core.notifications')).rows[0].n, noticesBefore);
  });

  test('new tables FORCE RLS, composite tenant FKs, and Worker has neither body privileges nor a command bypass', async () => {
    const w = await fixture(), b = await world(ids.schoolB);
    const catalog = (await database('admin').query(`SELECT c.relname,c.relrowsecurity,c.relforcerowsecurity,
      has_table_privilege('stsf_worker',c.oid,'SELECT') AS worker_select,
      has_table_privilege('stsf_worker',c.oid,'INSERT,UPDATE,DELETE,TRUNCATE') AS worker_write,
      has_table_privilege('stsf_app',c.oid,'INSERT,UPDATE,DELETE,TRUNCATE') AS app_write
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='core' AND c.relname=ANY($1::text[])`, [tables])).rows;
    assert.equal(catalog.length, 5);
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
    assert.ok(constraints.length >= 12);
    for (const fk of constraints) {
      const localColumns = fk.local_columns.split(','), referencedColumns = fk.referenced_columns.split(',');
      assert.equal(localColumns[0], 'school_id', fk.conname);
      assert.equal(referencedColumns[0], 'school_id', fk.conname);
      assert.ok(localColumns.length >= 2, fk.conname);
    }
    const functions = (await database('admin').query(`SELECT p.proname,p.prosecdef,p.proconfig,
      has_function_privilege('stsf_worker',p.oid,'EXECUTE') AS worker_execute,
      has_function_privilege('stsf_app',p.oid,'EXECUTE') AS app_execute
      FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
      WHERE n.nspname='core' AND p.proname IN ('support_command','support_emit','support_time','visible_support_plan','support_plan_context')`)).rows;
    assert.equal(functions.length, 5);
    for (const fn of functions) {
      assert.equal(fn.worker_execute, false);
      assert.ok(fn.proconfig.some(value => /^search_path=pg_catalog,\s*core$/.test(value)));
      if (['support_emit', 'support_time', 'visible_support_plan'].includes(fn.proname)) assert.equal(fn.app_execute, false, fn.proname);
      if (fn.proname === 'support_command') { assert.equal(fn.app_execute, true); assert.equal(fn.prosecdef, true); }
      if (fn.proname === 'support_plan_context') assert.equal(fn.app_execute, true);
    }
    // Real composite tenant FK failures, not API projections.
    const attempts = [
      ['INSERT INTO core.support_plans(school_id,id,student_id,owner_id,goal,student_participation) VALUES ($1,$2,$3,$4,$5,$6)',
        [b.schoolId, key(), w.studentId, b.host.user.id, '合成跨校FK', '合成跨校FK']],
      ['INSERT INTO core.support_actions(school_id,id,plan_id,source,description,owner_id,review_at,success_criterion,proposed_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)',
        [b.schoolId, key(), w.plan.id, 'school_duty', '合成跨校FK', b.host.user.id, at(20, 18), '合成跨校FK', b.host.user.id]],
      ['INSERT INTO core.support_observations(school_id,id,plan_id,text,source,occurred_at,recorded_by) VALUES ($1,$2,$3,$4,$5,$6,$7)',
        [b.schoolId, key(), w.plan.id, '合成跨校FK', '合成跨校FK', at(15, 8), b.host.user.id]],
      ['INSERT INTO core.support_interpretations(school_id,id,plan_id,text,author_id,basis,uncertainty) VALUES ($1,$2,$3,$4,$5,$6,$7)',
        [b.schoolId, key(), w.plan.id, '合成跨校FK', b.host.user.id, '合成跨校FK', '合成跨校FK']],
      ['INSERT INTO core.support_reviews(school_id,id,plan_id,outcome,text,reviewer_id) VALUES ($1,$2,$3,$4,$5,$6)',
        [b.schoolId, key(), w.plan.id, 'no_improvement', '合成跨校FK', b.host.user.id]],
    ];
    for (const [sql, values] of attempts) await assert.rejects(scoped(b.host, b.schoolId, client => client.query(sql, values), 'admin'), error => error.code === '23503');
    await assert.rejects(scoped(w.host, w.schoolId, client => client.query(
      'SELECT core.support_command($1,$2,$3,$4,$5::jsonb,$6,$7)',
      [w.schoolId, 'observe', w.plan.id, w.plan.version, JSON.stringify({}), key(), 'support.observation_added']), 'worker'), error => error.code === '42501');
  });

  test('audit failure rolls back business, outbox and key atomically', async () => {
    const w = await fixture();
    const before = await metadata(w, w.plan.id);
    const input = observationInput(w.plan.version);
    await auditFailure(w.schoolId, w.plan.id, async () => {
      denied(await request(w.host, `${plans(w.schoolId, w.plan.id)}/observations`, input), 500);
      assert.equal((await get(w.host, plans(w.schoolId, w.plan.id))).version, w.plan.version);
    });
    assert.deepEqual(await metadata(w, w.plan.id), before);
    const written = await post(w.host, `${plans(w.schoolId, w.plan.id)}/observations`, input, key());
    assert.equal(written.version, w.plan.version + 1);
    assert.equal(written.observations.length, 1);
  });
});
