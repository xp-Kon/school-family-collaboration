import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { Capability, Role } from '../../../packages/contracts/src/index.js';
import { discussionInputSchema, discussionLockSchema, type DiscussionLockResult, type DiscussionMessage, type DiscussionThread } from '../../../packages/contracts/src/index.js';
import { pagination } from './d3-common.js';
import { idempotent, requireIdempotencyKey, record } from './notifications.js';
import { conflict, invisible, schoolTransaction, uuid, type Identity } from './security.js';
import { mapSqlState } from './db-errors.js';

interface MessageRow {
  id: string;
  notification_id: string;
  author_id: string;
  author_name: string;
  message: string;
  version: number;
  created_at: Date;
}

async function withTenant<T>(school: string, identity: Identity,
  work: (client: PoolClient, capability: Capability, role: Role) => Promise<T>): Promise<T> {
  try {
    return await schoolTransaction(school, identity, work);
  } catch (error) {
    return mapSqlState(error);
  }
}
interface NoticeGate { status: string; locked: boolean; version: number; canLock: boolean }
async function noticeGate(client: PoolClient, school: string, id: string): Promise<NoticeGate | undefined> {
  // 可见性交给 RLS
  const result = await client.query<{ status: string; discussion_locked: boolean; version: number; can_lock: boolean }>(
    'SELECT status,discussion_locked,version,core.teaches($1,class_id) AS can_lock FROM core.notifications WHERE school_id=$1 AND id=$2',
    [school, id]);
  const row = result.rows[0];
  return row ? { status: row.status, locked: row.discussion_locked, version: row.version, canLock: row.can_lock } : undefined;
}
async function threadPage(client: PoolClient, school: string, id: string, cursor: string | null, limit: number): Promise<MessageRow[]> {
  const result = await client.query<MessageRow>('SELECT * FROM core.notice_discussion_context($1,$2,$3,$4)',
    [school, id, cursor, limit]);
  return result.rows;
}
function buildMessage(school: string, notificationId: string, row: MessageRow): DiscussionMessage {
  return {
    id: row.id, schoolId: school, notificationId, authorId: row.author_id, authorName: row.author_name,
    text: row.message, version: row.version, createdAt: row.created_at.toISOString(),
  };
}

export async function listDiscussion(school: string, id: string, identity: Identity, query: unknown): Promise<DiscussionThread> {
  uuid.parse(id);
  const paging = pagination.parse(query);
  return withTenant(school, identity, async client => {
    const gate = await noticeGate(client, school, id);
    if (!gate) throw invisible();
    if (paging.cursor) {
      const cursor = await client.query('SELECT 1 FROM core.notice_discussion WHERE school_id=$1 AND notification_id=$2 AND id=$3',
        [school, id, paging.cursor]);
      if (!cursor.rowCount) throw invisible();
    }
    const rows = await threadPage(client, school, id, paging.cursor ?? null, paging.limit + 1);
    const page = rows.slice(0, paging.limit);
    return {
      notificationId: id, recordOnly: true,
      locked: gate.locked, canLock: gate.canLock, notificationVersion: gate.version,
      items: page.map(row => buildMessage(school, id, row)),
      nextCursor: rows.length > paging.limit ? page[page.length - 1]!.id : null,
    };
  });
}

export async function postDiscussion(school: string, id: string, identity: Identity, raw: unknown,
  key: string | undefined, requestId: string): Promise<DiscussionMessage> {
  uuid.parse(id);
  const input = discussionInputSchema.parse(raw);
  return withTenant(school, identity, async client => {
    const gate = await noticeGate(client, school, id);
    if (!gate) throw invisible();
    if (gate.status !== 'published') throw conflict();
    // 锁住后保留历史，不收新消息
    if (gate.locked) throw conflict();
    requireIdempotencyKey(key);
    const result = await idempotent(client, school, identity, `POST /notifications/${id}/discussion`, key, input, async () => {
      const messageId = randomUUID();
      // 不用 RETURNING
      await client.query('INSERT INTO core.notice_discussion(school_id,id,notification_id,author_id,text) VALUES ($1,$2,$3,$4,$5)',
        [school, messageId, id, identity.userId, input.text]);
      await record(client, school, identity, 'discussion.message_posted', messageId, 1, requestId, { notificationId: id });
      return { id: messageId };
    });
    const row = await client.query<MessageRow>('SELECT * FROM core.notice_discussion_item($1,$2,$3)', [school, id, result.id]);
    if (!row.rows[0]) throw invisible();
    return buildMessage(school, id, row.rows[0]);
  });
}

export async function setDiscussionLock(school: string, id: string, identity: Identity, raw: unknown,
  key: string | undefined, requestId: string): Promise<DiscussionLockResult> {
  uuid.parse(id);
  const input = discussionLockSchema.parse(raw);
  return withTenant(school, identity, async (client, capability) => {
    if (capability !== 'teacher') throw invisible();
    requireIdempotencyKey(key);
    return idempotent<{ id?: string; notificationId: string; locked: boolean; version: number }>(
      client, school, identity, `POST /notifications/${id}/discussion-lock`, key, input, async () => {
        const result = await client.query<{ version: number }>(
          'SELECT core.notice_discussion_lock_command($1,$2,$3,$4,$5,$6) AS version',
          [school, id, input.expectedVersion, input.locked, requestId,
            input.locked ? 'discussion.locked' : 'discussion.unlocked']);
        return { notificationId: id, locked: input.locked, version: result.rows[0]!.version };
      });
  });
}
