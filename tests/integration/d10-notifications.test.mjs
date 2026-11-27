import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { after, describe, test } from 'node:test';
import { ids, key, school, http, denied, get, post, database, drain, closeResources } from './d3-helpers.mjs';

const noticePath = (s, id) => `${school(s)}/notifications${id ? `/${id}` : ''}`;
const attachmentPath = (s, id) => `${noticePath(s, id)}/attachments`;
const preferencePath = s => `${school(s)}/notification-preferences`;
const reminderPath = s => `${school(s)}/notification-reminders`;
const secret = label => `合成N-${label}-${key()}`;
const sha = value => createHash('sha256').update(value).digest('hex');
const keyOf = () => key();
const request = (session, path, body, extra = {}) => http(path, { session, method: 'POST', body, ...extra });
const put = (session, path, body, idempotencyKey = keyOf()) => http(path, { session, method: 'PUT', body, idempotencyKey });
const pdf = Buffer.from('%PDF-1.4\n% synthetic attachment\n');
async function upload(session, path, bytes, filename, mimeType, idempotencyKey = keyOf()) {
  const url = `${process.env.BASE_URL}${path}?filename=${encodeURIComponent(filename)}&mimeType=${encodeURIComponent(mimeType)}`;
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      Origin: process.env.WEB_ORIGIN, Cookie: session.cookie, 'X-CSRF-Token': session.csrfToken,
      'Idempotency-Key': idempotencyKey, 'Content-Type': 'application/octet-stream',
    },
    body: bytes,
  });
  const text = await response.text();
  let data;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  return { status: response.status, data };
}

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
    const classId = key(), otherClassId = key();
    for (const id of [classId, otherClassId]) {
      await client.query('INSERT INTO core.classes(school_id,id,name) VALUES ($1,$2,$3)', [schoolId, id, secret('班级')]);
    }
    async function actor(role) {
      const id = key(), displayName = secret(role), token = randomBytes(32).toString('hex');
      const csrfToken = createHmac('sha256', token).update('stsf:csrf:v1').digest('hex');
      await client.query('INSERT INTO auth.accounts(id,actor_key,display_name) VALUES ($1,$2,$3)', [id, `n10-${id}`, displayName]);
      await client.query("INSERT INTO core.memberships(school_id,id,user_id,display_name,role,valid_from) VALUES ($1,$2,$2,$3,$4,now()-interval '1 day')", [schoolId, id, displayName, role]);
      await client.query('INSERT INTO auth.sessions(token_hash,account_id,csrf_hash,expires_at) VALUES ($1,$2,$3,now()+interval \'2 hours\')', [sha(token), id, sha(csrfToken)]);
      return { user: { id, displayName }, csrfToken, cookie: `stsf_session=${token}` };
    }
    const teacher = await actor('teacher'), otherTeacher = await actor('teacher');
    const guardian = await actor('guardian'), otherGuardian = await actor('guardian');
    const studentId = key(), otherStudentId = key();
    await client.query('INSERT INTO core.students(school_id,id,class_id,name) VALUES ($1,$2,$3,$4)', [schoolId, studentId, classId, secret('学生')]);
    await client.query('INSERT INTO core.students(school_id,id,class_id,name) VALUES ($1,$2,$3,$4)', [schoolId, otherStudentId, otherClassId, secret('他班学生')]);
    await client.query('INSERT INTO core.guardian_links(school_id,id,guardian_id,student_id,verified) VALUES ($1,$2,$3,$4,true)', [schoolId, key(), guardian.user.id, studentId]);
    await client.query('INSERT INTO core.guardian_links(school_id,id,guardian_id,student_id,verified) VALUES ($1,$2,$3,$4,true)', [schoolId, key(), otherGuardian.user.id, otherStudentId]);
    await client.query('INSERT INTO core.teaching_assignments(school_id,teacher_id,class_id) VALUES ($1,$2,$3)', [schoolId, teacher.user.id, classId]);
    return { schoolId, classId, otherClassId, teacher, otherTeacher, guardian, otherGuardian, studentId, otherStudentId };
  });
}
async function draft(w, overrides = {}) {
  return post(w.teacher, noticePath(w.schoolId), {
    title: secret('通知标题'), body: secret('通知正文'), kind: 'information', classId: w.classId, dueAt: null, ...overrides,
  });
}
async function publish(w, notice) {
  return post(w.teacher, `${noticePath(w.schoolId, notice.id)}/publish`, { expectedVersion: notice.version });
}

