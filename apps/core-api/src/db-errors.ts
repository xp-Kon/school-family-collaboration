import type { PoolClient } from 'pg';
import type { Capability, Role } from '../../../packages/contracts/src/index.js';
import { conflict, invalid, invisible, schoolTransaction, type Identity } from './security.js';

const CONFLICT = ['23505', '23P01', '40001', '40P01'];

// 只看 SQLSTATE：42501 是 RLS 拒，23xxx 约束，22xxx 类型和范围，P0001 是业务 RAISE
export function mapSqlState(error: unknown, extraConflict: string[] = []): never {
  const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : '';
  if (code === '42501') throw invisible();
  if (CONFLICT.includes(code) || extraConflict.includes(code) || code === 'P0001') throw conflict();
  if (code.startsWith('22') || ['23502', '23503', '23514'].includes(code)) throw invalid();
  throw error;
}

// 三个入口按回调形参分开，调用处不用写类型标注
export async function transactionWithRole<T, R extends Role = Role>(school: string, identity: Identity,
  work: (client: PoolClient, role: R) => Promise<T>): Promise<T> {
  try {
    return await schoolTransaction(school, identity, work as never);
  } catch (error) {
    return mapSqlState(error);
  }
}

export async function transactionWithCapability<T, C extends Capability = Capability>(school: string, identity: Identity,
  work: (client: PoolClient, capability: C) => Promise<T>): Promise<T> {
  try {
    return await schoolTransaction(school, identity, work as never);
  } catch (error) {
    return mapSqlState(error);
  }
}

export async function transactionPlain<T>(school: string, identity: Identity,
  work: (client: PoolClient) => Promise<T>): Promise<T> {
  try {
    return await schoolTransaction(school, identity, work as never);
  } catch (error) {
    return mapSqlState(error);
  }
}
