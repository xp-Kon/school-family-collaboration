import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { after, describe, test } from 'node:test';
import { ids, key, school, http, denied, get, post, database, drain, closeResources } from './d3-helpers.mjs';

const secret = label => `合成S-${label}-${key()}`;
const sha = value => createHash('sha256').update(value).digest('hex');
const schoolDay = offset => new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
}).format(new Date(Date.now() + offset * 86_400_000));
const assignmentPath = (s, id) => `${school(s)}/homework-assignments${id ? `/${id}` : ''}`;
const scorePath = (s, id, suffix = '') => `${assignmentPath(s, id)}/scores${suffix}`;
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
    const classId = key(), otherClassId = key();
    for (const id of [classId, otherClassId]) await client.query('INSERT INTO core.classes(school_id,id,name) VALUES ($1,$2,$3)', [schoolId, id, secret('班级')]);
    async function actor(role) {
      const id = key(), displayName = secret(role), token = randomBytes(32).toString('hex');
      const csrfToken = createHmac('sha256', token).update('stsf:csrf:v1').digest('hex');
      await client.query('INSERT INTO auth.accounts(id,actor_key,display_name) VALUES ($1,$2,$3)', [id, `s11-${id}`, displayName]);
      await client.query("INSERT INTO core.memberships(school_id,id,user_id,display_name,role,valid_from) VALUES ($1,$2,$2,$3,$4,now()-interval '1 day')", [schoolId, id, displayName, role]);
      await client.query('INSERT INTO auth.sessions(token_hash,account_id,csrf_hash,expires_at) VALUES ($1,$2,$3,now()+interval \'2 hours\')', [sha(token), id, sha(csrfToken)]);
      return { user: { id, displayName }, csrfToken, cookie: `stsf_session=${token}` };
    }
    const teacher = await actor('teacher'), otherTeacher = await actor('teacher');
    const guardian = await actor('guardian'), otherGuardian = await actor('guardian');
    const name1 = secret('学生一'), name2 = secret('学生二');
    const student1 = key(), student2 = key();
    await client.query('INSERT INTO core.students(school_id,id,class_id,name) VALUES ($1,$2,$3,$4)', [schoolId, student1, classId, name1]);
    await client.query('INSERT INTO core.students(school_id,id,class_id,name) VALUES ($1,$2,$3,$4)', [schoolId, student2, classId, name2]);
    await client.query('INSERT INTO core.guardian_links(school_id,id,guardian_id,student_id,verified) VALUES ($1,$2,$3,$4,true)', [schoolId, key(), guardian.user.id, student1]);
    await client.query('INSERT INTO core.guardian_links(school_id,id,guardian_id,student_id,verified) VALUES ($1,$2,$3,$4,true)', [schoolId, key(), otherGuardian.user.id, student2]);
    await client.query('INSERT INTO core.teaching_assignments(school_id,teacher_id,class_id) VALUES ($1,$2,$3)', [schoolId, teacher.user.id, classId]);
    return { schoolId, classId, otherClassId, teacher, otherTeacher, guardian, otherGuardian, student1, student2, name1, name2 };
  });
}
async function publishedAssignment(w) {
  return post(w.teacher, assignmentPath(w.schoolId), {
    classId: w.classId, subject: '数学', title: secret('成绩作业'), dueFrom: schoolDay(0), dueTo: schoolDay(2),
    minutesMin: 20, minutesMax: 30,
  });
}

describe('D11 homework score import', { concurrency: false }, () => {
  after(closeResources);

  test('preview, import and read scores with strict class/guardian scope', async () => {
    const w = await world();
    const assignment = await publishedAssignment(w);
    const text = `${w.name1},88,进步明显\n${w.name2},92`;
    const preview = await post(w.teacher, scorePath(w.schoolId, assignment.id, '/preview'), { text });
    assert.equal(preview.ready, true);
    assert.equal(preview.rows.length, 2);
    assert.match(preview.hash, /^[0-9a-f]{64}$/);
    assert.deepEqual(preview.errors, []);

    denied(await request(w.teacher, scorePath(w.schoolId, assignment.id, '/import'), { text, hash: '0'.repeat(64) }), 409);
    const imported = await post(w.teacher, scorePath(w.schoolId, assignment.id, '/import'), { text, hash: preview.hash });
    assert.equal(imported.imported, 2);
    const again = await post(w.teacher, scorePath(w.schoolId, assignment.id, '/import'), { text, hash: preview.hash });
    assert.equal(again.imported, 2, 'the command is an upsert and remains idempotent for the same key');

    const teacherList = await get(w.teacher, scorePath(w.schoolId, assignment.id));
    assert.equal(teacherList.items.length, 2);
    const guardianList = await get(w.guardian, scorePath(w.schoolId, assignment.id));
    assert.deepEqual(guardianList.items.map(item => item.studentId), [w.student1]);
    denied(await http(scorePath(w.schoolId, assignment.id), { session: w.otherTeacher }), 404);
    denied(await request(w.otherTeacher, scorePath(w.schoolId, assignment.id, '/preview'), { text }), 404);
    denied(await request(w.guardian, scorePath(w.schoolId, assignment.id, '/import'), { text, hash: preview.hash }), 404);
    denied(await http(scorePath(w.schoolId, assignment.id), { session: (await world(ids.schoolB)).teacher }), 404);

    const invalid = await post(w.teacher, scorePath(w.schoolId, assignment.id, '/preview'), {
      text: `${w.name1},101\n未知学生,80\n${w.name1},90`,
    });
    assert.equal(invalid.ready, false);
    assert.ok(invalid.errors.length >= 2);
    denied(await request(w.teacher, scorePath(w.schoolId, assignment.id, '/import'), { text: '未知学生,80', hash: preview.hash }), 400);

    const secondText = `${w.name1},95,复核后提高\n${w.name2},92`;
    const secondPreview = await post(w.teacher, scorePath(w.schoolId, assignment.id, '/preview'), { text: secondText });
    assert.equal(secondPreview.ready, true);
    await post(w.teacher, scorePath(w.schoolId, assignment.id, '/import'), { text: secondText, hash: secondPreview.hash });
    const updated = (await get(w.teacher, scorePath(w.schoolId, assignment.id))).items.find(item => item.studentId === w.student1);
    assert.equal(updated.score, 95);
    assert.ok(updated.version >= 2);

    const events = (await database('admin').query(
      `SELECT payload FROM core.outbox WHERE school_id=$1 AND aggregate_id=$2 AND event_type='homework.scores_imported'`,
      [w.schoolId, assignment.id])).rows;
    assert.ok(events.length >= 1);
    const serialized = JSON.stringify(events);
    assert.ok(!serialized.includes(w.name1), 'import events stay metadata-only: 不含学生姓名');
    // 不能用 includes('95') 判分数字段：uuid 与时间戳里出现 95 就会误报。
    for (const row of events) assert.ok(!/"score"\s*:\s*95/.test(JSON.stringify(row.payload)), 'import events stay metadata-only: 不含分数值');
    await drain();
  });
});