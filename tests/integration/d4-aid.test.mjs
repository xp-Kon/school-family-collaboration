import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { after, describe, test } from 'node:test';
import {
  ids, key, school, http, denied, get, post, database, scoped, quote,
  auditFailure, drain, closeResources,
} from './d3-helpers.mjs';

// Independent acceptance for FR-11 restricted aid and equitable support.
// All actors, classes, students and links below are NEW, in the runner's
// temporary cluster. Never repair D1-D3 seed relationships or touch a dev DB.
const applications = (s, id) => `${school(s)}/aid-applications${id ? `/${id}` : ''}`;
const newTables = ['aid_applications'];
const secret = label => `合成FR11-${label}-${key()}`;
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
      await client.query('INSERT INTO auth.accounts(id,actor_key,display_name) VALUES ($1,$2,$3)', [id, `fr11-${id}`, displayName]);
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
    // P1-4 scope: both teachers currently teach the applicant student's class.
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
const submit = async (w, guardian, overrides = {}) => {
  const body = {
    studentId: w.studentId, category: 'meal', summary: secret('申请营养餐费用支持'),
    checklist: [{ item: '在读情况', state: 'declared' }], ...overrides,
  };
  const result = await post(guardian, applications(w.schoolId), body);
  assert.ok(result.id, 'submission returns the new application id');
  // The submit response is metadata-only; the versioned view comes from the
  // same applicant's authorized read.
  return await get(guardian, applications(w.schoolId, result.id));
};

