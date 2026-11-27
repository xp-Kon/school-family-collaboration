import type { PoolClient } from 'pg';
import { adminTransaction, invisible, type Identity } from './security.js';

export interface AuditChainStatus {
  checked: number;
  broken: number;
  firstBrokenId: string | null;
  headHash: string | null;
  lastEntryAt: string | null;
}

interface ChainRow {
  checked?: number; broken?: number; firstBrokenId?: string | null; headHash?: string | null; lastEntryAt?: string | null;
}

function sqlFailure(error: unknown): never {
  if (typeof error === 'object' && error !== null && 'code' in error && String(error.code) === '42501') throw invisible();
  throw error;
}

// 需要学校管理员；无权限与学校不存在同一种结果
export async function getAuditChainStatus(school: string, identity: Identity): Promise<AuditChainStatus> {
  try {
    return await adminTransaction(school, identity, async (client: PoolClient) => {
      const { rows } = await client.query<{ status: ChainRow | null }>(
        'SELECT core.audit_chain_verify($1) AS status', [school]);
      const value = rows[0]?.status;
      const lastEntryAt = value?.lastEntryAt ?? null;
      return {
        checked: Number(value?.checked ?? 0),
        broken: Number(value?.broken ?? 0),
        firstBrokenId: value?.firstBrokenId ?? null,
        headHash: value?.headHash ?? null,
        lastEntryAt: lastEntryAt ? new Date(lastEntryAt).toISOString() : null,
      };
    });
  } catch (error) { return sqlFailure(error); }
}