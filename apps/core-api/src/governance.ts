import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { governanceFeedbackCreateSchema, governancePolicy, governanceProposalCloseSchema,
  governanceProposalCreateSchema, governanceRulePublishSchema,
  type GovernanceFeedbackList, type GovernanceFeedbackView, type GovernanceProposalList,
  type GovernanceProposalState, type GovernanceProposalView, type RuleVersionList, type RuleVersionView } from '../../../packages/contracts/src/index.js';
import { boundedText, iso, pagination } from './d3-common.js';
import { idempotent, requireIdempotencyKey } from './notifications.js';
import { invisible, schoolTransaction, uuid, version, type Identity } from './security.js';
import { mapSqlState } from './db-errors.js';

interface ProposalRow {
  id: string; title: string; body: string; kind: 'suggestion' | 'agenda'; proposer_id: string;
  proposer_name: string; state: GovernanceProposalState; minutes: string | null; closed_by_name: string | null;
  closed_at: Date | null; created_at: Date; version: number;
}
interface FeedbackRow {
  id: string; proposal_id: string; author_id: string; author_name: string; text: string;
  created_at: Date; version: number;
}
interface RuleRow {
  id: string; rule_key: string; version_number: number; content: string; effective_from: Date;
  created_by: string; created_at: Date;
}

async function transaction<T>(school: string, identity: Identity,
  work: (client: PoolClient, role: 'teacher' | 'guardian') => Promise<T>): Promise<T> {
  return schoolTransaction(school, identity, work).catch(mapSqlState);
}

async function proposalRow(client: PoolClient, school: string, id: string): Promise<ProposalRow | undefined> {
  const result = await client.query<ProposalRow>('SELECT * FROM core.governance_proposal_context($1,$2)', [school, id]);
  return result.rows[0];
}
async function feedbackRow(client: PoolClient, school: string, id: string): Promise<FeedbackRow | undefined> {
  const result = await client.query<FeedbackRow>('SELECT * FROM core.governance_feedback_context($1,$2)', [school, id]);
  return result.rows[0];
}
function proposalView(school: string, row: ProposalRow, role: 'teacher' | 'guardian'): GovernanceProposalView {
  return {
    id: row.id, schoolId: school, title: row.title, body: row.body, kind: row.kind,
    proposerId: row.proposer_id, proposerName: row.proposer_name, state: row.state,
    minutes: row.minutes, closedByName: row.closed_by_name, closedAt: iso(row.closed_at),
    createdAt: row.created_at.toISOString(), version: row.version,
    canClose: role === 'teacher' && row.state === 'open',
  };
}
function feedbackView(row: FeedbackRow): GovernanceFeedbackView {
  return {
    id: row.id, proposalId: row.proposal_id, authorId: row.author_id, authorName: row.author_name,
    text: row.text, createdAt: row.created_at.toISOString(),
  };
}
function ruleView(school: string, row: RuleRow): RuleVersionView {
  return {
    id: row.id, schoolId: school, ruleKey: row.rule_key, versionNumber: row.version_number,
    content: row.content, effectiveFrom: row.effective_from.toISOString(), createdBy: row.created_by,
    createdAt: row.created_at.toISOString(),
  };
}

async function command(client: PoolClient, school: string, op: 'create' | 'close', target: string,
  expected: number, data: unknown, requestId: string): Promise<{ id: string }> {
  const event = op === 'create' ? 'governance.proposal_created' : 'governance.proposal_closed';
  const result = await client.query<{ id: string }>('SELECT core.governance_proposal_command($1,$2,$3,$4,$5::jsonb,$6,$7) AS id',
    [school, op, target, expected, JSON.stringify(data), requestId, event]);
  return { id: result.rows[0]!.id };
}

