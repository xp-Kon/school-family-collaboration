import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { after, describe, test } from 'node:test';
import { ids, key, school, http, denied, get, database, closeResources } from './d3-helpers.mjs';

const secret = label => `合成DI-${label}-${key()}`;
const sha = value => createHash('sha256').update(value).digest('hex');
const consentPath = s => `${school(s)}/consent-records`;
const noticePath = (s, id) => `${school(s)}/notifications${id ? `/${id}` : ''}`;
const sessionPath = '/v1/session';
const request = (session, path, opts = {}) => http(path, { session, ...opts });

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
      await client.query('INSERT INTO auth.accounts(id,actor_key,display_name) VALUES ($1,$2,$3)', [id, `di-${id}`, displayName]);
      await client.query("INSERT INTO core.memberships(school_id,id,user_id,display_name,role,valid_from) VALUES ($1,$2,$2,$3,$4,now()-interval '1 day')", [schoolId, id, displayName, role]);
      await client.query('INSERT INTO auth.sessions(token_hash,account_id,csrf_hash,expires_at) VALUES ($1,$2,$3,now()+interval \'2 hours\')', [sha(token), id, sha(csrfToken)]);
      return { user: { id, displayName }, csrfToken, cookie: `stsf_session=${token}` };
    }
    const teacher = await actor('teacher');       // teacher who is also a parent
    const parentTeacher = await actor('guardian'); // parent who also teaches
    const plainGuardian = await actor('guardian'); // parent without any teaching relation
    const ownChildId = key(), otherChildId = key();
    await client.query('INSERT INTO core.students(school_id,id,class_id,name) VALUES ($1,$2,$3,$4)', [schoolId, ownChildId, classId, secret('教师子女')]);
    await client.query('INSERT INTO core.students(school_id,id,class_id,name) VALUES ($1,$2,$3,$4)', [schoolId, otherChildId, classId, secret('其他孩子')]);
    await client.query('INSERT INTO core.guardian_links(school_id,id,guardian_id,student_id,verified,valid_from) VALUES ($1,$2,$3,$4,true,now()-interval \'1 day\')', [schoolId, key(), teacher.user.id, ownChildId]);
    await client.query('INSERT INTO core.guardian_links(school_id,id,guardian_id,student_id,verified,valid_from) VALUES ($1,$2,$3,$4,true,now()-interval \'1 day\')', [schoolId, key(), plainGuardian.user.id, otherChildId]);
    await client.query("INSERT INTO core.teaching_assignments(school_id,teacher_id,class_id,valid_from) VALUES ($1,$2,$3,now()-interval '1 day')", [schoolId, teacher.user.id, classId]);
    await client.query("INSERT INTO core.teaching_assignments(school_id,teacher_id,class_id,valid_from) VALUES ($1,$2,$3,now()-interval '1 day')", [schoolId, parentTeacher.user.id, classId]);
    return { schoolId, classId, teacher, parentTeacher, plainGuardian, ownChildId, otherChildId };
  });
}

