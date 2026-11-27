import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { after, describe, test } from 'node:test';
import { ids, key, school, http, denied, get, post, database, closeResources } from './d3-helpers.mjs';

// D18 retention execution: preview hash -> explicit execute -> manifest replay.
// The category is restricted to 通知正文; every erasure claim is checked against
// the database, and no response may echo the erased body text.

const secret = label => `合成RE-${label}-${key()}`;
const sha = value => createHash('sha256').update(value).digest('hex');
const request = (session, path, body) => http(path, { session, method: 'POST', body });
const retentionPath = schoolId => `${school(schoolId)}/admin/retention`;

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
      await client.query('INSERT INTO auth.accounts(id,actor_key,display_name) VALUES ($1,$2,$3)', [id, `re-${id}`, displayName]);
      await client.query("INSERT INTO core.memberships(school_id,id,user_id,display_name,role,valid_from) VALUES ($1,$2,$2,$3,$4,now()-interval '1 day')", [schoolId, id, displayName, role]);
      await client.query('INSERT INTO auth.sessions(token_hash,account_id,csrf_hash,expires_at) VALUES ($1,$2,$3,now()+interval \'2 hours\')', [sha(token), id, sha(csrfToken)]);
      return { user: { id, displayName }, csrfToken, cookie: `stsf_session=${token}` };
    }
    const teacher = await actor('teacher');
    const guardian = await actor('guardian');
    const studentId = key();
    await client.query('INSERT INTO core.teaching_assignments(school_id,teacher_id,class_id) VALUES ($1,$2,$3)', [schoolId, teacher.user.id, classId]);
    await client.query('INSERT INTO core.students(school_id,id,class_id,name) VALUES ($1,$2,$3,$4)', [schoolId, studentId, classId, secret('学生')]);
    await client.query(`INSERT INTO core.guardian_links(school_id,id,guardian_id,student_id,verified,active,valid_from)
      VALUES ($1,$2,$3,$4,true,true,now()-interval '1 day')`, [schoolId, key(), guardian.user.id, studentId]);
    return { schoolId, classId, studentId, teacher, guardian };
  });
}

