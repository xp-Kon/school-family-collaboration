import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { after, describe, test } from 'node:test';
import { ids, key, school, http, denied, get, post, database, closeResources } from './d3-helpers.mjs';

const noticePath = (s, id) => `${school(s)}/notifications${id ? `/${id}` : ''}`;
const secret = label => `合成RV-${label}-${key()}`;
const sha = value => createHash('sha256').update(value).digest('hex');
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
      await client.query('INSERT INTO auth.accounts(id,actor_key,display_name) VALUES ($1,$2,$3)', [id, `rv-${id}`, displayName]);
      await client.query("INSERT INTO core.memberships(school_id,id,user_id,display_name,role,valid_from) VALUES ($1,$2,$2,$3,$4,now()-interval '1 day')", [schoolId, id, displayName, role]);
      await client.query('INSERT INTO auth.sessions(token_hash,account_id,csrf_hash,expires_at) VALUES ($1,$2,$3,now()+interval \'2 hours\')', [sha(token), id, sha(csrfToken)]);
      return { user: { id, displayName }, csrfToken, cookie: `stsf_session=${token}` };
    }
    const author = await actor('teacher'), reviewer = await actor('teacher'), outsider = await actor('teacher');
    await client.query('INSERT INTO core.teaching_assignments(school_id,teacher_id,class_id) VALUES ($1,$2,$3)', [schoolId, author.user.id, classId]);
    await client.query('INSERT INTO core.teaching_assignments(school_id,teacher_id,class_id) VALUES ($1,$2,$3)', [schoolId, reviewer.user.id, classId]);
    return { schoolId, classId, author, reviewer, outsider };
  });
}
const draftBody = (w, extra = {}) => ({ title: secret('通知标题'), body: secret('通知正文'), kind: 'information', classId: w.classId, dueAt: null, ...extra });

describe('D14 notice review before publication', { concurrency: false }, () => {
  after(closeResources);

  test('assigned reviewer must approve before publish; rejection can be resubmitted', async () => {
    const w = await world();
    denied(await request(w.author, noticePath(w.schoolId), draftBody(w, { reviewerId: w.author.user.id })), 400);
    const draft = await post(w.author, noticePath(w.schoolId), draftBody(w, { reviewerId: w.reviewer.user.id }));
    assert.equal(draft.reviewerId, w.reviewer.user.id);
    denied(await request(w.author, `${noticePath(w.schoolId, draft.id)}/reviewer`, {
      expectedVersion: draft.version, reviewerId: w.author.user.id,
    }), 400);
    assert.equal(draft.reviewStatus, 'none');
    assert.equal(draft.canSubmitReview, true);
    assert.equal(draft.canDecideReview, false);
    denied(await request(w.reviewer, `${noticePath(w.schoolId, draft.id)}/review-decision`, {
      expectedVersion: draft.version, approve: true,
    }), 409);
    const submitted = await post(w.author, `${noticePath(w.schoolId, draft.id)}/review-submit`, { expectedVersion: draft.version });
    assert.equal(submitted.reviewStatus, 'pending');
    assert.equal(submitted.canDecideReview, false);
    const reviewerView = await get(w.reviewer, noticePath(w.schoolId, draft.id));
    assert.equal(reviewerView.canDecideReview, true);
    denied(await request(w.outsider, `${noticePath(w.schoolId, draft.id)}/review-decision`, {
      expectedVersion: submitted.version, approve: true,
    }), 404);
    denied(await request(w.reviewer, `${noticePath(w.schoolId, draft.id)}/review-decision`, {
      expectedVersion: submitted.version, approve: false,
    }), 400);
    const rejected = await post(w.reviewer, `${noticePath(w.schoolId, draft.id)}/review-decision`, {
      expectedVersion: submitted.version, approve: false, note: secret('审核驳回原因'),
    });
    assert.equal(rejected.reviewStatus, 'rejected');
    denied(await request(w.author, `${noticePath(w.schoolId, draft.id)}/publish`, { expectedVersion: rejected.version }), 409);
    const resubmitted = await post(w.author, `${noticePath(w.schoolId, draft.id)}/review-submit`, { expectedVersion: rejected.version });
    assert.equal(resubmitted.reviewStatus, 'pending');
    const approved = await post(w.reviewer, `${noticePath(w.schoolId, draft.id)}/review-decision`, {
      expectedVersion: resubmitted.version, approve: true,
    });
    assert.equal(approved.reviewStatus, 'approved');
    const published = await post(w.author, `${noticePath(w.schoolId, draft.id)}/publish`, { expectedVersion: approved.version });
    assert.equal(published.status, 'published');
    denied(await request(w.author, noticePath(w.schoolId), draftBody(w, { reviewerId: w.outsider.user.id })), 400);
  });
});