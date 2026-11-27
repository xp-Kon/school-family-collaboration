import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { after, describe, test } from 'node:test';
import {
  ids, key, school, http, denied, get, post, database, scoped, quote, drain, closeResources,
} from './d3-helpers.mjs';

// Independent acceptance for FR-15 controlled student imports (AT-19). Actors,
// classes and names below are NEW rows in the runner's temporary cluster. The
// flow is two-step: analyze returns a deterministic preview hash, commit must
// present the same hash or the change is rejected without side effects.
const jobsPath = (s) => `${school(s)}/import-jobs`;
const analyzePath = (s) => `${school(s)}/import-jobs/analyze`;
const secret = label => `合成FR15导入-${label}-${key()}`;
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
    const classId = key(), otherClassId = key();
    for (const [id, label] of [[classId, '导入班级'], [otherClassId, '未任教班级']]) {
      await client.query('INSERT INTO core.classes(school_id,id,name) VALUES ($1,$2,$3)', [schoolId, id, secret(label)]);
    }
    const actors = [];
    async function actor(role) {
      const id = key(), displayName = secret(role), token = randomBytes(32).toString('hex');
      const csrfToken = createHmac('sha256', token).update('stsf:csrf:v1').digest('hex');
      await client.query('INSERT INTO auth.accounts(id,actor_key,display_name) VALUES ($1,$2,$3)', [id, `fr15i-${id}`, displayName]);
      await client.query("INSERT INTO core.memberships(school_id,id,user_id,display_name,role,valid_from) VALUES ($1,$2,$2,$3,$4,now()-interval '1 day')", [schoolId, id, displayName, role]);
      await client.query("INSERT INTO auth.sessions(token_hash,account_id,csrf_hash,expires_at) VALUES ($1,$2,$3,now()+interval '2 hours')", [sha(token), id, sha(csrfToken)]);
      const session = { user: { id, displayName }, csrfToken, cookie: `stsf_session=${token}`, tokenHash: sha(token) };
      actors.push(id);
      return session;
    }
    const teacher = await actor('teacher');
    const teacher2 = await actor('teacher');
    const guardian = await actor('guardian');
    await client.query("INSERT INTO core.teaching_assignments(school_id,teacher_id,class_id,active,valid_from) VALUES ($1,$2,$3,true,now()-interval '1 day')",
      [schoolId, teacher.user.id, classId]);
    return { schoolId, classId, otherClassId, teacher, teacher2, guardian, actorIds: actors };
  });
}
async function roster(w, classId = w.classId, session = w.teacher) {
  return (await scoped(session, w.schoolId, client => client.query(
    `SELECT id,name FROM core.students WHERE school_id=$1 AND class_id=$2 ORDER BY name`, [w.schoolId, classId]))).rows;
}
async function jobRows(w, classId = w.classId) {
  return (await database('admin').query('SELECT to_jsonb(t) AS row FROM core.import_jobs t WHERE school_id=$1 AND class_id=$2',
    [w.schoolId, classId])).rows.map(row => row.row);
}
async function effects(w, jobId) {
  const result = {};
  for (const table of ['audit_events', 'outbox', 'idempotency_keys']) {
    const clause = table === 'idempotency_keys' ? 'actor_id=ANY($1::uuid[])' : 'aggregate_id=$1';
    result[table] = (await database('admin').query(`SELECT to_jsonb(t) AS row FROM core.${quote(table)} t WHERE ${clause} ORDER BY to_jsonb(t)::text`,
      [table === 'idempotency_keys' ? w.actorIds : jobId])).rows.map(row => row.row);
  }
  return result;
}

