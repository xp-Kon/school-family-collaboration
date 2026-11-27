import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { guardianInvitationDisputeRaiseSchema, guardianInvitationEvents, type GuardianInvitationDisputeView,
  type GuardianInvitationList, type GuardianInvitationState, type GuardianInvitationView } from '../../../packages/contracts/src/index.js';
import { pagination, iso } from './d3-common.js';
import { invitationDispute } from './identityAdmin.js';
import { requireIdempotencyKey, idempotent } from './notifications.js';
import { invalid, invisible, schoolTransaction, uuid, type Identity } from './security.js';
import { mapSqlState } from './db-errors.js';

const createSchema = z.object({ studentId: uuid, guardianAccountKey: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/).optional() }).strict();
const acceptSchema = z.object({ token: z.string().regex(/^[A-Za-z0-9._:-]{32,128}$/) }).strict();
const reviewSchema = z.object({ expectedVersion: z.number().int().min(1).max(2147483646), approve: z.boolean(),
  note: z.string().trim().min(1).max(500).optional() }).strict();

interface Row {
  id: string; student_id: string; invited_guardian_account_id: string | null; state: GuardianInvitationState;
  expires_at: Date; accepted_at: Date | null; reviewed_by: string | null; reviewed_at: Date | null;
  review_approved: boolean | null; review_note: string | null; version: number; created_at: Date;
}

const sha = (value: string) => createHash('sha256').update(value).digest('hex');
// 明文只在签发时给一次，库里只留哈希
const newToken = () => `${randomUUID()}.${randomBytes(32).toString('hex')}`;

const transaction = <T>(school: string, identity: Identity,
  work: (client: PoolClient, role: 'teacher' | 'guardian') => Promise<T>): Promise<T> =>
  schoolTransaction(school, identity, work).catch(mapSqlState);

async function command(client: PoolClient, school: string, op: 'create' | 'accept' | 'review', target: string | null,
  expected: number | null, data: Record<string, unknown>, requestId: string): Promise<string> {
  const result = await client.query<{ id: string }>('SELECT core.guardian_invitation_command($1,$2,$3,$4,$5::jsonb,$6,$7) AS id',
    [school, op, target, expected, JSON.stringify(data), requestId, op === 'create' ? guardianInvitationEvents[0]
      : op === 'accept' ? guardianInvitationEvents[1] : guardianInvitationEvents[2]]);
  return result.rows[0]!.id;
}

async function views(client: PoolClient, school: string, ids: string[]): Promise<GuardianInvitationView[]> {
  const items: GuardianInvitationView[] = [];
  for (const id of ids) {
    const rows = (await client.query<Row & { student_name: string; reviewer_name: string | null; link_verified: boolean | null }>(
      'SELECT * FROM core.guardian_invitation_context($1,$2)', [school, id])).rows;
    const row = rows[0];
    if (!row) continue;
    items.push({
      id: row.id, schoolId: school, studentId: row.student_id, studentName: row.student_name,
      invitedGuardianAccountId: row.invited_guardian_account_id, state: row.state,
      expiresAt: iso(row.expires_at)!, acceptedAt: iso(row.accepted_at),
      reviewedByName: row.reviewer_name, reviewedAt: iso(row.reviewed_at),
      reviewApproved: row.review_approved, reviewNote: row.review_note,
      linkVerified: row.link_verified ?? null,
      createdAt: row.created_at.toISOString(), version: row.version,
    });
  }
  return items;
}

