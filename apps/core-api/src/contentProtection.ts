import type { PoolClient } from 'pg';
import type {
  ContentProtectionList, ContentProtectionPolicyView, ContentProtectionState, ContentProtectionView,
} from '../../../packages/contracts/src/index.js';
import { contentProtectionDecisionSchema, contentProtectionPolicy } from '../../../packages/contracts/src/index.js';
import { iso } from './d3-common.js';
import { idempotent, requireIdempotencyKey } from './notifications.js';
import { invisible, schoolTransaction, uuid, type Identity } from './security.js';
import { mapSqlState } from './db-errors.js';

interface ProtectionRow {
  id: string; notice_id: string; notice_title: string; class_name: string; strike_count: number;
  state: ContentProtectionState; due_at: Date; reviewed_by_name: string | null; reviewed_at: Date | null;
  note: string | null; version: number; can_review: boolean;
}

const policy: ContentProtectionPolicyView = {
  version: contentProtectionPolicy.version,
  strikeLimit: contentProtectionPolicy.strikeLimit,
  reviewHours: contentProtectionPolicy.reviewHours,
  forwardingSupported: contentProtectionPolicy.forwardingSupported,
  notice: contentProtectionPolicy.notice,
};

async function transaction<T>(school: string, identity: Identity,
  work: (client: PoolClient, role: 'teacher' | 'guardian') => Promise<T>): Promise<T> {
  return schoolTransaction(school, identity, work).catch(mapSqlState);
}

// 只给标题和班级名，通知正文不进这个读模型
async function caseRow(client: PoolClient, school: string, id: string | null): Promise<ProtectionRow | undefined> {
  const result = await client.query<ProtectionRow>(
    'SELECT * FROM core.content_protection_context($1,$2)', [school, id]);
  return result.rows[0];
}

function buildView(row: ProtectionRow): ContentProtectionView {
  return {
    id: row.id, notificationId: row.notice_id, noticeTitle: row.notice_title,
    className: row.class_name, strikeCount: row.strike_count, state: row.state,
    dueAt: row.due_at.toISOString(), reviewedByName: row.reviewed_by_name,
    reviewedAt: iso(row.reviewed_at), note: row.note, version: row.version,
    canReview: row.can_review === true,
  };
}

export async function listContentProtection(school: string, identity: Identity): Promise<ContentProtectionList> {
  return transaction(school, identity, async client => {
    // 可见性（班主任或学校管理员）在上下文函数里重判，监护人只拿到空列表
    const result = await client.query<ProtectionRow>(
      'SELECT * FROM core.content_protection_context($1,NULL) LIMIT 200', [school]);
    return { items: result.rows.map(buildView), policy };
  });
}

export async function reviewContentProtection(school: string, id: string, identity: Identity, raw: unknown,
  key: string | undefined, requestId: string): Promise<ContentProtectionView> {
  uuid.parse(id);
  const input = contentProtectionDecisionSchema.parse(raw);
  const event = input.decision === 'keep' ? 'content.protection_kept' : 'content.protection_restored';
  return transaction(school, identity, async client => {
    requireIdempotencyKey(key);
    await idempotent(client, school, identity, `POST /content-protection/${id}/review`, key, input,
      async () => {
        await client.query('SELECT core.content_protection_review($1,$2,$3,$4::jsonb,$5,$6)',
          [school, id, input.expectedVersion, JSON.stringify({ decision: input.decision, note: input.note }),
            requestId, event]);
        return { id };
      });
    const row = await caseRow(client, school, id);
    if (!row) throw invisible();
    return buildView(row);
  });
}