describe('D4 independent FR-15 controlled imports', { concurrency: false }, () => {
  after(closeResources);

  test('analyze then commit: skips are counted, students are created, the metadata log and events agree', async () => {
    const w = await world();
    const names = ['王小明', '李小红', '王小明', '赵小刚', '孙小美'];
    const details = names.map(name => ({ name: name === '王小明' ? ' 王小明 ' : name }));
    const analysis = await post(w.teacher, analyzePath(w.schoolId), { classId: w.classId, rows: details });
    assert.match(analysis.previewHash, /^[0-9a-f]{64}$/);
    assert.equal(analysis.willCreate, 4);
    assert.deepEqual(analysis.errors, []);
    assert.deepEqual(analysis.skipped.map(item => item.index), [2], 'the repeated name keeps its first occurrence');
    assert.ok(analysis.skipped[0].reason.length > 0);
    assert.deepEqual(await roster(w), [], 'preflight writes nothing');

    const job = await post(w.teacher, jobsPath(w.schoolId), { classId: w.classId, rows: details, previewHash: analysis.previewHash });
    assert.equal(job.status, 'applied');
    assert.equal(job.rowCount, 5);
    assert.equal(job.createdCount, 4);
    assert.equal(job.skippedCount, 1);
    assert.equal(job.previewHash, analysis.previewHash);
    assert.equal(job.classId, w.classId);
    assert.equal(job.createdBy, w.teacher.user.id);
    assert.equal(job.version, 1);

    assert.deepEqual((await roster(w)).map(row => row.name).sort(), ['王小明', '李小红', '赵小刚', '孙小美'].sort());
    const stored = await jobRows(w);
    assert.equal(stored.length, 1);
    assert.equal(stored[0].row_count, 5);
    assert.equal(stored[0].created_count, 4);
    assert.equal(stored[0].skipped_count, 1);
    assert.equal(stored[0].preview_hash, analysis.previewHash);

    const colleague = await get(w.teacher2, jobsPath(w.schoolId));
    assert.ok(colleague.items.some(item => item.id === job.id), 'same-school teachers read the import log');
    assert.equal(colleague.items.find(item => item.id === job.id).skippedCount, 1);

    const written = await effects(w, job.id);
    assert.equal(written.audit_events.length, 1);
    assert.equal(written.audit_events[0].action, 'import.applied');
    assert.equal(written.audit_events[0].aggregate_version, 1);
    assert.match(written.audit_events[0].request_id, /^[0-9a-f-]{36}$/, 'audit rows always carry the request id');
    assert.deepEqual(written.outbox.map(event => event.event_type), ['import.applied']);
    for (const value of Object.values(written).flat()) {
      assert.ok(!JSON.stringify(value).includes('王小明'), 'audit, outbox and idempotency stay metadata-only');
    }
    await drain();
    const queued = (await database('admin').query('SELECT status FROM core.outbox WHERE aggregate_id=$1', [job.id])).rows;
    assert.deepEqual(queued.map(event => event.status), ['completed'], 'the worker acknowledges import.applied');
    assert.equal((await database('admin').query('SELECT count(*)::int AS n FROM core.inbox WHERE event_id IN (SELECT id FROM core.outbox WHERE aggregate_id=$1)', [job.id])).rows[0].n, 1);
  });

  test('wrong school, unknown class and untaught class are uniformly invisible with zero side effects', async () => {
    const w = await world(), other = await world(ids.schoolB);
    const rows = [{ name: secret('跨校名字') }];
    const bodies = [
      { classId: other.classId, rows },
      { classId: w.otherClassId, rows },
      { classId: key(), rows },
    ];
    for (const body of bodies) {
      denied(await request(w.teacher, analyzePath(w.schoolId), body), 404, [], 'analyze never reveals class scope');
      denied(await request(w.teacher, jobsPath(w.schoolId), { ...body, previewHash: sha('x') }), 404, [], 'commit never reveals class scope');
    }
    denied(await request(other.teacher, analyzePath(w.schoolId), { classId: w.classId, rows }), 404, [], 'a cross-school teacher gets nothing from school A');
    denied(await request(other.teacher, jobsPath(w.schoolId), { classId: w.classId, rows, previewHash: sha('x') }), 404);
    denied(await http(jobsPath(w.schoolId), { session: other.teacher }), 404);
    denied(await http(jobsPath(ids.schoolB), { session: w.teacher }), 404);
    assert.deepEqual(await jobRows(w), [], 'no import job is written for any denied class');
    assert.deepEqual(await jobRows(w, w.otherClassId), []);
    assert.deepEqual(await roster(w), [], 'no student is created by a denied commit');
    assert.equal((await database('admin').query(
      "SELECT count(*)::int AS n FROM core.audit_events WHERE action='import.applied' AND school_id=$1 AND actor_id=ANY($2::uuid[])",
      [w.schoolId, w.actorIds])).rows[0].n, 0);
  });

  test('a changed preview hash is a 409 with no students, jobs, audit or idempotency rows', async () => {
    const w = await world();
    const rows = [{ name: secret('预检甲') }];
    const analysis = await post(w.teacher, analyzePath(w.schoolId), { classId: w.classId, rows });
    const changed = [...rows, { name: secret('预检乙') }];
    const deniedResult = denied(await request(w.teacher, jobsPath(w.schoolId), { classId: w.classId, rows: changed, previewHash: analysis.previewHash }), 409, [], 'changed content must not be imported silently');
    assert.match(deniedResult.message, /重新分析/);
    assert.deepEqual(await roster(w), []);
    assert.deepEqual(await jobRows(w), []);
    assert.equal((await database('admin').query(
      "SELECT count(*)::int AS n FROM core.audit_events WHERE action='import.applied' AND school_id=$1 AND actor_id=ANY($2::uuid[])",
      [w.schoolId, w.actorIds])).rows[0].n, 0);
    assert.equal((await database('admin').query(
      "SELECT count(*)::int AS n FROM core.idempotency_keys WHERE action='POST /import-jobs' AND actor_id=$1", [w.teacher.user.id])).rows[0].n, 0);
  });

  test('overlong batches and malformed rows are 400; recoverable row errors are explicit and block commit', async () => {
    const w = await world();
    const tooMany = Array.from({ length: 201 }, (_, index) => ({ name: `学生${index}` }));
    for (const body of [
      { classId: w.classId, rows: tooMany },
      { classId: w.classId, rows: [] },
      { classId: w.classId, rows: [{ name: '' }] },
      { classId: w.classId, rows: [{ name: 'x'.repeat(101) }] },
      { classId: w.classId, rows: [{ name: 'ok', extra: true }] },
      { classId: w.classId, rows: 'not-a-list' },
      { classId: 'not-a-uuid', rows: [{ name: 'ok' }] },
    ]) {
      denied(await request(w.teacher, analyzePath(w.schoolId), body), 400, [], 'request shape is validated before any write');
    }
    const mixed = [{ name: '   ' }, { name: '  张三  ' }, { name: '张三' }];
    const analysis = await post(w.teacher, analyzePath(w.schoolId), { classId: w.classId, rows: mixed });
    assert.deepEqual(analysis.errors.map(item => item.index), [0], 'blank-after-trim rows are recoverable errors');
    assert.deepEqual(analysis.skipped.map(item => item.index), [2]);
    assert.equal(analysis.willCreate, 1);
    denied(await request(w.teacher, jobsPath(w.schoolId), { classId: w.classId, rows: mixed, previewHash: analysis.previewHash }), 400, [],
      'a batch with any unusable row is never partially imported');
    assert.deepEqual(await roster(w), []);
    assert.deepEqual(await jobRows(w), []);
  });

  test('duplicate reconciliation is exact: only first occurrences are created and every skip is addressable', async () => {
    const w = await world();
    const nameA = secret('甲'), nameB = secret('乙'), nameC = secret('丙');
    const rows = [{ name: nameA }, { name: nameB }, { name: nameA }, { name: nameC }, { name: nameB }];
    const analysis = await post(w.teacher, analyzePath(w.schoolId), { classId: w.classId, rows });
    assert.deepEqual(analysis.skipped.map(item => item.index), [2, 4]);
    const job = await post(w.teacher, jobsPath(w.schoolId), { classId: w.classId, rows, previewHash: analysis.previewHash });
    assert.equal(job.rowCount, 5);
    assert.equal(job.createdCount, 3);
    assert.equal(job.skippedCount, 2);
    const created = await roster(w);
    assert.deepEqual(created.map(row => row.name).sort(), [nameA, nameB, nameC].sort());
    assert.equal((await database('admin').query(
      "SELECT count(*)::int AS n FROM core.students WHERE school_id=$1 AND class_id=$2 AND name=$3", [w.schoolId, w.classId, nameA])).rows[0].n, 1);
  });

  test('idempotent replay returns the same job without duplicate students, jobs or events', async () => {
    const w = await world();
    const rows = [{ name: secret('幂等甲') }, { name: secret('幂等乙') }];
    const analysis = await post(w.teacher, analyzePath(w.schoolId), { classId: w.classId, rows });
    const body = { classId: w.classId, rows, previewHash: analysis.previewHash };
    const commitKey = key();
    const first = await post(w.teacher, jobsPath(w.schoolId), body, commitKey);
    const snapshot = await effects(w, first.id);
    assert.deepEqual(await post(w.teacher, jobsPath(w.schoolId), body, commitKey), first, 'same key and body replay the stored result');
    assert.deepEqual(await effects(w, first.id), snapshot, 'replay writes nothing');
    assert.equal((await roster(w)).length, 2);
    assert.equal((await jobRows(w)).length, 1);
    const other = [...rows, { name: secret('幂等丙') }];
    const otherAnalysis = await post(w.teacher, analyzePath(w.schoolId), { classId: w.classId, rows: other });
    denied(await request(w.teacher, jobsPath(w.schoolId), { ...body, rows: other, previewHash: otherAnalysis.previewHash }, { idempotencyKey: commitKey }), 409, [],
      'the same key with different content conflicts');
    for (const idempotencyKey of [null, '', 'x'.repeat(129)]) {
      denied(await request(w.teacher, jobsPath(w.schoolId), body, { idempotencyKey }), 400, [], 'a malformed key fails closed');
    }
    assert.equal((await roster(w)).length, 2, 'denied replays never create students');
  });

  test('guardians are wholly excluded; SQL row visibility is teacher-only and tenant-scoped', async () => {
    const w = await world(), other = await world(ids.schoolB);
    const rows = [{ name: secret('权限甲') }];
    const analysis = await post(w.teacher, analyzePath(w.schoolId), { classId: w.classId, rows });
    denied(await request(w.guardian, analyzePath(w.schoolId), { classId: w.classId, rows }), 404, [], 'guardians cannot preflight imports');
    denied(await request(w.guardian, jobsPath(w.schoolId), { classId: w.classId, rows, previewHash: analysis.previewHash }), 404, [], 'guardians cannot commit imports');
    denied(await http(jobsPath(w.schoolId), { session: w.guardian }), 404, [], 'guardians cannot read the import log');
    denied(await http(`${jobsPath(w.schoolId)}?limit=51`, { session: w.teacher }), 400, [], 'list paging is bounded');
    const job = await post(w.teacher, jobsPath(w.schoolId), { classId: w.classId, rows, previewHash: analysis.previewHash });
    const teacherRows = await scoped(w.teacher2, w.schoolId, client => client.query(
      'SELECT id,school_id FROM core.import_jobs WHERE school_id=$1', [w.schoolId]));
    assert.ok(teacherRows.rows.some(row => row.id === job.id), 'same-school teachers see rows through RLS');
    assert.deepEqual((await scoped(w.guardian, w.schoolId, client => client.query('SELECT id FROM core.import_jobs'))).rows, [], 'guardians see zero rows');
    assert.deepEqual((await scoped(other.teacher, other.schoolId, client => client.query(
      'SELECT id FROM core.import_jobs WHERE school_id=$1', [w.schoolId]))).rows, [], 'a foreign tenant context cannot read school A rows');
  });

  test('catalog: FORCE RLS, minimal grants, composite tenant FKs, CHECK status; direct writes are denied', async () => {
    const w = await world();
    const rows = [{ name: secret('目录甲') }];
    const analysis = await post(w.teacher, analyzePath(w.schoolId), { classId: w.classId, rows });
    const job = await post(w.teacher, jobsPath(w.schoolId), { classId: w.classId, rows, previewHash: analysis.previewHash });
    const catalog = (await database('admin').query(`SELECT c.relname,c.relrowsecurity,c.relforcerowsecurity,
      has_table_privilege('stsf_worker',c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE') AS worker_any,
      has_table_privilege('stsf_app',c.oid,'SELECT,INSERT') AS app_read_insert,
      has_table_privilege('stsf_app',c.oid,'UPDATE,DELETE,TRUNCATE') AS app_mutate
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='core' AND c.relname='import_jobs'`)).rows;
    assert.equal(catalog.length, 1);
    assert.equal(catalog[0].relrowsecurity, true);
    assert.equal(catalog[0].relforcerowsecurity, true);
    assert.equal(catalog[0].worker_any, false, 'the worker has no access to import jobs');
    assert.equal(catalog[0].app_read_insert, true, 'the application layer gets SELECT+INSERT only');
    assert.equal(catalog[0].app_mutate, false, 'no mutation grant exists');

    const constraints = (await database('admin').query(`SELECT con.conname,con.contype,
      ARRAY_TO_STRING(ARRAY(SELECT a.attname FROM unnest(con.conkey) AS k(attnum) JOIN pg_attribute a ON a.attrelid=con.conrelid AND a.attnum=k.attnum ORDER BY k.attnum), ',') AS local_columns,
      ARRAY_TO_STRING(ARRAY(SELECT a.attname FROM unnest(con.confkey) AS k(attnum) JOIN pg_attribute a ON a.attrelid=con.conrelid AND a.attnum=k.attnum ORDER BY k.attnum), ',') AS referenced_columns,
      pg_get_constraintdef(con.oid) AS definition
      FROM pg_constraint con JOIN pg_class c ON c.oid=con.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='core' AND c.relname='import_jobs'`)).rows;
    const fks = constraints.filter(entry => entry.contype === 'f');
    assert.equal(fks.length, 2);
    for (const fk of fks) {
      assert.equal(fk.local_columns.split(',')[0], 'school_id', fk.conname);
      assert.equal(fk.referenced_columns.split(',')[0], 'school_id', fk.conname);
    }
    assert.ok(constraints.some(entry => entry.contype === 'c' && entry.definition.includes("'applied'") && entry.definition.includes("'failed'")),
      'status stays constrained to applied/failed');
    const policies = (await database('admin').query(`SELECT pol.polname,pol.polcmd FROM pg_policy pol
      JOIN pg_class c ON c.oid=pol.polrelid JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='core' AND c.relname IN ('import_jobs','students') AND pol.polname IN ('import_jobs_read','import_jobs_create','students_import')
      ORDER BY pol.polname`)).rows;
    assert.deepEqual(policies.map(entry => [entry.polname, entry.polcmd]).sort(),
      [['import_jobs_create', 'a'], ['import_jobs_read', 'r'], ['students_import', 'a']].sort());

    await assert.rejects(scoped(w.teacher, w.schoolId, client => client.query(
      'UPDATE core.import_jobs SET status=$3 WHERE school_id=$1 AND id=$2', [w.schoolId, job.id, 'failed']), 'app'),
      error => error.code === '42501', 'teachers cannot rewrite the import log');
    await assert.rejects(scoped(w.teacher, w.schoolId, client => client.query(
      'DELETE FROM core.import_jobs'), 'app'), error => error.code === '42501');
    await assert.rejects(scoped(w.guardian, w.schoolId, client => client.query(
      "INSERT INTO core.import_jobs(school_id,id,class_id,row_count,created_count,skipped_count,preview_hash,status,created_by,version) VALUES ($1,$2,$3,1,1,0,$4,'applied',$5,1)",
      [w.schoolId, key(), w.classId, sha('x'), w.guardian.user.id]), 'app'),
      error => error.code === '42501', 'guardians cannot forge import jobs');
    await assert.rejects(scoped(w.guardian, w.schoolId, client => client.query(
      "INSERT INTO core.students(school_id,id,class_id,name) VALUES ($1,$2,$3,'合成越权')", [w.schoolId, key(), w.classId]), 'app'),
      error => error.code === '42501', 'only a teacher of the target class may create students');
    await assert.rejects(scoped(w.teacher, w.schoolId, client => client.query('SELECT id FROM core.import_jobs'), 'worker'),
      error => error.code === '42501');
  });
});