export async function listProposals(school: string, identity: Identity, raw: unknown): Promise<GovernanceProposalList> {
  const paging = pagination.parse(raw);
  return transaction(school, identity, async (client, role) => {
    const ids = await client.query<{ id: string }>(`SELECT id FROM core.governance_proposals WHERE school_id=$1
      AND ($2::uuid IS NULL OR id>$2::uuid) ORDER BY id LIMIT $3`, [school, paging.cursor ?? null, paging.limit + 1]);
    const page = ids.rows.slice(0, paging.limit);
    const items: GovernanceProposalView[] = [];
    for (const { id } of page) {
      const row = await proposalRow(client, school, id);
      if (row) items.push(proposalView(school, row, role));
    }
    return { items, nextCursor: ids.rows.length > paging.limit ? page[page.length - 1]!.id : null };
  });
}

export async function getProposal(school: string, id: string, identity: Identity): Promise<GovernanceProposalView> {
  uuid.parse(id);
  return transaction(school, identity, async (client, role) => {
    const row = await proposalRow(client, school, id);
    if (!row) throw invisible();
    return proposalView(school, row, role);
  });
}

export async function createProposal(school: string, identity: Identity, raw: unknown,
  key: string | undefined, requestId: string): Promise<GovernanceProposalView> {
  const input = governanceProposalCreateSchema.parse(raw);
  return transaction(school, identity, async (client, role) => {
    if ((input.kind === 'suggestion' && role !== 'guardian') || (input.kind === 'agenda' && role !== 'teacher')) throw invisible();
    requireIdempotencyKey(key);
    const id = randomUUID();
    const result = await idempotent(client, school, identity, 'POST /governance-proposals', key, input,
      () => command(client, school, 'create', id, 0, input, requestId));
    const row = await proposalRow(client, school, result.id);
    if (!row) throw invisible();
    return proposalView(school, row, role);
  });
}

export async function closeProposal(school: string, id: string, identity: Identity, raw: unknown,
  key: string | undefined, requestId: string): Promise<GovernanceProposalView> {
  uuid.parse(id);
  return transaction(school, identity, async (client, role) => {
    if (role !== 'teacher') throw invisible();
    const input = governanceProposalCloseSchema.parse(raw);
    requireIdempotencyKey(key);
    const result = await idempotent(client, school, identity, `POST /governance-proposals/${id}/close`, key, input,
      () => command(client, school, 'close', id, version.parse(input.expectedVersion), input, requestId));
    const row = await proposalRow(client, school, result.id);
    if (!row) throw invisible();
    return proposalView(school, row, role);
  });
}

export async function createFeedback(school: string, proposalId: string, identity: Identity, raw: unknown,
  key: string | undefined, requestId: string): Promise<GovernanceFeedbackView> {
  uuid.parse(proposalId);
  const input = governanceFeedbackCreateSchema.parse(raw);
  return transaction(school, identity, async (client, role) => {
    const proposal = await proposalRow(client, school, proposalId);
    if (!proposal) throw invisible();
    requireIdempotencyKey(key);
    const result = await idempotent(client, school, identity, `POST /governance-proposals/${proposalId}/feedback`,
      key, input, async () => {
        const id = randomUUID();
        await client.query(`INSERT INTO core.governance_feedback(school_id,id,proposal_id,author_id,text)
          VALUES ($1,$2,$3,$4,$5)`, [school, id, proposalId, identity.userId, input.text]);
        await client.query(`INSERT INTO core.audit_events(school_id,id,actor_id,action,aggregate_id,aggregate_version,request_id)
          VALUES ($1,$2,$3,'governance.feedback_recorded',$4,1,$5)`,
          [school, randomUUID(), identity.userId, id, requestId]);
        await client.query(`INSERT INTO core.outbox(school_id,id,actor_id,event_type,aggregate_id,aggregate_version,payload)
          VALUES ($1,$2,$3,'governance.feedback_recorded',$4,1,'{}'::jsonb)`,
          [school, randomUUID(), identity.userId, id]);
        return { id };
      });
    const row = await feedbackRow(client, school, result.id);
    if (!row) throw invisible();
    return feedbackView(row);
  });
}

const feedbackQuery = z.object({ proposalId: uuid }).passthrough();

