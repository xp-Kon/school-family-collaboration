import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { after, describe, test } from 'node:test';
import {
  ids, key, school, http, status, denied, get, post, database, scoped, quote,
  auditFailure, drain, closeResources,
} from './d3-helpers.mjs';

// Independent acceptance for UC-05 relationship changes and work handover.
// All actors, classes, students and links below are NEW, in the runner's
// temporary cluster. Never repair D1-D3 seed relationships or touch a dev DB.
const changesPath = (s, id) => `${school(s)}/relationship-changes${id ? `/${id}` : ''}`;
const itemsPath = (s, id) => `${school(s)}/work-items${id ? `/${id}` : ''}`;
const sha = value => createHash('sha256').update(value).digest('hex');
const newTables = ['relationship_changes', 'enrollment_periods', 'work_items', 'work_item_transfers'];
const secret = label => `合成UC05-${label}-${key()}`;
const pastEffective = () => new Date(Date.now() - 1000).toISOString();
const futureEffective = () => new Date(Date.now() + 3600_000).toISOString();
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
    const classId = key(), otherClassId = key();
    for (const [id, name] of [[classId, secret('原班级')], [otherClassId, secret('目标班级')]]) {
      await client.query('INSERT INTO core.classes(school_id,id,name) VALUES ($1,$2,$3)', [schoolId, id, name]);
    }
    const actors = [];
    async function actor(role) {
      const id = key(), displayName = secret(role), token = randomBytes(32).toString('hex');
      const csrfToken = createHmac('sha256', token).update('stsf:csrf:v1').digest('hex');
      await client.query('INSERT INTO auth.accounts(id,actor_key,display_name) VALUES ($1,$2,$3)', [id, `uc05-${id}`, displayName]);
      await client.query("INSERT INTO core.memberships(school_id,id,user_id,display_name,role,valid_from) VALUES ($1,$2,$2,$3,$4,now()-interval '1 day')", [schoolId, id, displayName, role]);
      await client.query("INSERT INTO auth.sessions(token_hash,account_id,csrf_hash,expires_at) VALUES ($1,$2,$3,now()+interval '2 hours')", [sha(token), id, sha(csrfToken)]);
      const session = { user: { id, displayName }, csrfToken, cookie: `stsf_session=${token}`, tokenHash: sha(token) };
      actors.push(id);
      return session;
    }
    const authorizer = await actor('teacher');
    const takeover = await actor('teacher');
    const subject = await actor('teacher');
    // authorizer keeps the current class, takeover keeps the transfer target,
    // and the subject currently substitutes in the authorizer's class: the
    // departure/substitute_end slices below hand over that class's items.
    for (const [teacher, classId_] of [[authorizer, classId], [takeover, otherClassId], [subject, classId]]) {
      await client.query("INSERT INTO core.teaching_assignments(school_id,teacher_id,class_id,valid_from) VALUES ($1,$2,$3,now()-interval '1 day')", [schoolId, teacher.user.id, classId_]);
    }
    const guardian = await actor('guardian');
    // Two distinct students intentionally share one display name; business
    // identity is the internal student id only (同名学生按内部 ID 区分).
    const sharedName = secret('同名学生');
    const studentId = key(), twinId = key();
    for (const id of [studentId, twinId]) {
      await client.query('INSERT INTO core.students(school_id,id,class_id,name) VALUES ($1,$2,$3,$4)', [schoolId, id, classId, sharedName]);
    }
    await client.query("INSERT INTO core.guardian_links(school_id,id,guardian_id,student_id,verified,valid_from) VALUES ($1,$2,$3,$4,true,now()-interval '1 day')", [schoolId, key(), guardian.user.id, studentId]);
    return { schoolId, classId, otherClassId, authorizer, takeover, subject, guardian, studentId, twinId, sharedName, actorIds: actors };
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
async function item(w, owner, classId, extra = {}) {
  return post(owner, itemsPath(w.schoolId), { title: secret('未关闭事项'), classId, nextAction: '合成下一步：确认跟进人。', ...extra });
}
function departureInput(w, extra = {}) {
  return { changeType: 'teacher_departure', subjectMemberId: w.subject.user.id, expectedVersion: 1, effectiveAt: pastEffective(), basis: secret('经校内审核的离职依据'), ...extra };
}
const createChange = (w, input, actor = w.authorizer) => post(actor, changesPath(w.schoolId), input);
async function createDeparture(w, extra = {}, actor = w.authorizer) {
  const view = await createChange(w, departureInput(w, extra), actor);
  assert.equal(view.status, 'pending');
  assert.equal(view.version, 1);
  assert.equal(view.handoverStatus, 'none');
  return view;
}
async function applyChange(w, view, actor = w.authorizer, expected = view.version) {
  const result = await post(actor, `${changesPath(w.schoolId, view.id)}/apply`, { expectedVersion: expected });
  assert.equal(result.id, view.id);
  assert.equal(result.version, view.version + 1);
  assert.equal(result.status, 'effective');
  return result;
}
async function visibleStudent(actor, studentId) {
  const rows = await scoped(actor, ids.schoolA, client => client.query('SELECT id FROM core.students WHERE school_id=$1 AND id=$2', [ids.schoolA, studentId]));
  return rows.rows.length > 0;
}

