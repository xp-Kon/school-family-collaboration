import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { after, describe, test } from 'node:test';
import { ids, key, school, http, denied, get, post, database, closeResources } from './d3-helpers.mjs';

const secret = label => `合成WL-${label}-${key()}`;
const sha = value => createHash('sha256').update(value).digest('hex');
const workPath = s => `${school(s)}/work-items`;
const linksPath = (s, id) => `${school(s)}/work-item-links/${id}`;
const optionsPath = (s, classId) => `${school(s)}/work-item-link-options?classId=${classId}`;
const request = (session, path, method, body) => http(path, { session, method, body });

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
      await client.query('INSERT INTO auth.accounts(id,actor_key,display_name) VALUES ($1,$2,$3)', [id, `wl-${id}`, displayName]);
      await client.query("INSERT INTO core.memberships(school_id,id,user_id,display_name,role,valid_from) VALUES ($1,$2,$2,$3,$4,now()-interval '1 day')", [schoolId, id, displayName, role]);
      await client.query('INSERT INTO auth.sessions(token_hash,account_id,csrf_hash,expires_at) VALUES ($1,$2,$3,now()+interval \'2 hours\')', [sha(token), id, sha(csrfToken)]);
      return { user: { id, displayName }, csrfToken, cookie: `stsf_session=${token}` };
    }
    const owner = await actor('teacher'), participant = await actor('teacher'), guardian = await actor('guardian');
    await client.query('INSERT INTO core.teaching_assignments(school_id,teacher_id,class_id) VALUES ($1,$2,$3)', [schoolId, owner.user.id, classId]);
    return { schoolId, classId, owner, participant, guardian };
  });
}

describe('D15 work item participants and explicit business links', { concurrency: false }, () => {
  after(closeResources);

  test('participants and link options are scoped, replaceable and versioned', async () => {
    const w = await world();
    const notice = await post(w.owner, `${school(w.schoolId)}/notifications`, {
      title: secret('关联通知'), body: secret('正文'), kind: 'information', classId: w.classId, dueAt: null,
    });
    const options = await get(w.owner, optionsPath(w.schoolId, w.classId));
    assert.ok(options.notices.some(item => item.id === notice.id));
    denied(await http(optionsPath(w.schoolId, w.classId), { session: w.guardian }), 404);

    const item = await post(w.owner, workPath(w.schoolId), {
      title: secret('事项'), classId: w.classId, nextAction: secret('下一步'),
      participantIds: [w.participant.user.id], noticeId: notice.id,
    });
    assert.ok(item.participants.some(p => p.memberId === w.participant.user.id));
    assert.equal(item.links.noticeId, notice.id);
    assert.equal(item.version >= 2, true);

    const cleared = await request(w.owner, linksPath(w.schoolId, item.id), 'PUT', {
      expectedVersion: item.version, participantIds: [], noticeId: null,
      leaveRequestId: null, appointmentId: null, supportPlanId: null,
    });
    assert.equal(cleared.status, 200);
    assert.deepEqual(cleared.data.participants, []);
    assert.equal(cleared.data.links.noticeId, null);
    const restored = await request(w.owner, linksPath(w.schoolId, item.id), 'PUT', {
      expectedVersion: cleared.data.version, participantIds: [w.participant.user.id], noticeId: null,
      leaveRequestId: null, appointmentId: null, supportPlanId: null,
    });
    assert.equal(restored.status, 200);
    assert.ok(restored.data.participants.some(p => p.memberId === w.participant.user.id));

    const otherSchool = await world(ids.schoolB);
    denied(await request(w.owner, linksPath(w.schoolId, item.id), 'PUT', {
      expectedVersion: restored.data.version, participantIds: [otherSchool.owner.user.id], noticeId: null,
      leaveRequestId: null, appointmentId: null, supportPlanId: null,
    }), 404);
    denied(await request(w.owner, linksPath(w.schoolId, item.id), 'PUT', {
      expectedVersion: restored.data.version, participantIds: [w.participant.user.id], noticeId: key(),
      leaveRequestId: null, appointmentId: null, supportPlanId: null,
    }), 404);
  });
});