describe('D18 retention execution and manifest replay', { concurrency: false }, () => {
  after(closeResources);

  test('preview hash gates erasure; run list and replay verification expose counts only', async () => {
    const w = await world();
    const title = secret('通知标题'), body = secret('通知正文');
    const draft = await post(w.teacher, `${school(w.schoolId)}/notifications`, {
      title, body, kind: 'information', classId: w.classId, dueAt: null,
    });
    const published = await post(w.teacher, `${school(w.schoolId)}/notifications/${draft.id}/publish`, {
      expectedVersion: draft.version,
    });
    assert.equal(published.status, 'published');
    const discussion = await post(w.guardian, `${school(w.schoolId)}/notifications/${draft.id}/discussion`, {
      text: secret('讨论消息'),
    });
    assert.ok(discussion.id);

    const fileId = randomUUID();
    const storageKey = `${w.schoolId}/${fileId}`;
    const attachmentId = randomUUID();
    const attachmentBytes = Buffer.from('合成附件内容 retention replay\n', 'utf8');
    const attachmentDirectory = resolve('.local/attachments', w.schoolId);
    const attachmentPath = resolve(attachmentDirectory, fileId);
    await mkdir(attachmentDirectory, { recursive: true });
    await writeFile(attachmentPath, attachmentBytes, { mode: 0o600 });
    try {
      await adminWork(w.schoolId, async client => {
        await client.query(`INSERT INTO core.notice_attachments(school_id,id,notification_id,filename,mime_type,size_bytes,sha256,storage_key,uploaded_by)
          VALUES ($1,$2,$3,$4,'text/plain',$5,$6,$7,$8)`,
          [w.schoolId, attachmentId, draft.id, 'synthetic.txt', attachmentBytes.length,
            createHash('sha256').update(attachmentBytes).digest('hex'), storageKey, w.teacher.user.id]);
        await client.query("UPDATE core.notifications SET created_at=now()-interval '400 days' WHERE school_id=$1 AND id=$2",
          [w.schoolId, draft.id]);
      });

      const policy = await post(w.teacher, `${school(w.schoolId)}/retention-policies`, {
        dataCategory: '通知正文', retentionDays: 365, basis: secret('保留依据'),
      });
      const other = await post(w.teacher, `${school(w.schoolId)}/retention-policies`, {
        dataCategory: '考勤记录', retentionDays: 365, basis: secret('其他依据'),
      });

      const preview = await post(w.teacher, `${retentionPath(w.schoolId)}/preview`, { policyId: policy.id });
      assert.equal(preview.candidates, 1);
      assert.equal(preview.truncated, false);
      assert.equal(preview.dataCategory, '通知正文');
      assert.match(preview.previewHash, /^[0-9a-f]{64}$/);
      assert.equal(preview.notices[0].notificationId, draft.id);
      assert.equal(preview.notices[0].versions >= 1, true);
      assert.equal(preview.notices[0].discussions, 1);
      assert.equal(preview.notices[0].attachments, 1);
      assert.ok(!JSON.stringify(preview).includes(body), 'preview must not echo notice body text');

      denied(await request(w.guardian, `${retentionPath(w.schoolId)}/preview`, { policyId: policy.id }), 404);
      denied(await request(w.teacher, `${retentionPath(w.schoolId)}/preview`, { policyId: other.id }), 400);

      denied(await request(w.teacher, `${retentionPath(w.schoolId)}/execute`, {
        policyId: policy.id, expectedPolicyVersion: preview.policyVersion, previewHash: '0'.repeat(64),
      }), 409);
      const unchanged = await adminWork(w.schoolId, async client => (
        await client.query('SELECT title,body,purged_at FROM core.notifications WHERE school_id=$1 AND id=$2', [w.schoolId, draft.id])
      ).rows[0]);
      assert.equal(unchanged.title, title);
      assert.equal(unchanged.body, body);
      assert.equal(unchanged.purged_at, null);

      const executed = await post(w.teacher, `${retentionPath(w.schoolId)}/execute`, {
        policyId: policy.id, expectedPolicyVersion: preview.policyVersion, previewHash: preview.previewHash,
      });
      assert.equal(executed.noticesPurged, 1);
      assert.equal(executed.attachmentsPurged, 1);
      assert.equal(executed.versionsPurged, preview.notices[0].versions);
      assert.equal(executed.discussionsPurged, 1);
      assert.equal(executed.attachmentFilesDeleted, 1);
      assert.equal(executed.attachmentFilesFailed, 0);
      assert.ok(!JSON.stringify(executed).includes(body), 'execution result must not echo notice body text');

      const purged = await adminWork(w.schoolId, async client => {
        const notice = (await client.query(`SELECT title,body,purged_at,purged_by,status,version FROM core.notifications
          WHERE school_id=$1 AND id=$2`, [w.schoolId, draft.id])).rows[0];
        const counts = (await client.query(`SELECT
          (SELECT count(*)::int FROM core.notification_versions WHERE school_id=$1 AND notification_id=$2) AS versions,
          (SELECT count(*)::int FROM core.notice_discussion WHERE school_id=$1 AND notification_id=$2) AS discussions,
          (SELECT count(*)::int FROM core.notice_attachments WHERE school_id=$1 AND notification_id=$2) AS attachments`,
          [w.schoolId, draft.id])).rows[0];
        const retained = (await client.query('SELECT count(*)::int AS recipients FROM core.recipients WHERE school_id=$1 AND notification_id=$2',
          [w.schoolId, draft.id])).rows[0];
        const events = (await client.query(`SELECT count(*)::int AS audits FROM core.audit_events
          WHERE school_id=$1 AND action='retention.executed' AND aggregate_id=$2`, [w.schoolId, executed.runId])).rows[0];
        return { notice, counts, retained, events };
      });
      assert.equal(purged.notice.title, '[已删除]');
      assert.equal(purged.notice.body, '[已按保留策略删除]');
      assert.ok(purged.notice.purged_at);
      assert.equal(purged.notice.purged_by, w.teacher.user.id);
      assert.equal(purged.notice.status, 'published');
      assert.equal(purged.counts.versions, 0);
      assert.equal(purged.counts.discussions, 0);
      assert.equal(purged.counts.attachments, 0);
      assert.ok(purged.retained.recipients >= 1, 'recipient metadata is retained as evidence');
      assert.equal(purged.events.audits, 1);

      const manifest = await adminWork(w.schoolId, async client => (
        await client.query('SELECT manifest FROM core.retention_runs WHERE school_id=$1 AND id=$2', [w.schoolId, executed.runId])
      ).rows[0].manifest);
      const manifestText = JSON.stringify(manifest);
      assert.ok(!manifestText.includes(body), 'manifest must store hashes, never body text');
      assert.ok(!manifestText.includes(title), 'manifest must store hashes, never title text');
      assert.equal(manifest.length, 1);
      assert.equal(manifest[0].notificationId, draft.id);
      assert.match(manifest[0].titleHash, /^[0-9a-f]{64}$/);
      assert.match(manifest[0].bodyHash, /^[0-9a-f]{64}$/);

      const runs = await get(w.teacher, `${retentionPath(w.schoolId)}/runs?limit=20`);
      const run = runs.items.find(item => item.id === executed.runId);
      assert.ok(run);
      assert.equal(run.manifestEntries, 1);
      assert.equal(run.noticesPurged, 1);
      assert.ok(!JSON.stringify(runs).includes(body), 'run list must not echo notice body text');
      denied(await http(`${retentionPath(w.schoolId)}/runs?limit=20`, { session: w.guardian }), 404);

      const verified = await post(w.teacher, `${retentionPath(w.schoolId)}/runs/${executed.runId}/verify`, {});
      assert.equal(verified.verified, true);
      assert.equal(verified.entries.length, 1);
      assert.equal(verified.entries[0].ok, true);
      assert.deepEqual(verified.entries[0].issues, []);
      assert.equal(verified.filesMissing, 1);
      assert.equal(verified.filesPresent, 0);
      assert.ok(!JSON.stringify(verified).includes(body), 'verification must not echo notice body text');

      // The standalone deletion-manifest replay drill runs against this
      // isolated cluster (the same URL the tests use as admin). Replaying an
      // already-purged manifest must be idempotent and verify clean.
      const drill = spawnSync(process.execPath, ['scripts/drills/retention-replay.mjs'], {
        env: { ...process.env, RESTORED_DATABASE_URL: process.env.TEST_ADMIN_DATABASE_URL, RUN_ID: executed.runId },
        encoding: 'utf8', timeout: 120000,
      });
      assert.equal(drill.status, 0, `retention replay drill failed: ${drill.stdout} ${drill.stderr}`);
      const drillEvidence = JSON.parse(drill.stdout.trim());
      assert.equal(drillEvidence.verified, true);
      assert.equal(drillEvidence.entries.length, 1);
      assert.equal(drillEvidence.entries[0].ok, true);
      assert.ok(!JSON.stringify(drillEvidence).includes(body), 'drill evidence must not echo notice body text');
    } finally {
      await rm(attachmentPath, { force: true });
      await rm(attachmentDirectory, { recursive: false, force: true }).catch(() => undefined);
    }
  });
});