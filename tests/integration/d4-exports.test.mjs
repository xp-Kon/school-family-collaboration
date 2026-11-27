import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { createHmac } from 'node:crypto';
import { after, describe, test } from 'node:test';
import {
  ids, key, school, http, denied, get, post, database, scoped, quote, drain, closeResources,
} from './d3-helpers.mjs';

// Independent acceptance for FR-15 controlled exports (AT-20 export
// de-authorization). All actors, classes, students and links below are NEW,
// in the runner's temporary cluster. Never repair D1-D3 seed relationships.
const jobsPath = (s, id) => `${school(s)}/export-jobs${id ? `/${id}` : ''}`;
const downloadPath = (s, id) => `${school(s)}/export-jobs/${id}/download`;
const newTables = ['export_jobs'];
const secret = label => `合成FR15-${label}-${key()}`;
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
async function world(schoolId = ids.schoolA, { secondAssignment = false, attendance = false } = {}) {
  return adminWork(schoolId, async client => {
    const classId = key();
    await client.query('INSERT INTO core.classes(school_id,id,name) VALUES ($1,$2,$3)', [schoolId, classId, secret('示例班级')]);
    const actors = [];
    async function actor(role) {
      const id = key(), displayName = secret(role), token = randomBytes(32).toString('hex');
      const csrfToken = createHmac('sha256', token).update('stsf:csrf:v1').digest('hex');
      await client.query('INSERT INTO auth.accounts(id,actor_key,display_name) VALUES ($1,$2,$3)', [id, `fr15-${id}`, displayName]);
      await client.query("INSERT INTO core.memberships(school_id,id,user_id,display_name,role,valid_from) VALUES ($1,$2,$2,$3,$4,now()-interval '1 day')", [schoolId, id, displayName, role]);
      await client.query("INSERT INTO auth.sessions(token_hash,account_id,csrf_hash,expires_at) VALUES ($1,$2,$3,now()+interval '2 hours')", [sha(token), id, sha(csrfToken)]);
      const session = { user: { id, displayName }, csrfToken, cookie: `stsf_session=${token}`, tokenHash: sha(token) };
      actors.push(id);
      return session;
    }
    const teacher = await actor('teacher');
    const teacher2 = await actor('teacher');
    const guardian = await actor('guardian');
    async function assignment(user) {
      await client.query("INSERT INTO core.teaching_assignments(school_id,teacher_id,class_id,active,valid_from) VALUES ($1,$2,$3,true,now()-interval '1 day')", [schoolId, user.user.id, classId]);
    }
    await assignment(teacher);
    if (secondAssignment) await assignment(teacher2);
    const students = [];
    for (const label of ['学生A', '学生B']) {
      const id = key(), name = secret(label);
      await client.query('INSERT INTO core.students(school_id,id,class_id,name) VALUES ($1,$2,$3,$4)', [schoolId, id, classId, name]);
      students.push({ id, name });
    }
    await client.query("INSERT INTO core.guardian_links(school_id,id,guardian_id,student_id,verified,valid_from) VALUES ($1,$2,$3,$4,true,now()-interval '1 day')",
      [schoolId, key(), guardian.user.id, students[0].id]);
    if (attendance) {
      const record = (student, day, kind) => client.query(`INSERT INTO core.attendance_records(school_id,id,student_id,class_id,attendance_date,slot,kind,verification,occurred_at,source,note)
        VALUES ($1,$2,$3,$4,$5::date,'morning',$6,'verified',$7,'合成来源','合成备注')`,
        [schoolId, key(), student.id, classId, day, kind, `${day}T08:30:00+08:00`]);
      await record(students[0], '2026-11-10', 'absent');
      await record(students[1], '2026-11-10', 'arrived');
      await record(students[0], '2026-11-11', 'late');
    }
    return { schoolId, classId, teacher, teacher2, guardian, students, actorIds: actors };
  });
}
function csvRows(csv) {
  return csv.replace(/^\uFEFF/, '').split('\r\n');
}
// fetch's response.text() strips a leading BOM, so the raw bytes are needed to
// prove the download carries one for Excel's UTF-8 detection.
async function downloadRaw(path, session) {
  const response = await fetch(`${process.env.BASE_URL}${path}`, {
    headers: { Origin: process.env.WEB_ORIGIN, Cookie: session.cookie },
    redirect: 'manual', signal: AbortSignal.timeout(20_000),
  });
  return { status: response.status, headers: response.headers, bytes: Buffer.from(await response.arrayBuffer()) };
}
async function jobMetadata(w, jobId) {
  // Column-granted fields only; the payload column is deliberately unselectable.
  return (await scoped(w.teacher, w.schoolId, client => client.query(
    `SELECT jsonb_build_object('id',id,'kind',kind,'scope',scope,'state',state,'version',version) AS row
      FROM core.export_jobs WHERE school_id=$1 AND id=$2`, [w.schoolId, jobId]))).rows;
}

