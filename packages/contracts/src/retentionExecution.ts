import { z } from 'zod';
import { version } from './version.js';

export interface RetentionNoticeCandidate {
  notificationId: string;
  title: string;
  status: 'published' | 'withdrawn';
  createdAt: string;
  attachments: number;
  versions: number;
  discussions: number;
}

export interface RetentionPreview {
  policyId: string;
  policyVersion: number;
  dataCategory: string;
  retentionDays: number;
  cutoff: string;
  candidates: number;
  notices: RetentionNoticeCandidate[];
  previewHash: string;
  truncated: boolean;
  notice: string;
}

export interface RetentionExecutionResult {
  runId: string;
  policyId: string;
  noticesPurged: number;
  attachmentsPurged: number;
  versionsPurged: number;
  discussionsPurged: number;
  /** 数据库提交后才真正删除的文件数 */
  attachmentFilesDeleted: number;
  /** 没删掉的文件数，不计入成功 */
  attachmentFilesFailed: number;
  /** 文件清理没能完全确认时才有值 */
  warning?: string;
  executedAt: string;
}

/** 清单只存标识和哈希，不存通知或讨论正文 */
export interface RetentionManifestEntry {
  notificationId: string;
  titleHash: string;
  bodyHash: string;
  attachmentIds: string[];
  attachmentStorageKeys: string[];
  versionIds: number[];
  discussionIds: string[];
}

export interface RetentionRunSummary {
  id: string;
  policyId: string;
  policyVersion: number;
  cutoff: string;
  noticesPurged: number;
  attachmentsPurged: number;
  versionsPurged: number;
  discussionsPurged: number;
  manifestEntries: number;
  executedAt: string;
}

export interface RetentionRunList {
  items: RetentionRunSummary[];
}

export interface RetentionVerifyEntry {
  notificationId: string;
  ok: boolean;
  issues: string[];
}

export interface RetentionVerifyResult {
  runId: string;
  verified: boolean;
  entries: RetentionVerifyEntry[];
  /** 清理后本地应不存在的文件数 */
  filesMissing: number;
  /** 仍残留、需要手工删除的文件数 */
  filesPresent: number;
  checkedAt: string;
}

export const retentionPreviewSchema = z.object({
  policyId: z.string().uuid(),
}).strict();
export const retentionExecuteSchema = z.object({
  policyId: z.string().uuid(),
  expectedPolicyVersion: version,
  previewHash: z.string().regex(/^[0-9a-f]{64}$/),
}).strict();

export const retentionExecutionPolicy = {
  version: 'synthetic-retention-execution-v1',
  synthetic: true,
  category: '通知正文',
  maxCandidates: 50,
  notice: '只处理校内保留策略中“通知正文”类别；删除前必须预览并核对候选清单。执行会清除通知标题/正文、历史正文版本、讨论与附件元数据，并尝试删除附件文件；回执与审计元数据保留。',
} as const;

export const retentionExecutionEvents = ['retention.executed'] as const;

export const retentionExecutionApi = {
  preview: 'POST /v1/schools/:schoolId/admin/retention/preview',
  execute: 'POST /v1/schools/:schoolId/admin/retention/execute',
} as const;