describe('D23 one natural person as teacher and guardian', { concurrency: false }, () => {
  after(closeResources);

  test('capabilities union only with a persisted relation; acting headers switch safely', async () => {
    const w = await world();

    const teacherSession = await get(w.teacher, sessionPath);
    const teacherMembership = teacherSession.memberships.find(item => item.schoolId === w.schoolId);
    assert.equal(teacherMembership.capability, 'teacher');
    assert.deepEqual([...teacherMembership.capabilities].sort(), ['guardian', 'teacher']);
    const guardianSession = await get(w.parentTeacher, sessionPath);
    const guardianMembership = guardianSession.memberships.find(item => item.schoolId === w.schoolId);
    assert.equal(guardianMembership.capability, 'guardian');
    assert.deepEqual([...guardianMembership.capabilities].sort(), ['guardian', 'teacher']);
    const plainMembership = (await get(w.plainGuardian, sessionPath)).memberships.find(item => item.schoolId === w.schoolId);
    assert.deepEqual(plainMembership.capabilities, ['guardian']);

    // Teacher who is also a parent: teacher routes work by default, guardian
    // routes require the explicit acting header and still only see own rows.
    denied(await request(w.teacher, consentPath(w.schoolId)), 404);
    const ownConsents = await request(w.teacher, consentPath(w.schoolId), { acting: 'guardian' });
    assert.equal(ownConsents.status, 200);
    assert.ok(Array.isArray(ownConsents.data.items));
    const consent = await request(w.teacher, consentPath(w.schoolId), {
      method: 'POST', acting: 'guardian',
      body: { processingCode: secret('代码'), purpose: secret('目的'), noticeVersion: secret('版本') },
    });
    assert.equal(consent.status, 200);
    assert.equal(consent.data.guardianId, w.teacher.user.id);
    const actingSession = await request(w.teacher, sessionPath, { acting: 'guardian' });
    assert.equal(actingSession.status, 200);
    assert.equal(actingSession.data.memberships.find(item => item.schoolId === w.schoolId).capability, 'guardian');

    // Parent who also teaches: notices can only be created with the acting
    // teacher header, and the DB still scopes the write to the taught class.
    denied(await request(w.parentTeacher, noticePath(w.schoolId), {
      method: 'POST', body: { title: secret('无身份'), body: secret('正文'), kind: 'information', classId: w.classId, dueAt: null },
    }), 404);
    const created = await request(w.parentTeacher, noticePath(w.schoolId), {
      method: 'POST', acting: 'teacher',
      body: { title: secret('双身份通知'), body: secret('正文'), kind: 'information', classId: w.classId, dueAt: null },
    });
    assert.equal(created.status, 200);
    const published = await request(w.parentTeacher, `${noticePath(w.schoolId, created.data.id)}/publish`, {
      method: 'POST', acting: 'teacher', body: { expectedVersion: created.data.version },
    });
    assert.equal(published.status, 200);
    assert.equal(published.data.status, 'published');

    // Header values are not a privilege: a plain guardian asking for teacher
    // remains a guardian, and a teacher asking for an unknown value is ignored.
    denied(await request(w.plainGuardian, noticePath(w.schoolId), {
      method: 'POST', acting: 'teacher',
      body: { title: secret('越权'), body: secret('正文'), kind: 'information', classId: w.classId, dueAt: null },
    }), 404);
    const teacherNoop = await get(w.teacher, sessionPath, { acting: 'health_worker' });
    assert.equal(teacherNoop.memberships.find(item => item.schoolId === w.schoolId).capability, 'teacher');

    // A guardian still cannot read another family's child through the union:
    // the guardian list only contains what the guardian link permits.
    const guardianNotices = await get(w.teacher, `${noticePath(w.schoolId)}?limit=50`, { acting: 'guardian' });
    assert.ok(guardianNotices.items.every(item => item.status === 'published'));
    const otherGuardianNotices = await get(w.plainGuardian, `${noticePath(w.schoolId)}?limit=50`);
    assert.ok(otherGuardianNotices.items.some(item => item.id === created.data.id));
  });

  test('a cross-origin preflight accepts the acting-capability header', async () => {
    // A real browser sends X-Acting-Capability on every acting request; if the
    // preflight does not echo it, dual identity silently degrades behind a
    // different origin (the Vite proxy hides this in local development).
    const response = await fetch(`${process.env.BASE_URL}${sessionPath}`, {
      method: 'OPTIONS',
      headers: {
        Origin: process.env.WEB_ORIGIN, 'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'x-acting-capability,x-csrf-token,idempotency-key',
      },
    });
    assert.equal(response.status, 204);
    assert.equal(response.headers.get('access-control-allow-origin'), process.env.WEB_ORIGIN);
    const allowed = (response.headers.get('access-control-allow-headers') ?? '').toLowerCase().split(/\s*,\s*/);
    for (const header of ['x-acting-capability', 'x-csrf-token', 'idempotency-key', 'content-type']) {
      assert.ok(allowed.includes(header), `preflight must allow ${header}, got: ${allowed.join(',')}`);
    }
  });
});