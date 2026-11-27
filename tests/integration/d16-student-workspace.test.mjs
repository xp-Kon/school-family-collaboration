import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { after, describe, test } from 'node:test';
import { ids, key, school, http, denied, get, post, database, closeResources } from './d3-helpers.mjs';

const secret = label => `合成SW-${label}-${key()}`;
const sha = value => createHash('sha256').update(value).digest('hex');
const workspacePath = s => `${school(s)}/student-self/workspace`;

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
      await client.query('INSERT INTO auth.accounts(id,actor_key,display_name) VALUES ($1,$2,$3)', [id, `sw-${id}`, displayName]);
      await client.query("INSERT INTO core.memberships(school_id,id,user_id,display_name,role,valid_from) VALUES ($1,$2,$2,$3,$4,now()-interval '1 day')", [schoolId, id, displayName, role]);
      await client.query('INSERT INTO auth.sessions(token_hash,account_id,csrf_hash,expires_at) VALUES ($1,$2,$3,now()+interval \'2 hours\')', [sha(token), id, sha(csrfToken)]);
      return { user: { id, displayName }, csrfToken, cookie: `stsf_session=${token}` };
    }
    const teacher = await actor('teacher');
    const student = await actor('student');
    const studentId = key(), otherStudentId = key();
    const studentName = secret('本人'), otherName = secret('同学');
    await client.query('INSERT INTO core.students(school_id,id,class_id,name) VALUES ($1,$2,$3,$4)', [schoolId, studentId, classId, studentName]);
    await client.query('INSERT INTO core.students(school_id,id,class_id,name) VALUES ($1,$2,$3,$4)', [schoolId, otherStudentId, classId, otherName]);
    await client.query('INSERT INTO core.student_accounts(school_id,student_id,user_id) VALUES ($1,$2,$3)', [schoolId, studentId, student.user.id]);
    await client.query('INSERT INTO core.teaching_assignments(school_id,teacher_id,class_id) VALUES ($1,$2,$3)', [schoolId, teacher.user.id, classId]);
    return { schoolId, classId, teacher, student, studentId, otherStudentId, studentName };
  });
}

describe('D16 student self-service workspace', { concurrency: false }, () => {
  after(closeResources);

  test('a bound student sees own attendance, homework score, growth and class notices only', async () => {
    const w = await world();
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
    const attendanceId = key();
    await database('admin').query(`INSERT INTO core.attendance_records
      (school_id,id,student_id,class_id,attendance_date,slot,kind,verification,occurred_at,source,note)
      VALUES ($1,$2,$3,$4,$5::date,'morning','arrived','verified',now(),$6,'')`,
      [w.schoolId, attendanceId, w.studentId, w.classId, today, secret('来源')]);
    const otherAttendance = key();
    await database('admin').query(`INSERT INTO core.attendance_records
      (school_id,id,student_id,class_id,attendance_date,slot,kind,verification,occurred_at,source,note)
      VALUES ($1,$2,$3,$4,$5::date,'afternoon','absent','pending',now(),$6,'')`,
      [w.schoolId, otherAttendance, w.otherStudentId, w.classId, today, secret('来源')]);
    const tomorrow = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' })
      .format(new Date(Date.now() + 24 * 60 * 60 * 1000));
    const assignment = await post(w.teacher, `${school(w.schoolId)}/homework-assignments`, {
      classId: w.classId, subject: '数学', title: secret('作业'), dueFrom: today, dueTo: tomorrow,
      minutesMin: 20, minutesMax: 30,
    });
    await database('admin').query(`INSERT INTO core.homework_scores
      (school_id,id,assignment_id,student_id,score,comment,recorded_by)
      VALUES ($1,$2,$3,$4,88,$5,$6)`,
      [w.schoolId, key(), assignment.id, w.studentId, secret('评语'), w.teacher.user.id]);
    await database('admin').query(`INSERT INTO core.growth_entries
      (school_id,id,student_id,class_id,kind,title,text,occurred_at,recorded_by)
      VALUES ($1,$2,$3,$4,'work',$5,$6,now(),$7)`,
      [w.schoolId, key(), w.studentId, w.classId, secret('成长标题'), secret('成长正文'), w.teacher.user.id]);
    const notice = await post(w.teacher, `${school(w.schoolId)}/notifications`, {
      title: secret('班级通知'), body: secret('通知正文'), kind: 'information', classId: w.classId, dueAt: null,
    });
    await post(w.teacher, `${school(w.schoolId)}/notifications/${notice.id}/publish`, { expectedVersion: notice.version });

    const view = await get(w.student, workspacePath(w.schoolId));
    assert.equal(view.student.id, w.studentId);
    assert.equal(view.student.name, w.studentName);
    assert.ok(view.attendance.some(row => row.id === attendanceId));
    assert.ok(!view.attendance.some(row => row.id === otherAttendance));
    const homework = view.homework.find(row => row.assignmentId === assignment.id);
    assert.equal(homework.score, 88);
    assert.ok(view.growth.some(row => row.title.length > 0));
    assert.ok(view.notices.some(row => row.id === notice.id));
    assert.equal(JSON.stringify(view).includes(secret('不存在')), false);

    denied(await http(workspacePath(w.schoolId), { session: w.teacher }), 404);
    denied(await http(workspacePath(ids.schoolB), { session: w.student }), 404);
  });
});