export async function listFeedback(school: string, identity: Identity, raw: unknown): Promise<GovernanceFeedbackList> {
  const query = feedbackQuery.parse(raw);
  const paging = pagination.parse(Object.fromEntries(Object.entries((raw ?? {}) as Record<string, unknown>)
    .filter(([name]) => name !== 'proposalId')));
  return transaction(school, identity, async (client) => {
    const proposal = await proposalRow(client, school, query.proposalId);
    if (!proposal) throw invisible();
    const ids = await client.query<{ id: string }>(`SELECT id FROM core.governance_feedback
      WHERE school_id=$1 AND proposal_id=$2 AND ($3::uuid IS NULL OR id>$3::uuid) ORDER BY id LIMIT $4`,
      [school, query.proposalId, paging.cursor ?? null, paging.limit + 1]);
    const page = ids.rows.slice(0, paging.limit);
    const items: GovernanceFeedbackView[] = [];
    for (const { id } of page) {
      const row = await feedbackRow(client, school, id);
      if (row) items.push(feedbackView(row));
    }
    return { items, nextCursor: ids.rows.length > paging.limit ? page[page.length - 1]!.id : null };
  });
}

export async function publishRuleVersion(school: string, identity: Identity, raw: unknown,
  key: string | undefined, requestId: string): Promise<RuleVersionView> {
  const input = governanceRulePublishSchema.parse(raw);
  return transaction(school, identity, async (client, role) => {
    if (role !== 'teacher') throw invisible();
    const effectiveFrom = new Date(input.effectiveFrom);
    requireIdempotencyKey(key);
    const result = await idempotent(client, school, identity, 'POST /rule-versions', key, input, async () => {
      const id = randomUUID();
      // 同一 ruleKey+version 撞唯一键就是 409
      const inserted = await client.query<{ created_at: Date }>(`INSERT INTO core.rule_versions(
        school_id,id,rule_key,version_number,content,effective_from,created_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING created_at`,
        [school, id, input.ruleKey, input.versionNumber, input.content, effectiveFrom, identity.userId]);
      await client.query(`INSERT INTO core.audit_events(school_id,id,actor_id,action,aggregate_id,aggregate_version,request_id)
        VALUES ($1,$2,$3,'governance.rule_published',$4,$5,$6)`,
        [school, randomUUID(), identity.userId, id, input.versionNumber, requestId]);
      await client.query(`INSERT INTO core.outbox(school_id,id,actor_id,event_type,aggregate_id,aggregate_version,payload)
        VALUES ($1,$2,$3,'governance.rule_published',$4,$5,'{}'::jsonb)`,
        [school, randomUUID(), identity.userId, id, input.versionNumber]);
      return { id, createdAt: inserted.rows[0]!.created_at.toISOString() };
    });
    return {
      id: result.id, schoolId: school, ruleKey: input.ruleKey, versionNumber: input.versionNumber,
      content: input.content, effectiveFrom: effectiveFrom.toISOString(), createdBy: identity.userId,
      createdAt: result.createdAt,
    };
  });
}

const ruleQuery = z.object({
  ruleKey: boundedText(governancePolicy.maxRuleKeyLength).optional(),
  limit: z.string().regex(/^(?:[1-9]|[1-4][0-9]|50)(?![\s\S])/).default('20').transform(Number),
  cursor: uuid.optional(),
}).strict();

export async function listRuleVersions(school: string, identity: Identity, raw: unknown): Promise<RuleVersionList> {
  const query = ruleQuery.parse(raw);
  return transaction(school, identity, async (client) => {
    const rows = await client.query<RuleRow>(`SELECT id,rule_key,version_number,content,effective_from,created_by,created_at
      FROM core.rule_versions WHERE school_id=$1 AND ($2::text IS NULL OR rule_key=$2)
      AND ($3::uuid IS NULL OR id>$3::uuid) ORDER BY id LIMIT $4`,
      [school, query.ruleKey ?? null, query.cursor ?? null, query.limit + 1]);
    const page = rows.rows.slice(0, query.limit);
    return { items: page.map(row => ruleView(school, row)),
      nextCursor: rows.rows.length > query.limit ? page[page.length - 1]!.id : null };
  });
}