describe('D4 independent FR-15 controlled exports', { concurrency: false }, () => {
  after(closeResources);

  test('class roster: create becomes ready, download streams the restricted CSV, events are acknowledged', async () => {
    const w = await world();
    const view = await post(w.teacher, jobsPath(w.schoolId), { kind: 'class_roster', classId: w.classId });
    assert.equal(view.state, 'ready');
    assert.equal(view.kind, 'class_roster');
    assert.deepEqual(view.scope, { classId: w.classId });
    assert.ok(view.readyAt);
    assert.equal(view.version, 1);
    const listed = await get(w.teacher, jobsPath(w.schoolId));
    const entry = listed.items.find(item => item.id === view.id);
    assert.ok(entry, 'the metadata list shows the job without any payload column');
    assert.equal(entry.state, 'ready');
    const download = await http(downloadPath(w.schoolId, view.id), { session: w.teacher });
    assert.equal(download.status, 200);
    assert.match(download.headers.get('content-type') ?? '', /text\/csv/);
    assert.match(download.headers.get('content-disposition') ?? '', /^attachment; filename="export-class_roster-/);
    const raw = await downloadRaw(downloadPath(w.schoolId, view.id), w.teacher);
    assert.equal(raw.status, 200);
    assert.match(raw.headers.get('content-type') ?? '', /^text\/csv; charset=utf-8$/);
    assert.deepEqual([...raw.bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'the downloaded CSV starts with the UTF-8 BOM');
    assert.ok(raw.bytes.toString('utf8').startsWith('\uFEFF'), 'Excel can detect UTF-8 on download');
    const lines = csvRows(download.data);
    // Rows are ordered by internal student id, so the names are asserted as a set.
    assert.equal(lines[0], 'student_id,class_name,student_name');
    assert.deepEqual(lines.slice(1).map(line => line.split(',')[2]).sort(), w.students.map(student => student.name).sort(),
      'the roster carries exactly this class\'s students');
    assert.ok(lines.slice(1).every(line => line.split(',')[1] === lines[1].split(',')[1]), 'every row names the same class');
    assert.ok(lines.slice(1).every(line => line.split(',').length === 3), 'roster rows carry exactly the three allowed fields');
    assert.ok(lines.some(line => line.includes(w.students[0].name)), 'the roster carries the student names');
    assert.ok(!download.data.includes(w.guardian.user.displayName), 'no guardian or family content travels in the payload');
    const stored = await jobMetadata(w, view.id);
    assert.deepEqual(stored[0].row.scope, { classId: w.classId }, 'scope stays non-content localization only');
    await drain();
    const queued = (await database('admin').query('SELECT event_type,status FROM core.outbox WHERE aggregate_id=$1 ORDER BY event_type', [view.id])).rows;
    assert.deepEqual(queued.map(event => event.event_type), ['export.created', 'export.delivered', 'export.ready']);
    assert.ok(queued.every(event => event.status === 'completed'), 'worker acknowledges every declared export event');
    assert.equal((await database('admin').query('SELECT count(*)::int AS n FROM core.inbox WHERE event_id IN (SELECT id FROM core.outbox WHERE aggregate_id=$1)', [view.id])).rows[0].n, 3);
  });

  test('CSV cells never begin a spreadsheet formula', async () => {
    const w = await world();
    // Imported names are the only caller-controlled roster field, so a name that
    // starts with a formula trigger must be neutralised when it is exported.
    const formulas = ['=1+1', '+1+1', '-1+1', '@SUM(1)', '\t商在'];
    await adminWork(w.schoolId, async client => {
      for (const name of formulas) {
        await client.query('INSERT INTO core.students(school_id,id,class_id,name) VALUES ($1,$2,$3,$4)', [w.schoolId, key(), w.classId, name]);
      }
    });
    const view = await post(w.teacher, jobsPath(w.schoolId), { kind: 'class_roster', classId: w.classId });
    const download = await http(downloadPath(w.schoolId, view.id), { session: w.teacher });
    assert.equal(download.status, 200);
    const lines = csvRows(download.data);
    for (const name of formulas) {
      const line = lines.find(item => item.endsWith(name));
      assert.ok(line, `the imported name ${JSON.stringify(name)} still travels as data`);
      const nameCell = line.split(',')[2];
      assert.equal(nameCell, `'${name}`, 'a leading =, +, -, @ or TAB is neutralised with an apostrophe');
      assert.ok(!['=', '+', '-', '@', '\t'].includes(nameCell[0]), 'no exported cell starts with a formula trigger');
    }
  });

  test('attendance summary: per-day per-kind counts only, no student identity or content', async () => {
    const w = await world(ids.schoolA, { attendance: true });
    const view = await post(w.teacher, jobsPath(w.schoolId),
      { kind: 'attendance_summary', classId: w.classId, dateFrom: '2026-11-10', dateTo: '2026-11-11' });
    assert.equal(view.state, 'ready');
    assert.deepEqual(view.scope, { classId: w.classId, dateFrom: '2026-11-10', dateTo: '2026-11-11' });
    const download = await http(downloadPath(w.schoolId, view.id), { session: w.teacher });
    assert.equal(download.status, 200);
    assert.deepEqual(csvRows(download.data), ['attendance_date,kind,count',
      '2026-11-10,absent,1', '2026-11-10,arrived,1', '2026-11-11,late,1']);
    for (const student of w.students) {
      assert.ok(!download.data.includes(student.id) && !download.data.includes(student.name),
        'the summary never carries student internal IDs or names');
    }
    const after = await get(w.teacher, jobsPath(w.schoolId, view.id));
    assert.equal(after.state, 'delivered', 'the first download marks the job delivered');
    assert.equal(after.version, 2);
    const again = await http(downloadPath(w.schoolId, view.id), { session: w.teacher });
    assert.equal(again.status, 200, 're-download stays available while authorization holds');
    const events = (await database('admin').query('SELECT event_type FROM core.outbox WHERE aggregate_id=$1 ORDER BY event_type', [view.id])).rows.map(row => row.event_type);
    assert.deepEqual(events, ['export.created', 'export.delivered', 'export.ready']);
  });

  test('idempotency replay and conflicts; malformed inputs fail closed before effects', async () => {
    const w = await world();
    const body = { kind: 'class_roster', classId: w.classId };
    const replayKey = key();
    const first = await post(w.teacher, jobsPath(w.schoolId), body, replayKey);
    const replayed = await post(w.teacher, jobsPath(w.schoolId), body, replayKey);
    assert.deepEqual(replayed, first, 'same key replays identically');
    const listed = await get(w.teacher, jobsPath(w.schoolId));
    assert.equal(listed.items.filter(item => item.id === first.id).length, 1, 'replay writes no second job');
    denied(await request(w.teacher, jobsPath(w.schoolId),
      { kind: 'attendance_summary', classId: w.classId, dateFrom: '2026-11-10', dateTo: '2026-11-11' }, { idempotencyKey: replayKey }), 409,
      [], 'a different body under the same key conflicts');
    denied(await http(jobsPath(w.schoolId), { session: w.teacher, method: 'POST', body, idempotencyKey: null }), 400, [], 'the idempotency key is required');
    denied(await http(jobsPath(w.schoolId), { session: w.teacher, method: 'POST', body, idempotencyKey: 'x'.repeat(129) }), 400);
    denied(await request(w.teacher, jobsPath(w.schoolId), { kind: 'class_roster', classId: w.classId, dateFrom: '2026-11-10' }), 400, [], 'roster must not carry a date range');
    denied(await request(w.teacher, jobsPath(w.schoolId), { kind: 'attendance_summary', classId: w.classId }), 400, [], 'summary requires the date range');
    denied(await request(w.teacher, jobsPath(w.schoolId),
      { kind: 'attendance_summary', classId: w.classId, dateFrom: '2026-01-01', dateTo: '2026-06-30' }), 400, [], 'the summary window is bounded');
    denied(await request(w.teacher, jobsPath(w.schoolId), { kind: 'class_roster', classId: key() }), 404, [], 'a class the teacher does not teach is invisible');
    denied(await request(w.teacher, jobsPath(w.schoolId),
      { kind: 'attendance_summary', classId: key(), dateFrom: '2026-11-10', dateTo: '2026-11-11' }), 404);
  });

  test('AT-20: download re-authorizes per call — membership or assignment revocation closes delivery', async () => {
    const w = await world();
    const job = await post(w.teacher, jobsPath(w.schoolId), { kind: 'class_roster', classId: w.classId });
    assert.equal((await http(downloadPath(w.schoolId, job.id), { session: w.teacher })).status, 200);
    await adminWork(w.schoolId, client => client.query(
      "UPDATE core.memberships SET valid_to=now()-interval '1 hour' WHERE school_id=$1 AND user_id=$2", [w.schoolId, w.teacher.user.id]));
    denied(await http(downloadPath(w.schoolId, job.id), { session: w.teacher }), 404, [],
      'a departed teacher loses download authorization even for their own job');
    // Separately: keeping the membership but revoking the class assignment also closes delivery.
    const other = await world(ids.schoolB);
    const otherJob = await post(other.teacher, jobsPath(other.schoolId), { kind: 'class_roster', classId: other.classId });
    assert.equal((await http(downloadPath(other.schoolId, otherJob.id), { session: other.teacher })).status, 200);
    await adminWork(other.schoolId, client => client.query(
      "UPDATE core.teaching_assignments SET valid_to=now()-interval '1 hour' WHERE school_id=$1 AND teacher_id=$2 AND class_id=$3",
      [other.schoolId, other.teacher.user.id, other.classId]));
    denied(await http(downloadPath(other.schoolId, otherJob.id), { session: other.teacher }), 404, [],
      'losing the current teaching relationship closes the export');
  });

  test('visibility walls: cross-school 404, guardians excluded, metadata vs content split', async () => {
    const w = await world(), other = await world(ids.schoolB);
    const job = await post(w.teacher, jobsPath(w.schoolId), { kind: 'class_roster', classId: w.classId });
    denied(await http(downloadPath(other.schoolId, job.id), { session: other.teacher }), 404, [], 'school B cannot download school A exports');
    denied(await request(other.teacher, jobsPath(w.schoolId), { kind: 'class_roster', classId: w.classId }), 404, [], 'cross-school creation is invisible');
    denied(await http(jobsPath(other.schoolId), { session: w.teacher }), 404, [], 'cross-school listing is invisible');
    const entry = await get(w.teacher2, jobsPath(w.schoolId, job.id));
    assert.equal(entry.id, job.id, 'same-school teachers share the metadata; only the download is class-scoped');
    const colleagueList = await get(w.teacher2, jobsPath(w.schoolId));
    assert.ok(colleagueList.items.some(item => item.id === job.id), 'same-school teachers see the metadata list');
    denied(await request(w.guardian, jobsPath(w.schoolId), { kind: 'class_roster', classId: w.classId }), 404, [], 'guardians can never create export jobs');
    denied(await http(downloadPath(w.schoolId, job.id), { session: w.guardian }), 404, [], 'guardians can never download export content');
    const guardianList = await get(w.guardian, jobsPath(w.schoolId));
    assert.ok(!guardianList.items.some(item => item.id === job.id), 'the guardian sees no foreign export metadata');
    denied(await http(`${school(w.schoolId)}/export-jobs/${key()}/download`, { session: w.teacher }), 404, [], 'unknown job ids get the uniform result');
  });

  test('new table FORCE RLS with composite tenant FK; no direct payload read or mutation bypass', async () => {
    const w = await world();
    const job = await post(w.teacher, jobsPath(w.schoolId), { kind: 'class_roster', classId: w.classId });
    const catalog = (await database('admin').query(`SELECT c.relname,c.relrowsecurity,c.relforcerowsecurity,
      has_table_privilege('stsf_worker',c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE') AS worker_any,
      has_table_privilege('stsf_app',c.oid,'INSERT,UPDATE,DELETE,TRUNCATE') AS app_mutate,
      has_table_privilege('stsf_app',c.oid,'SELECT') AS app_table_select,
      has_column_privilege('stsf_app',c.oid,'export_payload','SELECT') AS app_payload_select,
      has_column_privilege('stsf_app',c.oid,'id','SELECT') AS app_meta_select
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='core' AND c.relname=ANY($1::text[])`, [newTables])).rows;
    assert.equal(catalog.length, newTables.length);
    for (const table of catalog) {
      assert.equal(table.relrowsecurity, true);
      assert.equal(table.relforcerowsecurity, true);
      assert.equal(table.worker_any, false, `${table.relname} is fully invisible to the worker`);
      assert.equal(table.app_mutate, false, `${table.relname} has no direct mutation grant: the command is the single write path`);
      assert.equal(table.app_table_select, false, 'only the metadata column grant exists');
      assert.equal(table.app_meta_select, true);
      assert.equal(table.app_payload_select, false, 'frozen export content is not selectable through the table');
    }
    const constraints = (await database('admin').query(`SELECT con.conname,
      ARRAY_TO_STRING(ARRAY(SELECT a.attname FROM unnest(con.conkey) AS k(attnum) JOIN pg_attribute a ON a.attrelid=con.conrelid AND a.attnum=k.attnum ORDER BY k.attnum), ',') AS local_columns,
      ARRAY_TO_STRING(ARRAY(SELECT a.attname FROM unnest(con.confkey) AS k(attnum) JOIN pg_attribute a ON a.attrelid=con.conrelid AND a.attnum=k.attnum ORDER BY k.attnum), ',') AS referenced_columns
      FROM pg_constraint con JOIN pg_class c ON c.oid=con.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='core' AND c.relname=ANY($1::text[]) AND con.contype='f'`, [newTables])).rows;
    assert.ok(constraints.length >= 1);
    for (const fk of constraints) {
      assert.equal(fk.local_columns.split(',')[0], 'school_id', fk.conname);
      assert.equal(fk.referenced_columns.split(',')[0], 'school_id', fk.conname);
    }
    const functions = (await database('admin').query(`SELECT p.proname,p.prosecdef,p.proconfig,
      has_function_privilege('stsf_worker',p.oid,'EXECUTE') AS worker_execute,
      has_function_privilege('stsf_app',p.oid,'EXECUTE') AS app_execute
      FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
      WHERE n.nspname='core' AND p.proname IN ('export_command','export_emit','export_job_payload')`)).rows;
    assert.equal(functions.length, 3);
    for (const fn of functions) {
      assert.equal(fn.worker_execute, false);
      assert.ok(fn.proconfig.some(value => /^search_path=pg_catalog,\s*core$/.test(value)));
    }
    for (const name of ['export_command', 'export_job_payload']) {
      const fn = functions.find(entry => entry.proname === name);
      assert.equal(fn.app_execute, true);
      assert.equal(fn.prosecdef, true);
    }
    assert.equal(functions.find(fn => fn.proname === 'export_emit').app_execute, false, 'the emit helper stays private');
    await assert.rejects(scoped(w.teacher, w.schoolId, client => client.query(
      'SELECT export_payload FROM core.export_jobs'), 'app'),
      error => error.code === '42501', 'the payload column has no runtime SELECT grant');
    await assert.rejects(scoped(w.teacher, w.schoolId, client => client.query(
      "UPDATE core.export_jobs SET state='delivered' WHERE school_id=$1 AND id=$2", [w.schoolId, job.id]), 'app'),
      error => error.code === '42501', 'no direct table-write bypass exists');
    await assert.rejects(scoped(w.teacher, w.schoolId, client => client.query(
      'DELETE FROM core.export_jobs'), 'app'), error => error.code === '42501');
    await assert.rejects(scoped(w.teacher, w.schoolId, client => client.query(
      'SELECT id FROM core.export_jobs'), 'worker'), error => error.code === '42501', 'the worker cannot read export jobs');
  });
});