describe('D4 independent UC-05 relationship change and handover', { concurrency: false }, () => {
  after(closeResources);

  test('frozen synthetic policy stays teacher-only; guardians get one consistent invisible result (regression: policy endpoint no longer 500/400)', async () => {
    const w = await world();
    const policy = await get(w.authorizer, `${school(w.schoolId)}/relationship-change-policy`);
    for (const [name, value] of Object.entries({ version: 'synthetic-relationship-change-v1', synthetic: true, timezone: 'Asia/Shanghai', maxBasisLength: 500, maxTitleLength: 200, maxNextActionLength: 200 })) assert.equal(policy[name], value);
    assert.match(policy.notice, /变更依据/);
    assert.deepEqual(policy.changeTypes.map(item => item.type), ['class_transfer', 'substitute_end', 'guardianship_change', 'teacher_departure']);
    assert.deepEqual(policy.handoverStatusLabels, { none: '无需交接', blocked: '交接阻塞', assigned: '已指定临时接管', completed: '正式交接完成' });
    assert.ok(policy.members.some(member => member.id === w.subject.user.id), 'directory lists current teachers only');
    assert.ok(!policy.members.some(member => member.id === w.guardian.user.id));
    denied(await http(`${school(w.schoolId)}/relationship-change-policy`, { session: w.guardian }), 404);
    denied(await http(`${school(ids.schoolB)}/relationship-change-policy`, { session: w.authorizer }), 404);
    denied(await http(`${school(w.schoolId)}/relationship-change-policy`), 401);
  });

  test('pre-submit preview shows affected classes, visible open work items and scope counts without any notice/case body', async () => {
    const w = await world();
    const mine = await item(w, w.subject, w.classId);
    const elsewhere = await item(w, w.takeover, w.otherClassId);
    const previewQuery = `changeType=teacher_departure&subjectMemberId=${w.subject.user.id}`;
    const preview = await get(w.authorizer, `${changesPath(w.schoolId)}/preview?${previewQuery}`);
    assert.equal(preview.changeType, 'teacher_departure');
    assert.equal(preview.subjectMemberId, w.subject.user.id);
    assert.equal(preview.restrictedContentIncluded, false);
    assert.match(preview.note, /正文/);
    assert.equal(preview.targetVersion, 1, 'preview carries the optimistic-lock version of the underlying membership');
    assert.ok(preview.affectedClasses.some(entry => entry.classId === w.classId && entry.openWorkItems >= 1));
    assert.deepEqual(preview.participationScope.filter(entry => entry.label === '名下未关闭事项数'), [{ label: '名下未关闭事项数', count: 1 }],
      'subject owns exactly one item; the takeover item is a different owner');
    assert.ok(!JSON.stringify(preview).includes(elsewhere.title), 'items outside the caller authorization are never previewed');
    assert.equal(preview.subjectOpenWorkItems.length, 1);
    assert.equal(preview.subjectOpenWorkItems[0].title, mine.title);
    denied(await http(`${changesPath(w.schoolId)}/preview?${previewQuery}`, { session: w.guardian }), 404);
    for (const bad of [`changeType=teacher_departure&subjectMemberId=${w.authorizer.user.id}`,
      `changeType=substitute_end&subjectMemberId=${w.subject.user.id}`,
      `changeType=class_transfer&studentId=${w.studentId}`,
      `changeType=unknown&subjectMemberId=${w.subject.user.id}`]) {
      denied(await http(`${changesPath(w.schoolId)}/preview?${bad}`, { session: w.authorizer }), 400);
    }
    denied(await http(`${school(ids.schoolB)}/preview`.replace('/preview', '/relationship-changes/preview'), { session: w.authorizer }), 404);
  });

  test('class transfer: submit requires the previewed version, moves the named student only, and rewrites authorization at the half-open boundary (同名学生按内部 ID 区分)', async () => {
    const w = await world();
    const input = { changeType: 'class_transfer', studentId: w.studentId, targetClassId: w.otherClassId, expectedVersion: 1, effectiveAt: pastEffective(), basis: secret('家庭转班申请已审核') };
    // stale underlying version must conflict before any side effect
    await adminWork(w.schoolId, client => client.query('UPDATE core.students SET version=version+1 WHERE school_id=$1 AND id=$2', [w.schoolId, w.studentId]));
    const effects = await metadata(w, w.studentId);
    denied(await request(w.authorizer, changesPath(w.schoolId), input), 409);
    assert.deepEqual(await metadata(w, w.studentId), effects, 'rejected creation has zero side effects');
    // preview returns the fresh version; twin student keeps its own version
    const preview = await get(w.authorizer, `${changesPath(w.schoolId)}/preview?changeType=class_transfer&studentId=${w.studentId}&targetClassId=${w.otherClassId}`);
    assert.equal(preview.targetVersion, 2);
    const fresh = { ...input, expectedVersion: preview.targetVersion };
    const created = await createChange(w, fresh);
    assert.equal(created.studentId, w.studentId);
    assert.equal(created.studentName, w.sharedName);
    assert.equal(created.handoverStatus, 'none', 'a class transfer has no departing work-item owner');
    // before the effective instant nothing has moved; a future effectiveAt cannot be applied
    assert.ok(await visibleStudent(w.takeover, w.studentId) === false, 'target-class teacher has no access before transfer');
    const future = await createChange(w, { ...fresh, expectedVersion: 3, effectiveAt: futureEffective() });
    denied(await request(w.authorizer, `${changesPath(w.schoolId, future.id)}/apply`, { expectedVersion: future.version }), 409);
    const applied = await applyChange(w, created);
    assert.equal(applied.sourceClassId, w.classId, 'source class recorded at application time');
    assert.ok(await visibleStudent(w.takeover, w.studentId), 'new authorization: target-class teacher sees the student');
    assert.ok(await visibleStudent(w.authorizer, w.studentId) === false, 'old-class teacher loses the revoked access');
    assert.ok(await visibleStudent(w.takeover, w.twinId) === false, 'the same-named twin stays bound to its own internal id');
    const periods = (await scoped(w.authorizer, w.schoolId, client => client.query(
      'SELECT class_id,valid_from,valid_to,state FROM core.enrollment_periods WHERE school_id=$1 AND student_id=$2 ORDER BY valid_from', [w.schoolId, w.studentId]))).rows;
    assert.equal(periods.length, 1);
    assert.equal(periods[0].class_id, w.otherClassId);
    assert.equal(periods[0].state, 'active');
    assert.equal(new Date(periods[0].valid_from).toISOString(), new Date(created.effectiveAt).toISOString(), 'period starts exactly at effectiveAt');
    // transfer back with the takeover as authorizer: two half-open periods chain on the same instant
    const backPreview = await get(w.takeover, `${changesPath(w.schoolId)}/preview?changeType=class_transfer&studentId=${w.studentId}&targetClassId=${w.classId}`);
    const back = await createChange(w, { changeType: 'class_transfer', studentId: w.studentId, targetClassId: w.classId, expectedVersion: backPreview.targetVersion, effectiveAt: pastEffective(), basis: secret('转回原班级已审核') }, w.takeover);
    await applyChange(w, back, w.takeover);
    const chained = (await scoped(w.authorizer, w.schoolId, client => client.query(
      'SELECT class_id,valid_from,valid_to,state FROM core.enrollment_periods WHERE school_id=$1 AND student_id=$2 ORDER BY valid_from', [w.schoolId, w.studentId]))).rows;
    assert.equal(chained.length, 2);
    assert.equal(chained[0].state, 'ended');
    assert.equal(chained[1].state, 'active');
    assert.equal(new Date(chained[0].valid_to).toISOString(), new Date(back.effectiveAt).toISOString(), 'ended period is half-open [from, to)');
    assert.ok(new Date(chained[0].valid_to) > new Date(chained[0].valid_from));
    assert.ok(await visibleStudent(w.authorizer, w.studentId), 'student is back under the original teacher');
  });

  test('subject-null guard (regression): a class transfer never accepts handover assignment on any path', async () => {
    const w = await world();
    const created = await createChange(w, { changeType: 'class_transfer', studentId: w.studentId, targetClassId: w.otherClassId, expectedVersion: 1, effectiveAt: pastEffective(), basis: secret('转班') });
    assert.equal(created.canAssignHandover, false);
    for (const actor of [w.authorizer, w.takeover, w.subject]) {
      denied(await request(actor, `${changesPath(w.schoolId, created.id)}/handover-assign`, { expectedVersion: created.version, memberId: w.takeover.user.id }), 404);
    }
    const applied = await applyChange(w, created);
    assert.equal(applied.handoverStatus, 'none');
    assert.equal(applied.handoverMemberId, null);
    denied(await request(w.authorizer, `${changesPath(w.schoolId, created.id)}/handover-assign`, { expectedVersion: applied.version, memberId: w.takeover.user.id }), 404);
  });

  test('departure without takeover: handover stays visibly blocked, items keep their owner and the revoked subject loses access (regression: blocked state)', async () => {
    const w = await world();
    const kept = await item(w, w.subject, w.classId);
    const before = await get(w.subject, itemsPath(w.schoolId));
    assert.ok(before.items.some(entry => entry.id === kept.id), 'subject still authorizes its items before effectiveness');
    const view = await createDeparture(w);
    const effects = await metadata(w, view.id);
    assert.equal(view.canApply, true);
    const applied = await applyChange(w, view);
    assert.equal(applied.handoverStatus, 'blocked', 'no takeover: blocked state is visible, never silently ownerless');
    assert.equal(applied.handoverMemberId, null);
    const stored = (await scoped(w.authorizer, w.schoolId, client => client.query('SELECT owner_id,state FROM core.work_items WHERE school_id=$1 AND id=$2', [w.schoolId, kept.id]))).rows[0];
    assert.equal(stored.owner_id, w.subject.user.id, 'blocked handover keeps the original owner');
    assert.equal(stored.state, 'open');
    denied(await http(changesPath(w.schoolId, view.id), { session: w.subject }), 404, [view.basis], 'revoked subject no longer sees the change');
    denied(await http(itemsPath(w.schoolId), { session: w.subject }), 404, [], 'revoked subject loses the work-item list too');
    const afterLists = await scoped(w.subject, w.schoolId, client => client.query('SELECT id FROM core.work_items WHERE school_id=$1', [w.schoolId]));
    assert.deepEqual(afterLists.rows, [], 'revoked subject loses item access in SQL too');
    // the takeover assignment moves the open items, then the takeover member completes the handover
    const assigned = await post(w.authorizer, `${changesPath(w.schoolId, view.id)}/handover-assign`, { expectedVersion: applied.version, memberId: w.takeover.user.id });
    assert.equal(assigned.handoverStatus, 'assigned');
    assert.equal(assigned.handoverMemberId, w.takeover.user.id);
    assert.equal(assigned.transferredItems, 1);
    const moved = (await scoped(w.authorizer, w.schoolId, client => client.query('SELECT owner_id FROM core.work_items WHERE school_id=$1 AND id=$2', [w.schoolId, kept.id]))).rows[0];
    assert.equal(moved.owner_id, w.takeover.user.id, 'open item moved to the interim takeover');
    assert.equal((await get(w.takeover, itemsPath(w.schoolId))).items.some(entry => entry.id === kept.id), true, 'takeover authorizes the moved item');
    denied(await request(w.authorizer, `${changesPath(w.schoolId, view.id)}/handover-assign`, { expectedVersion: assigned.version, memberId: w.takeover.user.id }), 409);
    denied(await request(w.subject, `${changesPath(w.schoolId, view.id)}/handover-complete`, { expectedVersion: assigned.version, note: 'x' }), 404);
    const completed = await post(w.takeover, `${changesPath(w.schoolId, view.id)}/handover-complete`, { expectedVersion: assigned.version, note: secret('已完成事项接收') });
    assert.equal(completed.handoverStatus, 'completed');
    assert.ok(completed.handoverCompletedAt);
    denied(await request(w.takeover, `${changesPath(w.schoolId, view.id)}/handover-complete`, { expectedVersion: completed.version, note: 'x' }), 409);
    assert.deepEqual(await metadata(w, view.id).then(data => data.audit_events.length), effects.audit_events.length + 3,
      'each authorized transition wrote exactly one more metadata event');
  });

  test('departure with takeover assigned before effectiveness transfers items exactly once and revokes old sessions, replay and SQL access', async () => {
    const w = await world();
    // The departing subject owns open items across two still-valid classes.
    await adminWork(w.schoolId, client => client.query("INSERT INTO core.teaching_assignments(school_id,teacher_id,class_id,valid_from) VALUES ($1,$2,$3,now()-interval '1 day')", [w.schoolId, w.subject.user.id, w.otherClassId]));
    const first = await item(w, w.subject, w.classId);
    const second = await item(w, w.subject, w.otherClassId);
    const view = await createDeparture(w);
    const assigned = await post(w.authorizer, `${changesPath(w.schoolId, view.id)}/handover-assign`, { expectedVersion: view.version, memberId: w.takeover.user.id });
    assert.equal(assigned.handoverStatus, 'none', 'assignment on a pending change only records the takeover');
    const replayKey = key();
    const applyBody = { expectedVersion: view.version };
    const applied = await post(w.authorizer, `${changesPath(w.schoolId, view.id)}/apply`, applyBody, replayKey);
    assert.equal(applied.handoverStatus, 'assigned');
    assert.equal(applied.transferredItems, 2, 'departure hands over every open item of the subject');
    // The interim takeover authorizes both moved items through RLS: one by
    // ownership, one by teaching the still-assigned target class.
    const owners = (await scoped(w.takeover, w.schoolId, client => client.query('SELECT id,owner_id FROM core.work_items WHERE school_id=$1 AND id=ANY($2::uuid[])', [w.schoolId, [first.id, second.id]]))).rows;
    assert.deepEqual(owners.map(row => row.owner_id).sort(), [w.takeover.user.id, w.takeover.user.id]);
    const transfers = (await scoped(w.authorizer, w.schoolId, client => client.query('SELECT from_owner,to_owner FROM core.work_item_transfers WHERE school_id=$1 AND change_id=$2', [w.schoolId, view.id]))).rows;
    assert.equal(transfers.length, 2);
    assert.ok(transfers.every(row => row.from_owner === w.subject.user.id && row.to_owner === w.takeover.user.id));
    // 旧会话撤权：subject 的列表、详情、SQL 与幂等重放一致不可见
    denied(await http(changesPath(w.schoolId, view.id), { session: w.subject }), 404, [view.basis]);
    denied(await http(`${changesPath(w.schoolId)}?limit=20`, { session: w.subject }), 404);
    denied(await http(itemsPath(w.schoolId), { session: w.subject }), 404, [], 'revoked subject loses the item list endpoint');
    const subjectRows = await scoped(w.subject, w.schoolId, client => client.query('SELECT id FROM core.work_items WHERE school_id=$1', [w.schoolId]));
    assert.deepEqual(subjectRows.rows, []);
    const effects = await metadata(w, view.id);
    denied(await request(w.subject, `${changesPath(w.schoolId, view.id)}/apply`, applyBody, { idempotencyKey: replayKey }), 404, [view.basis]);
    assert.deepEqual(await metadata(w, view.id), effects, 'rejected replay writes nothing');
    assert.deepEqual(await post(w.authorizer, `${changesPath(w.schoolId, view.id)}/apply`, applyBody, replayKey), applied, 'the original key still replays for its own author');
    denied(await request(w.authorizer, `${changesPath(w.schoolId, view.id)}/apply`, applyBody), 409, [], 'second application conflicts');
  });

  test('handover scope (regression): substitute_end releases only the ended class; subject keeps items of still-valid assignments', async () => {
    const w = await world();
    await adminWork(w.schoolId, client => client.query("INSERT INTO core.teaching_assignments(school_id,teacher_id,class_id,valid_from) VALUES ($1,$2,$3,now()-interval '1 day')", [w.schoolId, w.subject.user.id, w.otherClassId]));
    const inClass = await item(w, w.subject, w.classId);
    const otherClass = await item(w, w.subject, w.otherClassId);
    const preview = await get(w.authorizer, `${changesPath(w.schoolId)}/preview?changeType=substitute_end&subjectMemberId=${w.subject.user.id}&sourceClassId=${w.classId}`);
    assert.equal(preview.targetVersion, 1);
    const view = await createChange(w, { changeType: 'substitute_end', subjectMemberId: w.subject.user.id, sourceClassId: w.classId, expectedVersion: preview.targetVersion, effectiveAt: pastEffective(), basis: secret('代课到期') });
    assert.equal(view.canAssignHandover, true, 'substitute_end has a departing subject and accepts takeover');
    await post(w.authorizer, `${changesPath(w.schoolId, view.id)}/handover-assign`, { expectedVersion: view.version, memberId: w.takeover.user.id });
    const applied = await applyChange(w, view);
    assert.equal(applied.handoverStatus, 'assigned');
    assert.equal(applied.transferredItems, 1, 'only the ended-class item moves');
    // The interim takeover authorizes both scopes: the moved item by ownership,
    // the still-valid other-class item by teaching that class.
    const owners = (await scoped(w.takeover, w.schoolId, client => client.query('SELECT id,owner_id FROM core.work_items WHERE school_id=$1 AND id=ANY($2::uuid[])', [w.schoolId, [inClass.id, otherClass.id]]))).rows;
    assert.equal(owners.find(row => row.id === inClass.id).owner_id, w.takeover.user.id);
    assert.equal(owners.find(row => row.id === otherClass.id).owner_id, w.subject.user.id, 'other-class item stays with the still-valid subject');
    // A new item in the ended class is never swept by the already-assigned
    // handover, and an effective+assigned handover cannot be reassigned.
    const late = await item(w, w.authorizer, w.classId, { title: secret('生效后新增班级事项') });
    denied(await request(w.authorizer, `${changesPath(w.schoolId, view.id)}/handover-assign`, { expectedVersion: applied.version, memberId: w.takeover.user.id }), 409);
    const lateOwner = (await scoped(w.authorizer, w.schoolId, client => client.query('SELECT owner_id FROM core.work_items WHERE school_id=$1 AND id=$2', [w.schoolId, late.id]))).rows[0].owner_id;
    assert.equal(lateOwner, w.authorizer.user.id, 'already-assigned handover cannot be reassigned; scope stays per ended class');
    // the subject no longer teaches the ended class: teaching the other class keeps the item visible
    const subjectItems = (await scoped(w.subject, w.schoolId, client => client.query('SELECT id FROM core.work_items WHERE school_id=$1', [w.schoolId]))).rows;
    assert.deepEqual(subjectItems.map(row => row.id).sort(), [otherClass.id].sort());
  });

  test('every write checks authentication, Origin, CSRF, key and version; subject and strangers stay invisible', async () => {
    const w = await world();
    const view = await createDeparture(w);
    const paths = [changesPath(w.schoolId), itemsPath(w.schoolId),
      `${changesPath(w.schoolId, view.id)}/apply`, `${changesPath(w.schoolId, view.id)}/cancel`,
      `${changesPath(w.schoolId, view.id)}/handover-assign`, `${changesPath(w.schoolId, view.id)}/handover-complete`];
    const bodies = [departureInput(w), { title: secret('事项'), classId: w.classId, nextAction: '下一步' },
      { expectedVersion: view.version }, { expectedVersion: view.version }, { expectedVersion: view.version, memberId: w.takeover.user.id }, { expectedVersion: view.version, note: '' }];
    for (const [path, body] of paths.map((path, index) => [path, bodies[index]])) {
      denied(await http(path, { method: 'POST', body }), 401);
      for (const extra of [{ origin: null }, { origin: 'https://invalid.example' }, { csrf: null }, { csrf: w.guardian.csrfToken }]) {
        denied(await request(w.authorizer, path, body, extra), 403);
      }
      for (const idempotencyKey of [null, '', 'x'.repeat(129)]) denied(await request(w.authorizer, path, body, { idempotencyKey }), 400);
    }
    for (const expectedVersion of [0, -1, 1.5, '1', null, Number.MAX_SAFE_INTEGER]) {
      denied(await request(w.authorizer, `${changesPath(w.schoolId, view.id)}/apply`, { expectedVersion }), 400);
    }
    denied(await request(w.authorizer, `${changesPath(w.schoolId, view.id)}/apply`, { expectedVersion: view.version + 1 }), 409);
    denied(await request(w.subject, `${changesPath(w.schoolId, view.id)}/apply`, { expectedVersion: view.version }), 404, [], 'the subject cannot apply its own change');
    denied(await request(w.takeover, `${changesPath(w.schoolId, view.id)}/cancel`, { expectedVersion: view.version }), 404, [], 'only the creator cancels');
    denied(await request(w.authorizer, `${changesPath(w.schoolId, view.id)}/cancel`, { expectedVersion: view.version + 1 }), 409);
    const cancelled = await post(w.authorizer, `${changesPath(w.schoolId, view.id)}/cancel`, { expectedVersion: view.version });
    assert.equal(cancelled.status, 'cancelled');
    denied(await request(w.authorizer, `${changesPath(w.schoolId, view.id)}/apply`, { expectedVersion: cancelled.version }), 409);
    denied(await request(w.authorizer, `${changesPath(w.schoolId, view.id)}/handover-assign`, { expectedVersion: cancelled.version, memberId: w.takeover.user.id }), 409);
    // work item scope: guardian and cross-class student stay invisible
    denied(await request(w.guardian, itemsPath(w.schoolId), { title: secret('越权事项'), classId: w.classId, nextAction: 'x' }), 404);
    denied(await request(w.subject, itemsPath(w.schoolId), { title: secret('跨班事项'), classId: w.otherClassId, nextAction: 'x', studentId: w.studentId }), 404);
    const outsiderId = key();
    await adminWork(w.schoolId, client => client.query('INSERT INTO core.students(school_id,id,class_id,name) VALUES ($1,$2,$3,$4)', [w.schoolId, outsiderId, w.otherClassId, secret('外班学生')]));
    denied(await request(w.authorizer, itemsPath(w.schoolId), { title: secret('错班学生'), classId: w.classId, nextAction: 'x', studentId: outsiderId }), 404, [], 'the submitted student must belong to the taught class');
    const ok = await item(w, w.authorizer, w.classId, { studentId: w.studentId });
    assert.equal(ok.studentId, w.studentId);
  });

  test('idempotency: same key replays identically, different body with same key conflicts, cross-school identities get 404 everywhere', async () => {
    const w = await world(), other = await world(ids.schoolB);
    const input = departureInput(w);
    const createKey = key();
    const view = await post(w.authorizer, changesPath(w.schoolId), input, createKey);
    const effects = await metadata(w, view.id);
    assert.deepEqual(await post(w.authorizer, changesPath(w.schoolId), input, createKey), view);
    assert.deepEqual(await metadata(w, view.id), effects, 'replay does not write again');
    denied(await request(w.authorizer, changesPath(w.schoolId), { ...input, basis: secret('不同依据') }, { idempotencyKey: createKey }), 409);
    for (const actor of [w.takeover, w.guardian, other.authorizer]) {
      denied(await http(changesPath(w.schoolId, view.id), { session: actor }), 404, [view.basis, view.createdByName]);
      denied(await request(actor, `${changesPath(w.schoolId, view.id)}/apply`, { expectedVersion: view.version }), 404);
      denied(await request(actor, `${changesPath(w.schoolId, view.id)}/handover-assign`, { expectedVersion: view.version, memberId: w.takeover.user.id }), 404);
    }
    // P2-7: the subject reads their own change, but can neither apply nor cancel it.
    const subjectView = await get(w.subject, changesPath(w.schoolId, view.id));
    assert.equal(subjectView.canApply, false);
    assert.equal(subjectView.canCancel, false);
    denied(await request(w.subject, `${changesPath(w.schoolId, view.id)}/apply`, { expectedVersion: view.version }), 404);
    denied(await request(w.subject, `${changesPath(w.schoolId, view.id)}/handover-assign`, { expectedVersion: view.version, memberId: w.takeover.user.id }), 404);
    denied(await http(changesPath(other.schoolId, view.id), { session: w.authorizer }), 404, [view.basis]);
    const hidden = await world(ids.schoolB);
    assert.deepEqual(await http(`${changesPath(hidden.schoolId)}?limit=20`, { session: w.authorizer }).then(result => result.status), 404);
    for (const table of newTables.slice(1)) {
      assert.deepEqual(await sqlRows(w.guardian, w.schoolId, table), [], `${table} SQL RLS hides rows from the guardian`);
    }
    const authorizerChanges = await sqlRows(w.authorizer, w.schoolId, 'relationship_changes');
    assert.equal(authorizerChanges.find(row => row.id === view.id).basis, view.basis);
    assert.deepEqual((await sqlRows(w.takeover, w.schoolId, 'relationship_changes')).filter(row => row.id === view.id), [],
      'stranger teachers do not see the change even in SQL');
  });

  test('in-flight judgement point: revoking the subject between create and apply rejects apply and its replay with zero side effects', async () => {
    const w = await world();
    const kept = await item(w, w.subject, w.classId);
    const view = await createDeparture(w);
    const applyKey = key();
    const body = { expectedVersion: view.version };
    await adminWork(w.schoolId, client => client.query('UPDATE core.memberships SET revoked_at=now(),version=version+1 WHERE school_id=$1 AND user_id=$2', [w.schoolId, w.subject.user.id]));
    const effects = await metadata(w, view.id);
    denied(await request(w.authorizer, `${changesPath(w.schoolId, view.id)}/apply`, body, { idempotencyKey: applyKey }), 404, [view.basis]);
    denied(await request(w.authorizer, `${changesPath(w.schoolId, view.id)}/apply`, body, { idempotencyKey: applyKey }), 404);
    denied(await http(changesPath(w.schoolId, view.id), { session: w.subject }), 404);
    assert.deepEqual(await metadata(w, view.id), effects, 'revoked subject apply/replay wrote nothing');
    const stored = (await scoped(w.authorizer, w.schoolId, client => client.query('SELECT owner_id,state FROM core.work_items WHERE school_id=$1 AND id=$2', [w.schoolId, kept.id]))).rows[0];
    assert.equal(stored.owner_id, w.subject.user.id);
    assert.equal(stored.state, 'open');
    assert.equal((await get(w.authorizer, changesPath(w.schoolId, view.id))).status, 'pending', 'the pending change itself stays visible to its creator');
  });

  test('new tables FORCE RLS with composite tenant FKs; runtime roles have SELECT-only and the command is the single write grant', async () => {
    const w = await world(), b = await world(ids.schoolB);
    const view = await createDeparture(w);
    const catalog = (await database('admin').query(`SELECT c.relname,c.relrowsecurity,c.relforcerowsecurity,
      has_table_privilege('stsf_worker',c.oid,'SELECT') AS worker_select,
      has_table_privilege('stsf_worker',c.oid,'INSERT,UPDATE,DELETE,TRUNCATE') AS worker_write,
      has_table_privilege('stsf_app',c.oid,'INSERT,UPDATE,DELETE,TRUNCATE') AS app_write
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='core' AND c.relname=ANY($1::text[])`, [newTables])).rows;
    assert.equal(catalog.length, newTables.length);
    for (const table of catalog) {
      assert.equal(table.relrowsecurity, true);
      assert.equal(table.relforcerowsecurity, true);
      assert.equal(table.worker_select, false);
      assert.equal(table.worker_write, false);
      await assert.rejects(scoped(w.authorizer, w.schoolId, client => client.query(`DELETE FROM core.${quote(table.relname)}`)), error => error.code === '42501');
    }
    assert.equal(catalog.find(table => table.relname === 'work_items').app_write, true, 'only work_items keeps its INSERT grant');
    const constraints = (await database('admin').query(`SELECT c.relname,con.conname,
      ARRAY_TO_STRING(ARRAY(SELECT a.attname FROM unnest(con.conkey) AS k(attnum) JOIN pg_attribute a ON a.attrelid=con.conrelid AND a.attnum=k.attnum ORDER BY k.attnum), ',') AS local_columns,
      ARRAY_TO_STRING(ARRAY(SELECT a.attname FROM unnest(con.confkey) AS k(attnum) JOIN pg_attribute a ON a.attrelid=con.conrelid AND a.attnum=k.attnum ORDER BY k.attnum), ',') AS referenced_columns
      FROM pg_constraint con JOIN pg_class c ON c.oid=con.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='core' AND c.relname=ANY($1::text[]) AND con.contype='f'`, [newTables])).rows;
    assert.ok(constraints.length >= 12);
    for (const fk of constraints) {
      assert.equal(fk.local_columns.split(',')[0], 'school_id', fk.conname);
      assert.equal(fk.referenced_columns.split(',')[0], 'school_id', fk.conname);
    }
    const functions = (await database('admin').query(`SELECT p.proname,p.prosecdef,p.proconfig,
      has_function_privilege('stsf_worker',p.oid,'EXECUTE') AS worker_execute,
      has_function_privilege('stsf_app',p.oid,'EXECUTE') AS app_execute
      FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
      WHERE n.nspname='core' AND p.proname IN ('relationship_command','relationship_emit','relationship_time','relationship_change_preview','relationship_change_directory','visible_relationship_change','visible_work_item','visible_enrollment_period')`)).rows;
    assert.equal(functions.length, 8);
    for (const fn of functions) {
      assert.equal(fn.worker_execute, false);
      assert.ok(fn.proconfig.some(value => /^search_path=pg_catalog,\s*core$/.test(value)));
    }
    for (const name of ['relationship_emit', 'relationship_time', 'visible_relationship_change', 'visible_work_item', 'visible_enrollment_period']) {
      assert.equal(functions.find(fn => fn.proname === name).app_execute, false, `${name} is not executable by the runtime role`);
    }
    for (const name of ['relationship_command', 'relationship_change_preview', 'relationship_change_directory']) {
      assert.equal(functions.find(fn => fn.proname === name).app_execute, true);
      assert.equal(functions.find(fn => fn.proname === name).prosecdef, true);
    }
    await assert.rejects(scoped(w.authorizer, w.schoolId, client => client.query(
      'SELECT core.relationship_command($1,$2,$3,$4,$5::jsonb,$6,$7)',
      [w.schoolId, 'apply', view.id, view.version, JSON.stringify({ expectedVersion: view.version }), key(), 'relationship.change_applied']), 'worker'), error => error.code === '42501');
    await assert.rejects(scoped(b.authorizer, b.schoolId, client => client.query(
      'INSERT INTO core.relationship_changes(school_id,id,change_type,subject_member_id,basis,effective_at,created_by,target_version) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
      [b.schoolId, key(), 'teacher_departure', w.subject.user.id, '合成跨校FK', pastEffective(), w.authorizer.user.id, 1]), 'admin'), error => error.code === '23503',
      'cross-school FK references are rejected');
    await assert.rejects(scoped(w.authorizer, w.schoolId, client => client.query(
      "UPDATE core.relationship_changes SET status='effective' WHERE school_id=$1 AND id=$2", [w.schoolId, view.id]), 'app'), error => error.code === '42501',
      'runtime has no direct table-write bypass');
  });

  test('audit and outbox stay metadata-only, versions increment once per write, and the worker acknowledges every declared event', async () => {
    const w = await world();
    const kept = await item(w, w.subject, w.classId);
    const itemKey = key();
    const itemBody = { title: secret('第二条事项'), classId: w.classId, nextAction: secret('下一步行动') };
    const created = await post(w.subject, itemsPath(w.schoolId), itemBody, itemKey);
    assert.deepEqual(await post(w.subject, itemsPath(w.schoolId), itemBody, itemKey), created, 'work item replay is idempotent');
    denied(await request(w.subject, itemsPath(w.schoolId), { ...itemBody, title: secret('不同标题') }, { idempotencyKey: itemKey }), 409);
    const view = await createDeparture(w);
    await post(w.authorizer, `${changesPath(w.schoolId, view.id)}/handover-assign`, { expectedVersion: view.version, memberId: w.takeover.user.id });
    await applyChange(w, view);
    await post(w.takeover, `${changesPath(w.schoolId, view.id)}/handover-complete`, { expectedVersion: view.version + 1, note: secret('交接完成说明') });
    const effects = await metadata(w, view.id);
    const itemEffects = await metadata(w, created.id);
    const secrets = [view.basis, kept.title, itemBody.title, itemBody.nextAction, '交接完成说明'];
    for (const [table, data] of [...Object.entries(effects), ...Object.entries(itemEffects)]) {
      for (const value of secrets) assert.ok(!JSON.stringify(data).includes(value), `${table} must stay metadata-only`);
      assert.ok(data.length > 0, `${table} positive control`);
    }
    assert.equal(effects.outbox.length, 4);
    assert.deepEqual(effects.outbox.map(event => event.event_type).sort(),
      ['relationship.change_applied', 'relationship.change_created', 'relationship.handover_assigned', 'relationship.handover_completed'].sort());
    for (const event of effects.outbox) {
      assert.equal(event.aggregate_id, view.id);
      assert.deepEqual(event.payload, {}, 'no business body travels through events');
    }
    assert.deepEqual(itemEffects.outbox.map(event => event.event_type), ['work_item.created']);
    await drain();
    const queued = (await database('admin').query('SELECT id,status FROM core.outbox WHERE aggregate_id=ANY($1::uuid[])', [[view.id, created.id]])).rows;
    assert.equal(queued.length, 5);
    assert.ok(queued.every(event => event.status === 'completed'), 'worker acknowledges every declared relationship-change event');
    assert.equal((await database('admin').query('SELECT count(*)::int AS n FROM core.inbox WHERE event_id=ANY($1::uuid[])', [queued.map(event => event.id)])).rows[0].n, 5);
    // audit failure rolls back the whole business write including the version bump
    // (the first departure already ended the subject's membership, so this one
    // departs the interim takeover, whose open items keep the blocked state)
    // The second departure needs a class shared with the authorizer.
    await adminWork(w.schoolId, client => client.query("INSERT INTO core.teaching_assignments(school_id,teacher_id,class_id,valid_from) VALUES ($1,$2,$3,now()-interval '1 day')", [w.schoolId, w.takeover.user.id, w.classId]));
    const another = await createDeparture(w, { subjectMemberId: w.takeover.user.id });
    const before = await metadata(w, another.id);
    await auditFailure(w.schoolId, another.id, async () => {
      denied(await request(w.authorizer, `${changesPath(w.schoolId, another.id)}/apply`, { expectedVersion: another.version }), 500, [another.basis]);
      assert.equal((await get(w.authorizer, changesPath(w.schoolId, another.id))).version, another.version);
      assert.equal((await get(w.authorizer, changesPath(w.schoolId, another.id))).status, 'pending');
      assert.deepEqual(await metadata(w, another.id), before);
    });
    const applied = await applyChange(w, another);
    assert.equal(applied.version, another.version + 1);
    assert.equal(applied.handoverStatus, 'blocked', 'the departing takeover keeps its open items and no takeover');
  });
});