export async function createInvitation(school: string, identity: Identity, raw: unknown, key: string | undefined,
  requestId: string): Promise<GuardianInvitationView> {
  const input = createSchema.parse(raw);
  requireIdempotencyKey(key);
  return transaction(school, identity, async (client, role) => {
    if (role !== 'teacher') throw invisible();
    let guardianAccountId: string | null = null;
    const minted: string[] = [];
    if (input.guardianAccountKey !== undefined) {
      const account = await client.query<{ id: string }>(`SELECT a.id FROM auth.accounts a
        WHERE a.actor_key=$2 AND a.active AND core.valid_member($1,a.id,'guardian')`, [school, input.guardianAccountKey]);
      if (!account.rows[0]) throw invalid();
      guardianAccountId = account.rows[0].id;
    }
    const issued = await idempotent(client, school, identity, 'POST /guardian-invitations', key, input, async () => {
      const token = newToken();
      minted.push(token);
      return { id: await command(client, school, 'create', null, null,
        { studentId: input.studentId, tokenHash: sha(token), guardianAccountId }, requestId) };
    });
    const rows = await views(client, school, [issued.id]);
    if (!rows[0]) throw invisible();
    return minted.length ? { ...rows[0], token: minted[0]! } : rows[0];
  });
}

export async function acceptInvitation(school: string, identity: Identity, raw: unknown, key: string | undefined,
  requestId: string): Promise<GuardianInvitationView> {
  const input = acceptSchema.parse(raw);
  requireIdempotencyKey(key);
  return transaction(school, identity, async client => {
    const result = await idempotent(client, school, identity, 'POST /guardian-invitations/accept', key, input,
      async () => ({ id: await command(client, school, 'accept', null, null, { tokenHash: sha(input.token) }, requestId) }));
    const rows = await views(client, school, [result.id!]);
    if (!rows[0]) throw invisible();
    return rows[0];
  });
}

export async function reviewInvitation(school: string, id: string, identity: Identity, raw: unknown,
  key: string | undefined, requestId: string): Promise<GuardianInvitationView> {
  uuid.parse(id);
  const input = reviewSchema.parse(raw);
  return transaction(school, identity, async (client, role) => {
    if (role !== 'teacher') throw invisible();
    requireIdempotencyKey(key);
    const result = await idempotent(client, school, identity, `POST /guardian-invitations/${id}/review`, key, input,
      async () => ({ id: await command(client, school, 'review', id, input.expectedVersion,
        { approve: input.approve, note: input.note ?? null }, requestId) }));
    const rows = await views(client, school, [result.id!]);
    if (!rows[0]) throw invisible();
    return rows[0];
  });
}

export async function listInvitations(school: string, identity: Identity, raw: unknown): Promise<GuardianInvitationList> {
  const paging = pagination.parse(raw);
  return transaction(school, identity, async client => {
    const result = await client.query<{ id: string }>(`SELECT id FROM core.guardian_invitations WHERE school_id=$1
      AND ($2::uuid IS NULL OR id>$2::uuid) ORDER BY id LIMIT $3`, [school, paging.cursor ?? null, paging.limit + 1]);
    const rows = result.rows.slice(0, paging.limit);
    const page = rows.map(row => row.id);
    return { items: await views(client, school, page),
      nextCursor: result.rows.length > paging.limit ? page[page.length - 1]! : null };
  });
}

export async function raiseInvitationDispute(school: string, id: string, identity: Identity, raw: unknown,
  key: string | undefined, requestId: string): Promise<GuardianInvitationDisputeView> {
  uuid.parse(id);
  const input = guardianInvitationDisputeRaiseSchema.parse(raw);
  requireIdempotencyKey(key);
  return transaction(school, identity, async (client, role) => {
    if (role !== 'guardian') throw invisible();
    const result = await idempotent(client, school, identity, `POST /guardian-invitations/${id}/dispute`, key, input,
      async () => {
        const rows = await client.query<{ id: string }>(
          'SELECT core.guardian_invitation_dispute_command($1,$2,$3,$4,$5::jsonb,$6,$7) AS id',
          [school, 'raise', id, null, JSON.stringify({ reason: input.reason }), requestId,
            'guardian.invitation_disputed']);
        return { id: rows.rows[0]!.id };
      });
    return invitationDispute(client, school, result.id!);
  });
}
