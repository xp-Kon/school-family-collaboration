import { createHash } from 'node:crypto';
import { access, unlink } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import {
  retentionExecuteSchema, retentionExecutionPolicy, retentionPreviewSchema,
  type RetentionExecutionResult, type RetentionManifestEntry, type RetentionNoticeCandidate,
  type RetentionPreview, type RetentionRunList, type RetentionRunSummary, type RetentionVerifyEntry,
  type RetentionVerifyResult,
} from '../../../packages/contracts/src/index.js';
import { idempotent, requireIdempotencyKey } from './notifications.js';
import { conflict, invisible, invalid, schoolTransaction, uuid, type Identity } from './security.js';
import { mapSqlState } from './db-errors.js';

interface PolicyRow {
  id: string; data_category: string; retention_days: number; version: number;
}
interface CandidateRow {
  notification_id: string; title: string; status: 'published' | 'withdrawn'; created_at: Date;
  attachment_ids: string[]; attachment_storage_keys: string[]; version_ids: number[];
  discussion_ids: string[]; title_hash: string; body_hash: string;
}
interface RunRow {
  id: string; policy_id: string; policy_version: number; cutoff: Date; notices_purged: number;
  attachments_purged: number; versions_purged: number; discussions_purged: number;
  manifest_entries: number; executed_at: Date;
}
interface RunManifestRow { manifest: unknown }
interface StateRow {
  found: boolean; title: string; body: string; purged_at: Date | null;
  versions: number; discussions: number; attachments: number;
}
type StoredExecution = Omit<RetentionExecutionResult, 'attachmentFilesDeleted' | 'attachmentFilesFailed' | 'warning'>;

const attachmentRoot = resolve('.local/attachments');
const storageName = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const REDACTED_TITLE = '[已删除]';
const REDACTED_BODY = '[已按保留策略删除]';

const transaction = <T>(school: string, identity: Identity,
  work: (client: PoolClient, role: 'teacher' | 'guardian') => Promise<T>): Promise<T> =>
  schoolTransaction(school, identity, work).catch(error => mapSqlState(error, ['55000']));

