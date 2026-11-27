import { readFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import pg from 'pg';

// 在还原出来的库上重放一次删除清单，校验通过才算完成，不打印连接串和附件键
// 环境变量：RESTORED_DATABASE_URL、RUN_ID；MANIFEST_FILE 可选

const REDACTED_TITLE = '[已删除]';
const REDACTED_BODY = '[已按保留策略删除]';
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const hex64 = /^[0-9a-f]{64}$/;

function fail(message) {
  console.error(JSON.stringify({ verified: false, error: message }));
  process.exit(1);
}

const connectionString = process.env.RESTORED_DATABASE_URL;
const runId = process.env.RUN_ID;
if (!connectionString) fail('RESTORED_DATABASE_URL is required');
if (!runId || !uuidPattern.test(runId)) fail('RUN_ID must be an explicit retention run uuid');
if (process.env.NODE_ENV === 'production') fail('Refusing to replay in production');
let parsedUrl;
try {
  parsedUrl = new URL(connectionString);
} catch {
  fail('RESTORED_DATABASE_URL is not a valid URL');
}
if (!['127.0.0.1', 'localhost', '[::1]'].includes(parsedUrl.hostname)) {
  fail('Refusing a non-loopback database host for the synthetic replay drill');
}
const databaseName = decodeURIComponent(parsedUrl.pathname.replace(/^\//, ''));
if (!/synthetic|stsf|restored|test/i.test(databaseName)
  && process.env.RETENTION_REPLAY_ALLOW_NON_SYNTHETIC !== '1') {
  fail('Database name does not look synthetic; set RETENTION_REPLAY_ALLOW_NON_SYNTHETIC=1 only for an isolated drill');
}

function entriesOf(value) {
  if (!Array.isArray(value)) fail('Manifest is not a JSON array');
  if (value.length > 50) fail('Manifest exceeds 50 entries');
  return value;
}

const client = new pg.Client({ connectionString });
let evidence;
try {
  await client.connect();
  await client.query('BEGIN');
  const run = (await client.query(
    `SELECT school_id,id,policy_id,policy_version,cutoff,manifest,executed_by,executed_at
     FROM core.retention_runs WHERE id=$1`, [runId])).rows[0];
  if (!run) fail('Retention run not found in the restored database');
  const manifest = entriesOf(process.env.MANIFEST_FILE
    ? JSON.parse(await readFile(process.env.MANIFEST_FILE, 'utf8'))
    : run.manifest);
  await client.query("SELECT set_config('stsf.retention_purge','on',true)");
  const deleted = { notices: 0, versions: 0, discussions: 0, attachments: 0 };
  const entries = [];
  for (const entry of manifest) {
    if (typeof entry !== 'object' || entry === null || !uuidPattern.test(entry.notificationId ?? '')) {
      fail('Manifest entry lacks a valid notificationId');
    }
    if (!hex64.test(entry.titleHash ?? '') || !hex64.test(entry.bodyHash ?? '')) {
      fail('Manifest entry lacks SHA-256 content hashes');
    }
    const ids = {
      versions: Array.isArray(entry.versionIds) ? entry.versionIds : [],
      discussions: Array.isArray(entry.discussionIds) ? entry.discussionIds : [],
      attachments: Array.isArray(entry.attachmentIds) ? entry.attachmentIds : [],
    };
    if (![ids.versions, ids.discussions, ids.attachments].every(list =>
      list.every(value => typeof value === 'string' || Number.isInteger(value)))) {
      fail('Manifest entry contains malformed id lists');
    }
    const before = (await client.query(
      `SELECT title,body,purged_at,created_at FROM core.notifications WHERE school_id=$1 AND id=$2`,
      [run.school_id, entry.notificationId])).rows[0];
    const contentIssues = [];
    if (before && before.purged_at === null) {
      // 复用前先确认还原出来的正文还和清单里的哈希对得上
      if (createHash('sha256').update(before.title, 'utf8').digest('hex') !== entry.titleHash) {
        contentIssues.push('titleHashMismatch');
      }
      if (createHash('sha256').update(before.body, 'utf8').digest('hex') !== entry.bodyHash) {
        contentIssues.push('bodyHashMismatch');
      }
    }
    // 删除顺序和条件与 retention_execute_command 一致，本事务内讨论串可删
    const versionDelete = await client.query(
      'DELETE FROM core.notification_versions WHERE school_id=$1 AND notification_id=$2',
      [run.school_id, entry.notificationId]);
    deleted.versions += versionDelete.rowCount ?? 0;
    const discussionDelete = await client.query(
      'DELETE FROM core.notice_discussion WHERE school_id=$1 AND notification_id=$2',
      [run.school_id, entry.notificationId]);
    deleted.discussions += discussionDelete.rowCount ?? 0;
    const attachmentDelete = await client.query(
      'DELETE FROM core.notice_attachments WHERE school_id=$1 AND notification_id=$2',
      [run.school_id, entry.notificationId]);
    deleted.attachments += attachmentDelete.rowCount ?? 0;
    const updated = await client.query(
      `UPDATE core.notifications
       SET title=$3, body=$4, purged_at=coalesce(purged_at,$5), purged_by=coalesce(purged_by,$6),
         version=version + CASE WHEN purged_at IS NULL THEN 1 ELSE 0 END, updated_at=clock_timestamp()
       WHERE school_id=$1 AND id=$2 AND status IN ('published','withdrawn') AND created_at < $7`,
      [run.school_id, entry.notificationId, REDACTED_TITLE, REDACTED_BODY, run.executed_at, run.executed_by, run.cutoff]);
    deleted.notices += updated.rowCount ?? 0;
    const state = (await client.query(
      `SELECT title,body,purged_at,
         (SELECT count(*)::int FROM core.notification_versions v WHERE v.school_id=n.school_id AND v.notification_id=n.id) AS versions,
         (SELECT count(*)::int FROM core.notice_discussion d WHERE d.school_id=n.school_id AND d.notification_id=n.id) AS discussions,
         (SELECT count(*)::int FROM core.notice_attachments a WHERE a.school_id=n.school_id AND a.notification_id=n.id) AS attachments
       FROM core.notifications n WHERE n.school_id=$1 AND n.id=$2`,
      [run.school_id, entry.notificationId])).rows[0];
    const issues = [...contentIssues];
    if (!state) issues.push('notificationMissing');
    else {
      if (state.title !== REDACTED_TITLE) issues.push('titleNotRedacted');
      if (state.body !== REDACTED_BODY) issues.push('bodyNotRedacted');
      if (state.purged_at === null) issues.push('notPurged');
      if (state.versions !== 0) issues.push('versionsRemain');
      if (state.discussions !== 0) issues.push('discussionsRemain');
      if (state.attachments !== 0) issues.push('attachmentsRemain');
    }
    entries.push({ notificationId: entry.notificationId, ok: issues.length === 0, issues });
  }
  const verified = entries.every(item => item.ok);
  evidence = {
    replayId: randomUUID(),
    runId,
    schoolId: run.school_id,
    policyId: run.policy_id,
    policyVersion: run.policy_version,
    cutoff: new Date(run.cutoff).toISOString(),
    replayedAt: new Date().toISOString(),
    deleted,
    entries,
    verified,
    note: 'synthetic restored-cluster deletion-manifest replay; ids and hashes only',
  };
  if (!verified) {
    await client.query('ROLLBACK');
    console.log(JSON.stringify(evidence, null, 2));
    process.exit(1);
  }
  await client.query('COMMIT');
  console.log(JSON.stringify(evidence, null, 2));
} catch (error) {
  try { await client.query('ROLLBACK'); } catch { /* 连接已断开，忽略 */ }
  // PG 报错可能带行内容，只回 SQLSTATE
  const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : '';
  console.error(JSON.stringify({ verified: false, error: 'replay failed', sqlstate: code || null }));
  process.exit(1);
} finally {
  await client.end().catch(() => undefined);
}