describe('D10 notification attachments and reminder preferences', { concurrency: false }, () => {
  after(closeResources);

  test('draft attachments accept only the class teacher, become downloadable after publish, and stop after publishing', async () => {
    const w = await world();
    const notice = await draft(w);
    const userFile = secret('班级通知.pdf');
    const uploaded = await upload(w.teacher, attachmentPath(w.schoolId, notice.id), pdf, userFile, 'application/pdf');
    assert.equal(uploaded.status, 200);
    assert.equal(uploaded.data.filename, userFile);
    assert.equal(uploaded.data.sizeBytes, pdf.length);
    assert.equal(uploaded.data.mimeType, 'application/pdf');
    assert.ok(uploaded.data.uploadedByName.length > 0);

    denied(await http(attachmentPath(w.schoolId, notice.id), { session: w.guardian }), 404);
    denied(await http(attachmentPath(w.schoolId, notice.id), { session: w.otherTeacher }), 404);
    const badMime = await upload(w.teacher, attachmentPath(w.schoolId, notice.id), pdf, 'x.exe', 'application/x-msdownload');
    assert.equal(badMime.status, 400);
    const traversal = await upload(w.teacher, attachmentPath(w.schoolId, notice.id), pdf, '../evil.pdf', 'application/pdf');
    assert.equal(traversal.status, 400);
    const tooLarge = await upload(w.teacher, attachmentPath(w.schoolId, notice.id), Buffer.alloc(2 * 1024 * 1024 + 1), 'big.pdf', 'application/pdf');
    assert.equal(tooLarge.status, 400);

    const published = await publish(w, notice);
    assert.equal(published.status, 'published');
    const guardianList = await get(w.guardian, attachmentPath(w.schoolId, notice.id));
    assert.equal(guardianList.items.length, 1);
    assert.equal(guardianList.items[0].id, uploaded.data.id);
    const download = await fetch(`${process.env.BASE_URL}${attachmentPath(w.schoolId, notice.id)}/${uploaded.data.id}/download`, {
      headers: { Cookie: w.guardian.cookie },
    });
    assert.equal(download.status, 200);
    assert.equal(download.headers.get('content-type'), 'application/pdf');
    assert.deepEqual(Buffer.from(await download.arrayBuffer()), pdf);
    denied(await http(`${attachmentPath(w.schoolId, notice.id)}/${uploaded.data.id}/download`, { session: w.otherTeacher }), 404);
    const lateUpload = await upload(w.teacher, attachmentPath(w.schoolId, notice.id), pdf, 'late.pdf', 'application/pdf');
    assert.equal(lateUpload.status, 409);

    const stored = (await database('admin').query(
      'SELECT filename,storage_key,sha256 FROM core.notice_attachments WHERE school_id=$1 AND id=$2',
      [w.schoolId, uploaded.data.id])).rows[0];
    assert.equal(stored.sha256, createHash('sha256').update(pdf).digest('hex'));
    assert.ok(!stored.storage_key.includes(userFile));
    const events = (await database('admin').query(
      'SELECT payload FROM core.outbox WHERE school_id=$1 AND aggregate_id=$2', [w.schoolId, uploaded.data.id])).rows;
    assert.ok(!JSON.stringify(events).includes(userFile), 'attachment events stay metadata-only');
    await drain();
  });

  test('attachment bytes are staged until the row commits: a failure leaves no file behind', async () => {
    const w = await world();
    const notice = await draft(w);
    const directory = resolve('.local/attachments', w.schoolId);
    const files = async () => {
      try { return (await readdir(directory)).sort(); }
      catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    };
    const before = await files();
    const uploaded = await upload(w.teacher, attachmentPath(w.schoolId, notice.id), pdf, secret('暂存.pdf'), 'application/pdf');
    assert.equal(uploaded.status, 200);
    const committed = await files();
    const added = committed.filter(name => !before.includes(name));
    assert.equal(added.length, 1, 'a committed upload leaves exactly one new file');
    assert.ok(!committed.some(name => name.endsWith('.part')), 'no staging file survives a successful commit');
    const storageKey = (await database('admin').query(
      'SELECT storage_key FROM core.notice_attachments WHERE school_id=$1 AND id=$2', [w.schoolId, uploaded.data.id])).rows[0].storage_key;
    assert.ok(added.includes(storageKey.split('/')[1]), 'the committed row points at the promoted file');
    const sameAgain = await upload(w.teacher, attachmentPath(w.schoolId, notice.id), pdf, secret('重放.pdf'), 'application/pdf');
    assert.equal(sameAgain.status, 200);
    assert.equal((await files()).length, committed.length + 1, 'a distinct upload promotes exactly one more file');
    const current = await files();
    await publish(w, notice);
    const rejected = await upload(w.teacher, attachmentPath(w.schoolId, notice.id), pdf, secret('已发布.pdf'), 'application/pdf');
    assert.equal(rejected.status, 409, 'a published notice rejects further uploads');
    const afterFailure = await files();
    assert.deepEqual(afterFailure, current, 'a failed upload neither adds bytes nor deletes committed files');
    assert.deepEqual(afterFailure.filter(name => name.endsWith('.part')), [], 'staged bytes are removed when the transaction fails');
  });

  test('guardians set reminder preferences; quiet hours and due reminders are computed honestly', async () => {
    const w = await world();
    const defaults = await get(w.guardian, preferencePath(w.schoolId));
    assert.equal(defaults.version, 0);
    assert.equal(defaults.reminderDays, 3);
    assert.equal(defaults.quietFrom, '21:00');
    assert.equal(defaults.quietTo, '07:00');

    const saved = await put(w.guardian, preferencePath(w.schoolId), {
      expectedVersion: 0, reminderDays: 7, quietFrom: '00:00', quietTo: '23:59',
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.data.version, 1);
    assert.equal(saved.data.reminderDays, 7);
    assert.equal(saved.data.quietNow, true);
    denied(await put(w.guardian, preferencePath(w.schoolId), {
      expectedVersion: 0, reminderDays: 3, quietFrom: '21:00', quietTo: '07:00',
    }), 409);
    denied(await http(preferencePath(w.schoolId), { session: w.teacher }), 404);

    const dueAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const notice = await publish(w, await draft(w, { kind: 'action', dueAt }));
    const teacherReminders = await get(w.teacher, reminderPath(w.schoolId));
    assert.equal(teacherReminders.reminderDays, 7);
    assert.ok(teacherReminders.items.some(item => item.notificationId === notice.id && item.studentName === null));
    const guardianReminders = await get(w.guardian, reminderPath(w.schoolId));
    assert.equal(guardianReminders.quietNow, true);
    const reminder = guardianReminders.items.find(item => item.notificationId === notice.id);
    assert.ok(reminder);
    assert.equal(reminder.studentName.length > 0, true);
    assert.equal(reminder.quietNow, true);

    const today = await get(w.guardian, `/v1/my-today?schoolId=${w.schoolId}`);
    const section = today.sections.find(item => item.key === 'due_reminders');
    assert.ok(section && section.items.some(item => item.title === notice.title));

    await post(w.guardian, `${noticePath(w.schoolId, notice.id)}/responses`, {
      expectedVersion: notice.version, contentVersion: notice.contentVersion,
      studentId: w.studentId, type: 'received', channel: 'online',
    });
    const after = await get(w.guardian, reminderPath(w.schoolId));
    assert.ok(!after.items.some(item => item.notificationId === notice.id), 'a confirmed receipt leaves the reminder list');
    denied(await http(reminderPath(w.schoolId), { session: (await world(ids.schoolB)).teacher }), 404);
  });
});