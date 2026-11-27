import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { after, describe, test } from 'node:test';
import { ids, key, school, http, denied, get, post, database, closeResources } from './d3-helpers.mjs';

const secret = label => `合成WI-${label}-${key()}`;
const sha = value => createHash('sha256').update(value).digest('hex');
const workPath = s => `${school(s)}/work-items`;
const workItemPath = (s, id, suffix = '') => `${workPath(s)}/${id}${suffix}`;
const request = (session, path, body) => http(path, { session, method: 'POST', body });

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
      await client.query('INSERT INTO auth.accounts(id,actor_key,display_name) VALUES ($1,$2,$3)', [id, `wi12-${id}`, displayName]);
      await client.query("INSERT INTO core.memberships(school_id,id,user_id,display_name,role,valid_from) VALUES ($1,$2,$2,$3,$4,now()-interval '1 day')", [schoolId, id, displayName, role]);
      await client.query('INSERT INTO auth.sessions(token_hash,account_id,csrf_hash,expires_at) VALUES ($1,$2,$3,now()+interval \'2 hours\')', [sha(token), id, sha(csrfToken)]);
      return { user: { id, displayName }, csrfToken, cookie: `stsf_session=${token}` };
    }
    const owner = await actor('teacher'), colleague = await actor('teacher');
    const guardian = await actor('guardian');
    await client.query('INSERT INTO core.teaching_assignments(school_id,teacher_id,class_id) VALUES ($1,$2,$3)', [schoolId, owner.user.id, classId]);
    await client.query('INSERT INTO core.teaching_assignments(school_id,teacher_id,class_id) VALUES ($1,$2,$3)', [schoolId, colleague.user.id, classId]);
    return { schoolId, classId, owner, colleague, guardian };
  });
}
async function create(w, extra = {}) {
  return post(w.owner, workPath(w.schoolId), {
    title: secret('事项标题'), classId: w.classId, nextAction: secret('下一步'),
    kind: 'attendance', visibility: 'class_staff', ruleVersion: '校内事项规则 v1',
    evidenceRef: secret('证据引用'), ...extra,
  });
}

describe('D12 work item association fields and visibility', { concurrency: false }, () => {
  after(closeResources);

  test('work items expose kind, visibility, rule version and evidence with owner-only scope', async () => {
    const w = await world();
    const shared = await create(w);
    assert.equal(shared.kind, 'attendance');
    assert.equal(shared.visibility, 'class_staff');
    assert.equal(shared.ruleVersion, '校内事项规则 v1');
    assert.equal(shared.evidenceRef.length > 0, true);

    const colleagueList = await get(w.colleague, `${workPath(w.schoolId)}?limit=50`);
    assert.ok(colleagueList.items.some(item => item.id === shared.id), 'a class colleague reads class_staff items');
    const privateItem = await create(w, { kind: 'support', visibility: 'owner_only', evidenceRef: undefined });
    const privateList = await get(w.colleague, `${workPath(w.schoolId)}?limit=50`);
    assert.ok(!privateList.items.some(item => item.id === privateItem.id), 'owner_only stays out of a colleague list');
    const ownerList = await get(w.owner, `${workPath(w.schoolId)}?limit=50`);
    assert.ok(ownerList.items.some(item => item.id === privateItem.id));
    assert.equal(privateItem.evidenceRef, null);

    const updated = await post(w.owner, workItemPath(w.schoolId, shared.id, '/update'), {
      expectedVersion: shared.version, kind: 'leave', visibility: 'owner_only',
      ruleVersion: 'v2', evidenceRef: null,
    });
    assert.equal(updated.kind, 'leave');
    assert.equal(updated.visibility, 'owner_only');
    assert.equal(updated.ruleVersion, 'v2');
    assert.equal(updated.evidenceRef, null);
    const afterUpdate = await get(w.colleague, `${workPath(w.schoolId)}?limit=50`);
    assert.ok(!afterUpdate.items.some(item => item.id === shared.id), 'visibility change removes colleague access');
    denied(await request(w.colleague, workItemPath(w.schoolId, shared.id, '/update'), {
      expectedVersion: updated.version, title: secret('越权改名'),
    }), 404);

    denied(await request(w.owner, workPath(w.schoolId), {
      title: secret('非法类型'), classId: w.classId, nextAction: '下一步', kind: 'not-a-kind',
    }), 400);
    const guardianList = await get(w.guardian, `${workPath(w.schoolId)}?limit=50`);
    assert.deepEqual(guardianList.items, []);
    denied(await http(workPath(ids.schoolB), { session: w.owner }), 404);
  });
});