async function policyRow(client: PoolClient, school: string, policyId: string): Promise<PolicyRow | undefined> {
  const result = await client.query<PolicyRow>(`SELECT id,data_category,retention_days,version
    FROM core.retention_policies WHERE school_id=$1 AND id=$2`, [school, policyId]);
  return result.rows[0];
}
async function cutoffFor(client: PoolClient, retentionDays: number): Promise<Date> {
  const result = await client.query<{ cutoff: Date }>('SELECT core.retention_cutoff($1) AS cutoff', [retentionDays]);
  return result.rows[0]!.cutoff;
}
async function candidateRows(client: PoolClient, school: string, policyId: string): Promise<CandidateRow[]> {
  const result = await client.query<CandidateRow>('SELECT * FROM core.retention_candidates($1,$2,51)',
    [school, policyId]);
  return result.rows;
}
// 哈希按固定顺序拼，预览和执行共用
function previewHash(policy: PolicyRow, cutoff: Date, candidates: CandidateRow[]): string {
  const sorted = [...candidates].sort((left, right) => left.notification_id.localeCompare(right.notification_id));
  const payload = [policy.id, policy.version, cutoff.toISOString(), sorted.map(row => [
    row.notification_id, row.created_at.toISOString(), row.version_ids.length,
    row.discussion_ids.length, row.attachment_ids.length,
  ])];
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

export async function previewRetention(school: string, identity: Identity, raw: unknown): Promise<RetentionPreview> {
  const input = retentionPreviewSchema.parse(raw);
  return transaction(school, identity, async (client, role) => {
    if (role !== 'teacher') throw invisible();
    const policy = await policyRow(client, school, input.policyId);
    if (!policy) throw invisible();
    if (policy.data_category !== retentionExecutionPolicy.category) throw invalid();
    const cutoff = await cutoffFor(client, policy.retention_days);
    const rows = await candidateRows(client, school, input.policyId);
    const truncated = rows.length > retentionExecutionPolicy.maxCandidates;
    const page = rows.slice(0, retentionExecutionPolicy.maxCandidates);
    const notices: RetentionNoticeCandidate[] = page.map(row => ({
      notificationId: row.notification_id,
      title: row.title,
      status: row.status,
      createdAt: row.created_at.toISOString(),
      attachments: row.attachment_ids.length,
      versions: row.version_ids.length,
      discussions: row.discussion_ids.length,
    }));
    return {
      policyId: policy.id,
      policyVersion: policy.version,
      dataCategory: policy.data_category,
      retentionDays: policy.retention_days,
      cutoff: cutoff.toISOString(),
      candidates: page.length,
      notices,
      previewHash: previewHash(policy, cutoff, page),
      truncated,
      notice: retentionExecutionPolicy.notice,
    };
  });
}

function storagePath(school: string, key: string): string | null {
  const parts = key.split('/');
  if (parts.length !== 2 || parts[0] !== school || !storageName.test(parts[1] ?? '')) return null;
  const target = resolve(attachmentRoot, school, parts[1]!);
  return target.startsWith(`${attachmentRoot}${sep}`) ? target : null;
}

async function removeAttachmentFiles(school: string, keys: string[]): Promise<{ deleted: number; failed: number }> {
  let deleted = 0;
  let failed = 0;
  for (const key of keys) {
    const target = storagePath(school, key);
    if (!target) { failed += 1; continue; }
    try {
      await unlink(target);
      deleted += 1;
    } catch (error) {
      if (typeof error === 'object' && error !== null && (error as { code?: string }).code === 'ENOENT') continue;
      failed += 1;
    }
  }
  return { deleted, failed };
}

async function runAttachmentKeys(school: string, identity: Identity, runId: string): Promise<string[]> {
  return transaction(school, identity, async (client, role) => {
    if (role !== 'teacher') return [];
    const result = await client.query<RunManifestRow>(
      'SELECT manifest FROM core.retention_runs WHERE school_id=$1 AND id=$2', [school, runId]);
    const manifest = result.rows[0]?.manifest;
    if (!Array.isArray(manifest)) return [];
    const keys: string[] = [];
    for (const entry of manifest) {
      if (typeof entry !== 'object' || entry === null) continue;
      const list = (entry as { attachmentStorageKeys?: unknown }).attachmentStorageKeys;
      if (Array.isArray(list)) for (const key of list) if (typeof key === 'string') keys.push(key);
    }
    return keys;
  });
}

export async function executeRetention(school: string, identity: Identity, raw: unknown,
  key: string | undefined, requestId: string): Promise<RetentionExecutionResult> {
  const input = retentionExecuteSchema.parse(raw);
  const stored = await transaction(school, identity, async (client, role) => {
    if (role !== 'teacher') throw invisible();
    requireIdempotencyKey(key);
    const policy = await policyRow(client, school, input.policyId);
    if (!policy) throw invisible();
    if (policy.data_category !== retentionExecutionPolicy.category) throw invalid();
    if (policy.version !== input.expectedPolicyVersion) throw conflict();
    // 幂等记录要在重算之前查
    return idempotent<StoredExecution & { id?: string }>(client, school, identity, 'POST /admin/retention/execute', key, input,
      async () => {
        const cutoff = await cutoffFor(client, policy.retention_days);
        const rows = await candidateRows(client, school, input.policyId);
        const page = rows.slice(0, retentionExecutionPolicy.maxCandidates);
        if (previewHash(policy, cutoff, page) !== input.previewHash) throw conflict();
        const manifest: RetentionManifestEntry[] = page.map(row => ({
          notificationId: row.notification_id,
          titleHash: row.title_hash,
          bodyHash: row.body_hash,
          attachmentIds: row.attachment_ids,
          attachmentStorageKeys: row.attachment_storage_keys,
          versionIds: row.version_ids,
          discussionIds: row.discussion_ids,
        }));
        const result = await client.query<{
          run_id: string; notices_purged: number; attachments_purged: number;
          versions_purged: number; discussions_purged: number; executed_at: Date;
        }>('SELECT * FROM core.retention_execute_command($1,$2,$3,$4,$5::jsonb,$6)',
          [school, policy.id, policy.version, input.previewHash, JSON.stringify(manifest), requestId]);
        const row = result.rows[0];
        if (!row) throw new Error('Retention command returned no run');
        return {
          runId: row.run_id,
          policyId: policy.id,
          noticesPurged: row.notices_purged,
          attachmentsPurged: row.attachments_purged,
          versionsPurged: row.versions_purged,
          discussionsPurged: row.discussions_purged,
          executedAt: row.executed_at.toISOString(),
        };
      });
  });
  let files = { deleted: 0, failed: 0 };
  let cleanupUnknown = false;
  try {
    const keys = await runAttachmentKeys(school, identity, stored.runId);
    files = await removeAttachmentFiles(school, keys);
  } catch {
    cleanupUnknown = true;
  }
  return {
    ...stored,
    attachmentFilesDeleted: files.deleted,
    attachmentFilesFailed: files.failed,
    ...(files.failed > 0
      ? { warning: `数据库删除已提交，但有 ${files.failed} 个附件文件未能确认删除，请人工核对附件目录。` }
      : cleanupUnknown
        ? { warning: '数据库删除已提交，但附件文件清理未能确认，请人工核对附件目录。' }
        : {}),
  };
}

const runsQuerySchema = z.object({
  limit: z.string().regex(/^(?:[1-9]|[1-4][0-9]|50)$/).default('20').transform(Number),
}).strict();

export async function listRetentionRuns(school: string, identity: Identity, raw: unknown): Promise<RetentionRunList> {
  const query = runsQuerySchema.parse(raw ?? {});
  return transaction(school, identity, async (client, role) => {
    if (role !== 'teacher') throw invisible();
    const result = await client.query<RunRow>(`SELECT id,policy_id,policy_version,cutoff,notices_purged,
      attachments_purged,versions_purged,discussions_purged,jsonb_array_length(manifest) AS manifest_entries,executed_at
      FROM core.retention_runs WHERE school_id=$1 ORDER BY executed_at DESC,id DESC LIMIT $2`,
      [school, query.limit]);
    const items: RetentionRunSummary[] = result.rows.map(row => ({
      id: row.id,
      policyId: row.policy_id,
      policyVersion: row.policy_version,
      cutoff: row.cutoff.toISOString(),
      noticesPurged: row.notices_purged,
      attachmentsPurged: row.attachments_purged,
      versionsPurged: row.versions_purged,
      discussionsPurged: row.discussions_purged,
      manifestEntries: row.manifest_entries,
      executedAt: row.executed_at.toISOString(),
    }));
    return { items };
  });
}

interface ManifestShape {
  notificationId?: unknown; attachmentStorageKeys?: unknown;
}

export async function verifyRetentionRun(school: string, runId: string, identity: Identity,
  key: string | undefined): Promise<RetentionVerifyResult> {
  uuid.parse(runId);
  return transaction(school, identity, async (client, role) => {
    if (role !== 'teacher') throw invisible();
    requireIdempotencyKey(key);
    const run = await client.query<RunManifestRow>(
      'SELECT manifest FROM core.retention_runs WHERE school_id=$1 AND id=$2', [school, runId]);
    if (!run.rows[0]) throw invisible();
    const manifest = run.rows[0].manifest;
    if (!Array.isArray(manifest)) throw invalid();
    return idempotent<RetentionVerifyResult & { id?: string }>(client, school, identity,
      `POST /admin/retention/runs/${runId}/verify`, key, {}, async () => {
        const entries: RetentionVerifyEntry[] = [];
        let filesMissing = 0;
        let filesPresent = 0;
        for (const rawEntry of manifest) {
          const shape = (typeof rawEntry === 'object' && rawEntry !== null ? rawEntry : {}) as ManifestShape;
          const notificationId = typeof shape.notificationId === 'string' ? shape.notificationId : '';
          const issues: string[] = [];
          if (!uuid.safeParse(notificationId).success) {
            entries.push({ notificationId, ok: false, issues: ['manifestInvalid'] });
            continue;
          }
          const state = await client.query<StateRow>('SELECT * FROM core.retention_notice_state($1,$2)',
            [school, notificationId]);
          const row = state.rows[0];
          if (!row) issues.push('notificationMissing');
          else {
            if (row.title !== REDACTED_TITLE) issues.push('titleNotRedacted');
            if (row.body !== REDACTED_BODY) issues.push('bodyNotRedacted');
            if (row.purged_at === null) issues.push('notPurged');
            if (row.versions !== 0) issues.push('versionsRemain');
            if (row.discussions !== 0) issues.push('discussionsRemain');
            if (row.attachments !== 0) issues.push('attachmentsRemain');
          }
          const keys = Array.isArray(shape.attachmentStorageKeys) ? shape.attachmentStorageKeys : [];
          for (const keyValue of keys) {
            if (typeof keyValue !== 'string') { issues.push('manifestInvalid'); continue; }
            const target = storagePath(school, keyValue);
            if (!target) { issues.push('manifestInvalid'); continue; }
            try {
              await access(target);
              issues.push('attachmentFilePresent');
              filesPresent += 1;
            } catch (error) {
              if (typeof error === 'object' && error !== null && (error as { code?: string }).code === 'ENOENT') {
                filesMissing += 1;
              } else {
                issues.push('attachmentFileUnconfirmed');
              }
            }
          }
          entries.push({ notificationId, ok: issues.length === 0, issues });
        }
        return {
          runId,
          verified: entries.every(entry => entry.ok),
          entries,
          filesMissing,
          filesPresent,
          checkedAt: new Date().toISOString(),
        };
      });
  });
}