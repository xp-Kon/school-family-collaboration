import type { PoolClient } from 'pg';
import { z } from 'zod';
import type { Capability, NotificationView } from '../../../packages/contracts/src/index.js';
import { idempotent, requireIdempotencyKey, view as notificationView } from './notifications.js';
import { invalid, invisible, schoolTransaction, uuid, version, type Identity } from './security.js';
import { mapSqlState } from './db-errors.js';

const assignSchema = z.object({ expectedVersion: version, reviewerId: uuid.nullable() }).strict();
const submitSchema = z.object({ expectedVersion: version }).strict();
const decideSchema = z.object({ expectedVersion: version, approve: z.boolean(),
  note: z.string().trim().min(1).max(500).optional() }).strict().superRefine((input, ctx) => {
    if (!input.approve && input.note === undefined) ctx.addIssue({ code: 'custom', message: 'Rejection requires a note' });
  });

async function transaction<T>(school: string, identity: Identity,
  work: (client: PoolClient, capability: Capability) => Promise<T>): Promise<T> {
  return schoolTransaction(school, identity, work).catch(mapSqlState);
}

async function command(client: PoolClient, school: string, id: string, expectedVersion: number,
  op: 'assign' | 'submit' | 'decide', data: Record<string, unknown>, event: string, requestId: string): Promise<void> {
  await client.query('SELECT core.notice_review_command($1,$2,$3,$4,$5::jsonb,$6,$7)',
    [school, id, op, expectedVersion, JSON.stringify(data), requestId, event]);
}

export async function assignReviewer(school: string, id: string, identity: Identity, raw: unknown,
  key: string | undefined, requestId: string): Promise<NotificationView> {
  uuid.parse(id);
  const input = assignSchema.parse(raw);
  if (input.reviewerId === identity.userId) throw invalid();
  requireIdempotencyKey(key);
  return transaction(school, identity, async (client, capability) => {
    if (capability !== 'teacher') throw invisible();
    await idempotent(client, school, identity, `POST /notifications/${id}/reviewer`, key, input, async () => {
      await command(client, school, id, input.expectedVersion, 'assign',
        { reviewerId: input.reviewerId }, 'notification.reviewer_assigned', requestId);
      return { id };
    });
    return notificationView(client, school, id);
  });
}

export async function submitReview(school: string, id: string, identity: Identity, raw: unknown,
  key: string | undefined, requestId: string): Promise<NotificationView> {
  uuid.parse(id);
  const input = submitSchema.parse(raw);
  requireIdempotencyKey(key);
  return transaction(school, identity, async (client, capability) => {
    if (capability !== 'teacher') throw invisible();
    await idempotent(client, school, identity, `POST /notifications/${id}/review-submit`, key, input, async () => {
      await command(client, school, id, input.expectedVersion, 'submit', {},
        'notification.review_submitted', requestId);
      return { id };
    });
    return notificationView(client, school, id);
  });
}

export async function decideReview(school: string, id: string, identity: Identity, raw: unknown,
  key: string | undefined, requestId: string): Promise<NotificationView> {
  uuid.parse(id);
  const input = decideSchema.parse(raw);
  requireIdempotencyKey(key);
  return transaction(school, identity, async (client, capability) => {
    if (capability !== 'teacher') throw invisible();
    await idempotent(client, school, identity, `POST /notifications/${id}/review-decision`, key, input, async () => {
      await command(client, school, id, input.expectedVersion, 'decide',
        input.note === undefined ? { approve: input.approve } : { approve: input.approve, note: input.note },
        input.approve ? 'notification.review_approved' : 'notification.review_rejected', requestId);
      return { id };
    });
    return notificationView(client, school, id);
  });
}