describe('D4 independent FR-11 aid and equitable support', { concurrency: false }, () => {
  after(closeResources);

  test('application lifecycle: applicant submission, review, supplement, approval and result notice', async () => {
    const w = await world();
    const summary = secret('申请本学期餐费支持');
    const details = secret('家庭近期收入下降的隐私说明');
    const materialNote = secret('已当面说明');
    const view = await submit(w, w.guardian, {
      summary, details,
      checklist: [{ item: '在读情况', state: 'declared' }, { item: '家庭情况说明', state: 'declared', note: materialNote }],
    });
    assert.equal(view.status, 'submitted');
    assert.equal(view.applicantId, w.guardian.user.id);
    assert.equal(view.details, details, 'the applicant reads their own family details');
    assert.equal(view.detailsVisible, true);
    assert.equal(view.checklist.length, 2);
    assert.equal(view.checklist[1].note, materialNote);
    assert.equal(view.canProcess, false);
    denied(await http(applications(w.schoolId, view.id), { session: w.guardian2 }), 404, [details],
      'a co-guardian cannot read another applicant application');
    const listed = await get(w.teacher, applications(w.schoolId));
    const item = listed.items.find(entry => entry.id === view.id);
    assert.ok(item, 'same-school teachers share the worklist');
    assert.equal(item.details, undefined, 'lists stay metadata-only');
    assert.equal(item.hasDetails, true, 'metadata flags that a family note exists without showing it');
    const reviewed = await post(w.teacher, `${applications(w.schoolId, view.id)}/review`,
      { expectedVersion: view.version, note: secret('开始审核') });
    assert.equal(reviewed.status, 'reviewing');
    assert.equal(reviewed.handledByName, w.teacher.user.displayName);
    const supplemented = await post(w.teacher2, `${applications(w.schoolId, view.id)}/supplement`,
      { expectedVersion: reviewed.version, note: secret('请补充家庭情况说明') });
    assert.equal(supplemented.status, 'needs_supplement');
    const applicantView = await get(w.guardian, applications(w.schoolId, view.id));
    assert.equal(applicantView.supplementNote, supplemented.supplementNote, 'the applicant sees the supplement request');
    assert.equal(applicantView.details, details);
    const previousHandlerView = await get(w.teacher, applications(w.schoolId, view.id));
    assert.equal(previousHandlerView.details, null, 'a teacher who is no longer the handler sees no family details');
    assert.equal(previousHandlerView.reviewNote, null);
    const resumed = await post(w.teacher, `${applications(w.schoolId, view.id)}/review`, { expectedVersion: supplemented.version });
    assert.equal(resumed.status, 'reviewing');
    const handlerView = await get(w.teacher, applications(w.schoolId, view.id));
    assert.equal(handlerView.details, details, 'the current handler sees the family details');
    const approved = await post(w.teacher, `${applications(w.schoolId, view.id)}/decide`,
      { expectedVersion: resumed.version, action: 'approve', reason: secret('按标准予以餐费支持') });
    assert.equal(approved.status, 'approved');
    assert.ok(approved.outcomeReason);
    assert.equal(approved.remedyChannel, null);
    const notified = await get(w.guardian, applications(w.schoolId, view.id));
    assert.equal(notified.status, 'approved');
    assert.equal(notified.outcomeReason, approved.outcomeReason, 'the result reason reaches the applicant');
    const other = await get(w.teacher2, applications(w.schoolId, view.id));
    assert.equal(other.details, null);
    assert.equal(other.supplementNote, null);
    assert.ok(other.outcomeReason, 'result metadata stays visible to same-school teachers');
    const effects = await metadata(w, view.id);
    assert.equal(effects.audit_events.length, 5, 'submitted + review start + supplement + review start + decision');
    assert.deepEqual(effects.outbox.map(event => event.event_type).sort(),
      ['aid.decided', 'aid.review_started', 'aid.review_started', 'aid.submitted', 'aid.supplement_required'].sort());
    for (const value of Object.values(effects).flat()) {
      const text = JSON.stringify(value);
      assert.ok(!text.includes(details), 'family details never travel through audit/outbox/idempotency');
      assert.ok(!text.includes(summary), 'the application summary never travels through metadata either');
    }
    await drain();
    const queued = (await database('admin').query('SELECT status FROM core.outbox WHERE aggregate_id=$1', [view.id])).rows;
    assert.equal(queued.length, 5);
    assert.ok(queued.every(event => event.status === 'completed'), 'worker acknowledges every declared aid event');
  });

  test('decline carries a reason and remedy channel; the applicant can appeal once and terminal states stay closed', async () => {
    const w = await world();
    const details = secret('家庭医疗支出的隐私说明');
    const view = await submit(w, w.guardian, {
      details,
      checklist: [{ item: '家庭收入证明', state: 'missing', note: secret('可后补') }, { item: '在读情况', state: 'declared' }],
    });
    const reviewed = await post(w.teacher, `${applications(w.schoolId, view.id)}/review`, { expectedVersion: view.version });
    denied(await request(w.teacher, `${applications(w.schoolId, view.id)}/decide`,
      { expectedVersion: reviewed.version, action: 'approve', reason: secret('同意') }), 409, [],
      'approval is impossible while a declared material is still missing');
    denied(await request(w.teacher, `${applications(w.schoolId, view.id)}/decide`,
      { expectedVersion: reviewed.version, action: 'decline', reason: secret('不符合标准'), remedy: '' }), 400, [],
      'an empty remedy channel is a request-shape error');
    denied(await request(w.teacher, `${applications(w.schoolId, view.id)}/decide`,
      { expectedVersion: reviewed.version, action: 'approve', reason: secret('同意'), remedy: secret('多余渠道') }), 400);
    denied(await request(w.teacher, `${applications(w.schoolId, view.id)}/decide`,
      { expectedVersion: reviewed.version, action: 'decline', reason: '' }), 400, [], 'a decision always needs a written reason');
    const declined = await post(w.teacher, `${applications(w.schoolId, view.id)}/decide`,
      { expectedVersion: reviewed.version, action: 'decline', reason: secret('材料不足以证明当前困难程度'), remedy: secret('可向校务公开邮箱提出复核') });
    assert.equal(declined.status, 'declined');
    assert.ok(declined.remedyChannel);
    const applicantView = await get(w.guardian, applications(w.schoolId, view.id));
    assert.equal(applicantView.outcomeReason, declined.outcomeReason);
    assert.equal(applicantView.remedyChannel, declined.remedyChannel);
    denied(await request(w.teacher, `${applications(w.schoolId, view.id)}/appeal`,
      { expectedVersion: declined.version, reason: secret('教师不能代替申诉') }), 404, [], 'only the applicant appeals');
    denied(await request(w.guardian2, `${applications(w.schoolId, view.id)}/appeal`,
      { expectedVersion: declined.version, reason: secret('其他监护人不能申诉') }), 404, [], 'another guardian stays walled off');
    const appealReason = secret('申请复核材料认定');
    const appealed = await post(w.guardian, `${applications(w.schoolId, view.id)}/appeal`,
      { expectedVersion: declined.version, reason: appealReason });
    assert.equal(appealed.status, 'appealed');
    assert.equal(appealed.supplementNote, appealReason);
    const afterAppeal = await get(w.guardian, applications(w.schoolId, view.id));
    assert.equal(afterAppeal.status, 'appealed');
    for (const path of ['/review', '/supplement', '/decide', '/appeal']) {
      const body = path === '/supplement' ? { expectedVersion: appealed.version, note: 'x' }
        : path === '/decide' ? { expectedVersion: appealed.version, action: 'decline', reason: 'x', remedy: 'y' }
        : path === '/appeal' ? { expectedVersion: appealed.version, reason: 'x' }
        : { expectedVersion: appealed.version };
      denied(await request(path === '/appeal' ? w.guardian : w.teacher, `${applications(w.schoolId, view.id)}${path}`, body),
        409, [], 'terminal states reject further writes');
    }
  });

  test('supplement response and appeal resolution close the loop; a resolved appeal stays final', async () => {
    const w = await world();
    const summary = secret('补正后的中性说明');
    const view = await submit(w, w.guardian, { checklist: [{ item: '在读情况', state: 'missing' }] });
    const reviewed = await post(w.teacher, `${applications(w.schoolId, view.id)}/review`, { expectedVersion: view.version });
    const supplemented = await post(w.teacher, `${applications(w.schoolId, view.id)}/supplement`,
      { expectedVersion: reviewed.version, note: secret('请补正在读情况') });
    const body = { expectedVersion: supplemented.version, summary, checklist: [{ item: '在读情况', state: 'declared' }] };
    denied(await request(w.guardian2, `${applications(w.schoolId, view.id)}/supplement-response`, body), 404, [summary],
      'a co-guardian cannot answer another application supplement');
    denied(await request(w.teacher, `${applications(w.schoolId, view.id)}/supplement-response`, body), 404, [],
      'teachers cannot answer a supplement on behalf of the applicant');
    const responded = await post(w.guardian, `${applications(w.schoolId, view.id)}/supplement-response`, body);
    assert.equal(responded.status, 'reviewing', 'a supplement response returns the application to review');
    assert.equal(responded.summary, summary);
    assert.equal(responded.checklist[0].state, 'declared');
    denied(await request(w.guardian, `${applications(w.schoolId, view.id)}/supplement-response`,
      { ...body, expectedVersion: responded.version }), 409, [],
    'supplement responses only apply while a request is pending');
    const approved = await post(w.teacher, `${applications(w.schoolId, view.id)}/decide`,
      { expectedVersion: responded.version, action: 'approve', reason: secret('补正后符合标准') });
    assert.equal(approved.status, 'approved');
    assert.equal(approved.appealResolvedAt, null);
    denied(await request(w.teacher, `${applications(w.schoolId, view.id)}/appeal-resolution`,
      { expectedVersion: approved.version, action: 'decline', reason: secret('维持原结论'), remedy: secret('救济渠道') }), 409, [],
    'only appealed applications accept an appeal resolution');
    const appealReason = secret('申请复核材料认定');
    const appealed = await post(w.guardian, `${applications(w.schoolId, view.id)}/appeal`,
      { expectedVersion: approved.version, reason: appealReason });
    assert.equal(appealed.status, 'appealed');
    assert.equal((await get(w.teacher, applications(w.schoolId, view.id))).canProcess, true,
      'the handling teacher receives the appeal work');
    denied(await request(w.teacher, `${applications(w.schoolId, view.id)}/appeal-resolution`,
      { expectedVersion: appealed.version, action: 'decline', reason: secret('维持原结论') }), 400, [],
    'a rejected appeal always carries a remedy channel');
    denied(await request(w.teacher, `${applications(w.schoolId, view.id)}/appeal-resolution`,
      { expectedVersion: appealed.version, action: 'approve', reason: secret('同意'), remedy: secret('多余渠道') }), 400);
    const resolutionReason = secret('复核后维持原结论');
    const remedy = secret('可向校务公开邮箱再次反映');
    const resolved = await post(w.teacher, `${applications(w.schoolId, view.id)}/appeal-resolution`,
      { expectedVersion: appealed.version, action: 'decline', reason: resolutionReason, remedy });
    assert.equal(resolved.status, 'declined');
    assert.ok(resolved.appealResolvedAt, 'the resolution timestamp is recorded');
    assert.equal(resolved.outcomeReason, resolutionReason);
    assert.equal(resolved.remedyChannel, remedy);
    denied(await request(w.guardian, `${applications(w.schoolId, view.id)}/appeal`,
      { expectedVersion: resolved.version, reason: secret('再次申诉') }), 409, [], 'a resolved appeal cannot be appealed again');
    const notified = await get(w.guardian, applications(w.schoolId, view.id));
    assert.equal(notified.status, 'declined');
    assert.equal(notified.appealResolvedAt, resolved.appealResolvedAt);
    const effects = await metadata(w, view.id);
    assert.deepEqual(effects.outbox.map(event => event.event_type).sort(),
      ['aid.appealed', 'aid.appeal_resolved', 'aid.decided', 'aid.review_started', 'aid.submitted',
        'aid.supplement_required', 'aid.supplement_submitted'].sort());
    for (const value of Object.values(effects).flat()) {
      assert.ok(!JSON.stringify(value).includes(summary), 'the updated summary never travels through metadata');
    }
  });

  test('family privacy: other teachers list the metadata but every family detail is trimmed to null', async () => {
    const w = await world();
    const details = secret('家庭突发变故的隐私说明');
    const view = await submit(w, w.guardian, { details, summary: secret('申请交通支持') });
    const plain = await submit(w, w.guardian, { summary: secret('申请学习材料支持') });
    await post(w.teacher, `${applications(w.schoolId, view.id)}/review`, { expectedVersion: view.version });
    denied(await http(applications(w.schoolId, view.id), { session: w.guardian2 }), 404, [details],
      'another guardian cannot read the application');
    const otherList = await get(w.teacher2, applications(w.schoolId));
    const otherItem = otherList.items.find(entry => entry.id === view.id);
    assert.ok(otherItem, 'non-handler teachers can see the worklist metadata');
    assert.equal(otherItem.details, undefined);
    assert.equal(otherItem.hasDetails, true);
    assert.ok(!('checklist' in otherItem) && !('reviewNote' in otherItem), 'list rows carry no notes or checklist');
    assert.equal(otherList.items.find(entry => entry.id === plain.id).hasDetails, false, 'a neutral application flags no family note');
    const otherView = await get(w.teacher2, applications(w.schoolId, view.id));
    assert.equal(otherView.details, null, 'a non-handler teacher always receives details=null');
    assert.equal(otherView.detailsVisible, true, 'the existence of a family note is still disclosed as metadata');
    const handlerView = await get(w.teacher, applications(w.schoolId, view.id));
    assert.equal(handlerView.details, details);
    const applicantView = await get(w.guardian, applications(w.schoolId, view.id));
    assert.equal(applicantView.details, details);
    const ownRows = await sqlRows(w.guardian, w.schoolId, 'aid_applications');
    assert.ok(ownRows.filter(row => row.applicant_id === w.guardian.user.id).length >= 1);
    assert.ok(ownRows.every(row => row.applicant_id === w.guardian.user.id), 'SQL RLS shows an applicant only their own applications');
    assert.deepEqual(await sqlRows(w.guardian2, w.schoolId, 'aid_applications'), [], 'a co-guardian sees no rows they did not apply for');
    const effects = await metadata(w, view.id);
    for (const value of Object.values(effects).flat()) {
      assert.ok(!JSON.stringify(value).includes(details), 'family details never appear in audit/outbox/idempotency rows');
    }
  });

  test('school scope gates lists, reads and every transition; cross-school ids stay invisible', async () => {
    const w = await world(), other = await world(ids.schoolB);
    const view = await submit(w, w.guardian, { details: secret('本校家庭说明') });
    const otherView = await submit(other, other.guardian, {});
    denied(await http(`${applications(other.schoolId, view.id)}`, { session: w.teacher }), 404, [],
      'a school A teacher cannot read school B applications');
    denied(await http(applications(other.schoolId), { session: w.teacher2 }), 404);
    denied(await http(`${applications(w.schoolId, otherView.id)}`, { session: w.guardian }), 404, [],
      'the id belongs to another school');
    for (const path of ['/review', '/supplement', '/decide', '/appeal']) {
      denied(await request(w.teacher, `${applications(other.schoolId, otherView.id)}${path}`,
        { expectedVersion: otherView.version }), 404, [], 'cross-school handlers get the uniform invisible result');
      denied(await request(other.teacher, `${applications(w.schoolId, view.id)}${path}`,
        { expectedVersion: view.version }), 404, [], 'school B teachers cannot act on school A applications');
    }
    const teacherList = await get(w.teacher2, applications(w.schoolId));
    assert.ok(teacherList.items.some(entry => entry.id === view.id));
    assert.ok(!teacherList.items.some(entry => entry.id === otherView.id), 'the other school application stays out of the list');
    const otherRows = await sqlRows(other.teacher, other.schoolId, 'aid_applications');
    assert.deepEqual(otherRows.map(row => row.id).filter(id => id === otherView.id), [otherView.id]);
    denied(await http(`${applications(w.schoolId, view.id)}`, { session: other.guardian }), 404);
  });

  test('idempotency and optimistic versions guard submission and every transition', async () => {
    const w = await world();
    const body = { studentId: w.studentId, category: 'transport', summary: secret('申请交通支持'),
      checklist: [{ item: '在读情况', state: 'declared' }] };
    const submitKey = key();
    const first = await post(w.guardian, applications(w.schoolId), body, submitKey);
    assert.deepEqual(await post(w.guardian, applications(w.schoolId), body, submitKey), first, 'same key replays identically');
    denied(await request(w.guardian, applications(w.schoolId), { ...body, summary: secret('不同申请') }, { idempotencyKey: submitKey }), 409);
    const view = await get(w.guardian, applications(w.schoolId, first.id));
    const reviewKey = key();
    const reviewed = await post(w.teacher, `${applications(w.schoolId, view.id)}/review`, { expectedVersion: view.version }, reviewKey);
    const effects = await metadata(w, view.id);
    assert.deepEqual(await post(w.teacher, `${applications(w.schoolId, view.id)}/review`, { expectedVersion: view.version }, reviewKey), reviewed);
    assert.deepEqual(await metadata(w, view.id), effects, 'replay writes nothing');
    denied(await request(w.teacher, `${applications(w.schoolId, view.id)}/review`,
      { expectedVersion: view.version, note: secret('不同备注') }, { idempotencyKey: reviewKey }), 409);
    denied(await request(w.teacher, `${applications(w.schoolId, view.id)}/supplement`,
      { expectedVersion: reviewed.version + 1, note: secret('过期版本') }), 409, [], 'stale versions conflict');
    denied(await request(w.teacher, `${applications(w.schoolId, view.id)}/supplement`,
      { expectedVersion: 0, note: 'x' }), 400);
    denied(await request(w.teacher, `${applications(w.schoolId, view.id)}/supplement`,
      { expectedVersion: '1', note: 'x' }), 400);
    for (const idempotencyKey of [null, '', 'x'.repeat(129)]) {
      denied(await request(w.teacher, `${applications(w.schoolId, view.id)}/supplement`,
        { expectedVersion: reviewed.version, note: 'x' }, { idempotencyKey }), 400, [], 'malformed keys fail closed');
    }
    assert.deepEqual(await metadata(w, view.id), effects, 'denials have zero side effects');
  });

  test('submission validates material minimalism: no attachments, bounded checklist, linked child only', async () => {
    const w = await world();
    const base = { studentId: w.studentId, category: 'materials', summary: secret('申请材料支持') };
    const rejected = [
      { ...base, checklist: [{ item: '家庭收入证明', state: 'declared', file: 'synthetic.pdf' }] },
      { ...base, checklist: Array.from({ length: 11 }, (_, index) => ({ item: `材料${index}`, state: 'declared' })) },
      { ...base, checklist: [{ item: '在读情况', state: 'declared' }, { item: '在读情况', state: 'missing' }] },
      { ...base, checklist: [{ item: '在读情况', state: 'declared', note: 'x'.repeat(201) }] },
      { ...base, checklist: [{ item: '在读情况', state: 'unknown' }] },
      { ...base, checklist: [] },
      { ...base, summary: 'x'.repeat(301), checklist: [{ item: '在读情况', state: 'declared' }] },
      { ...base, details: 'x'.repeat(1001), checklist: [{ item: '在读情况', state: 'declared' }] },
    ];
    for (const body of rejected) denied(await request(w.guardian, applications(w.schoolId), body), 400);
    denied(await request(w.teacher, applications(w.schoolId),
      { ...base, checklist: [{ item: '在读情况', state: 'declared' }] }), 404, [], 'only guardians submit');
    const other = await world(ids.schoolB);
    denied(await request(w.guardian, applications(w.schoolId),
      { ...base, studentId: other.studentId, checklist: [{ item: '在读情况', state: 'declared' }] }), 404, [],
    'a guardian only applies for their own linked child');
  });

  test('new table FORCE RLS, composite tenant FKs and a single definer command write path', async () => {
    const w = await world();
    const view = await submit(w, w.guardian, {});
    const catalog = (await database('admin').query(`SELECT c.relname,c.relrowsecurity,c.relforcerowsecurity,
      has_table_privilege('stsf_worker',c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE') AS worker_any,
      has_table_privilege('stsf_app',c.oid,'UPDATE,DELETE,TRUNCATE') AS app_mutate,
      has_table_privilege('stsf_app',c.oid,'INSERT') AS app_insert
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='core' AND c.relname=ANY($1::text[])`,
    [newTables])).rows;
    assert.equal(catalog.length, newTables.length);
    for (const table of catalog) {
      assert.equal(table.relrowsecurity, true);
      assert.equal(table.relforcerowsecurity, true);
      assert.equal(table.worker_any, false, `${table.relname} is fully invisible to the worker`);
      assert.equal(table.app_mutate, false, 'no direct mutation grant: the command is the single handler write path');
      assert.equal(table.app_insert, true, 'submission keeps the applicant INSERT path');
    }
    const constraints = (await database('admin').query(`SELECT c.relname,con.conname,
      ARRAY_TO_STRING(ARRAY(SELECT a.attname FROM unnest(con.conkey) AS k(attnum) JOIN pg_attribute a ON a.attrelid=con.conrelid AND a.attnum=k.attnum ORDER BY k.attnum), ',') AS local_columns,
      ARRAY_TO_STRING(ARRAY(SELECT a.attname FROM unnest(con.confkey) AS k(attnum) JOIN pg_attribute a ON a.attrelid=con.conrelid AND a.attnum=k.attnum ORDER BY k.attnum), ',') AS referenced_columns
      FROM pg_constraint con JOIN pg_class c ON c.oid=con.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='core' AND c.relname=ANY($1::text[]) AND con.contype='f'`, [newTables])).rows;
    assert.equal(constraints.length, 3, 'student, applicant and handler references');
    for (const fk of constraints) {
      assert.equal(fk.local_columns.split(',')[0], 'school_id', fk.conname);
      assert.equal(fk.referenced_columns.split(',')[0], 'school_id', fk.conname);
    }
    const functions = (await database('admin').query(`SELECT p.proname,p.prosecdef,p.proconfig,
      has_function_privilege('stsf_worker',p.oid,'EXECUTE') AS worker_execute,
      has_function_privilege('stsf_app',p.oid,'EXECUTE') AS app_execute
      FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
      WHERE n.nspname='core' AND p.proname IN ('aid_command','aid_emit','aid_application_context','aid_checklist_valid')`)).rows;
    assert.equal(functions.length, 4);
    for (const fn of functions) {
      assert.equal(fn.worker_execute, false);
      assert.ok(fn.proconfig.some(value => /^search_path=pg_catalog,\s*core$/.test(value)));
    }
    for (const name of ['aid_command', 'aid_application_context']) {
      const fn = functions.find(entry => entry.proname === name);
      assert.equal(fn.app_execute, true);
      assert.equal(fn.prosecdef, true, `${name} is definer-owned so RLS-hidden tenant rows are read safely`);
    }
    assert.equal(functions.find(fn => fn.proname === 'aid_emit').app_execute, false, 'the emit helper stays private');
    await assert.rejects(scoped(w.teacher, w.schoolId, client => client.query(
      'SELECT core.aid_command($1,$2,$3,$4,$5::jsonb,$6,$7)',
      [w.schoolId, 'start_review', view.id, 1, '{}', key(), 'aid.review_started']), 'worker'),
    error => error.code === '42501', 'the worker cannot invoke the command');
    await assert.rejects(scoped(w.teacher, w.schoolId, client => client.query(
      'UPDATE core.aid_applications SET status=$1 WHERE school_id=$2 AND id=$3', ['approved', w.schoolId, view.id]), 'app'),
    error => error.code === '42501', 'no direct table-write bypass exists');
    await assert.rejects(scoped(w.guardian2, w.schoolId, client => client.query(`INSERT INTO core.aid_applications
      (school_id,id,student_id,applicant_id,category,summary,checklist) VALUES ($1,$2,$3,$4,'meal',$5,'[{"item":"x","state":"declared"}]'::jsonb)`,
    [w.schoolId, key(), w.studentId, w.guardian.user.id, secret('冒名申请')]), 'app'),
    error => error.code === '42501', 'the INSERT policy rejects an applicant id that is not the actor');
  });

  test('audit faults roll back the whole transition including the version bump', async () => {
    const w = await world();
    const details = secret('家庭隐私说明');
    const view = await submit(w, w.guardian, { details });
    const before = await metadata(w, view.id);
    await auditFailure(w.schoolId, view.id, async () => {
      denied(await request(w.teacher, `${applications(w.schoolId, view.id)}/review`, { expectedVersion: view.version }), 500, [details]);
      const after = await get(w.guardian, applications(w.schoolId, view.id));
      assert.equal(after.status, 'submitted');
      assert.equal(after.version, view.version);
      assert.deepEqual(await metadata(w, view.id), before);
    });
    const reviewed = await post(w.teacher, `${applications(w.schoolId, view.id)}/review`, { expectedVersion: view.version });
    assert.equal(reviewed.version, view.version + 1);
    assert.equal(reviewed.status, 'reviewing');
  });
});