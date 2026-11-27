import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { HttpException } from '@nestjs/common';
import type { Request, Response } from 'express';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import type { Membership, Session } from '../../../packages/contracts/src/index.js';
import { capabilityOf, demoActorKeys, seedIds, type Capability, type GradeScope, type Role, type Stage } from '../../../packages/contracts/src/index.js';
import { getAppPool, syntheticSchools, tenantTransaction } from '../../../packages/database/src/pool.js';
import { createRateLimiter, rateLimitFromEnv } from './rate-limit.js';

export class ApiFailure extends HttpException {
  constructor(readonly code: string, message: string, status: number, readonly retryAfterSeconds?: number) { super(message, status); }
}
export const invisible = () => new ApiFailure('NOT_FOUND', '对象不可见或当前无权访问', 404);
export const conflict = () => new ApiFailure('CONFLICT', '状态、版本或请求内容冲突，请刷新后重试', 409);
export const invalid = () => new ApiFailure('INVALID_INPUT', '输入格式或范围无效', 400);
export const uuid = z.string().uuid();
export const version = z.number().int().min(1).max(2147483646);
export const emptyBody = z.object({}).strict();
export const COOKIE_NAME = 'stsf_session';
const SESSION_AGE_MS = 8 * 60 * 60 * 1000;
// SESSION_COOKIE_SECURE=1/0 覆盖，不设则只在生产开
export function secureSessionCookie(): boolean {
  const setting = process.env.SESSION_COOKIE_SECURE;
  if (setting === '1') return true;
  if (setting === '0') return false;
  return process.env.NODE_ENV === 'production';
}
// 身份维度再限一层
const identityLimiter = createRateLimiter({ limit: rateLimitFromEnv('RATE_LIMIT_IDENTITY_REQUESTS_PER_MINUTE', rateLimitFromEnv('RATE_LIMIT_REQUESTS_PER_MINUTE', 2000)) });
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const csrfFor = (token: string) => createHmac('sha256', token).update('stsf:csrf:v1').digest('hex');

export function ensureSynthetic(): void {
  if (process.env.NODE_ENV === 'production' || process.env.SYNTHETIC_DEMO !== '1') {
    throw new Error('Only explicitly enabled, non-production synthetic mode is implemented');
  }
  const origin = new URL(process.env.WEB_ORIGIN ?? '');
  if (origin.protocol !== 'http:' || origin.hostname !== '127.0.0.1' || origin.origin !== process.env.WEB_ORIGIN) {
    throw new Error('WEB_ORIGIN must be an exact local loopback HTTP origin');
  }
  const allowed: string[] = [seedIds.schoolA, seedIds.schoolB];
  if (syntheticSchools().some(id => !allowed.includes(id))) throw new Error('Only synthetic seed schools are supported');
}
export function checkOrigin(req: Request): void {
  if (req.get('Origin') !== process.env.WEB_ORIGIN) throw new ApiFailure('ORIGIN_REJECTED', '请求来源不受信任', 403);
}
export interface Identity { userId: string; displayName: string; tokenHash: string; csrfToken: string;
  actingCapability?: 'teacher' | 'guardian' | null }

export async function authenticate(req: Request, mutation = false): Promise<Identity> {
  const token: unknown = req.cookies?.[COOKIE_NAME];
  if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) throw new ApiFailure('UNAUTHENTICATED', '请先登录后继续', 401);
  const tokenHash = digest(token);
  const { rows } = await getAppPool().query(`SELECT a.id,a.display_name,s.csrf_hash FROM auth.sessions s
    JOIN auth.accounts a ON a.id=s.account_id WHERE s.token_hash=$1 AND s.expires_at>statement_timestamp() AND a.active`, [tokenHash]);
  const row = rows[0];
  if (!row) throw new ApiFailure('UNAUTHENTICATED', '会话已到期或已退出', 401);
  const decision = identityLimiter.hit(row.id);
  if (!decision.allowed) throw new ApiFailure('RATE_LIMITED', '请求过于频繁，请稍后重试', 429, decision.retryAfterSeconds);
  const csrfToken = csrfFor(token);
  if (mutation) {
    checkOrigin(req);
    const supplied = req.get('X-CSRF-Token');
    if (!supplied || supplied.length !== 64 || !timingSafeEqual(Buffer.from(digest(supplied)), Buffer.from(row.csrf_hash))) {
      throw new ApiFailure('CSRF_REJECTED', '请求校验失败，请重新登录', 403);
    }
  }
  const acting = req.get('X-Acting-Capability');
  const actingCapability = acting === 'teacher' || acting === 'guardian' ? acting : null;
  return { userId: row.id, displayName: row.display_name, tokenHash, csrfToken, actingCapability };
}

export async function liveSession(client: PoolClient, identity: Identity): Promise<void> {
  const result = await client.query(`SELECT 1 FROM auth.sessions s JOIN auth.accounts a ON a.id=s.account_id
    WHERE s.token_hash=$1 AND a.id=$2 AND a.active AND s.expires_at>statement_timestamp()`, [identity.tokenHash, identity.userId]);
  if (!result.rowCount) throw new ApiFailure('UNAUTHENTICATED', '会话已到期或已退出', 401);
}
export async function schoolTransaction<T, C extends Capability = Capability>(schoolId: string, identity: Identity, work: (client: PoolClient, capability: C, role: Role) => Promise<T>): Promise<T> {
  uuid.parse(schoolId);
  if (!syntheticSchools().includes(schoolId)) throw invisible();
  return tenantTransaction(getAppPool(), schoolId, identity.userId, async client => {
    await liveSession(client, identity);
    const { rows } = await client.query<{ role: Role; teacher_capability: boolean; guardian_capability: boolean }>(
      `SELECT m.role,
        core.valid_member($1,$2,'teacher') AS teacher_capability,
        core.valid_member($1,$2,'guardian') AS guardian_capability
      FROM core.memberships m WHERE m.school_id=$1 AND m.user_id=$2 AND core.valid_member($1,$2)`,
      [schoolId, identity.userId]);
    if (!rows[0]) throw invisible();
    const primary = capabilityOf(rows[0].role);
    let capability: Capability = primary;
    let effectiveRole: Role = rows[0].role;
    // 切换身份不是提权
    if ((primary === 'teacher' || primary === 'guardian') && identity.actingCapability
      && identity.actingCapability !== primary) {
      if (identity.actingCapability === 'guardian' && rows[0].guardian_capability) {
        capability = 'guardian'; effectiveRole = 'guardian';
      } else if (identity.actingCapability === 'teacher' && rows[0].teacher_capability) {
        capability = 'teacher'; effectiveRole = 'teacher';
      }
    }
    return work(client, capability as C, effectiveRole);
  });
}

export async function adminTransaction<T>(schoolId: string, identity: Identity, work: (client: PoolClient) => Promise<T>): Promise<T> {
  return schoolTransaction(schoolId, identity, async (client, _capability, role) => {
    if (role !== 'school_admin') throw invisible();
    return work(client);
  });
}

export async function sessionView(identity: Identity): Promise<Session> {
  const memberships: Membership[] = [];
  for (const schoolId of syntheticSchools()) {
    const membership = await tenantTransaction(getAppPool(), schoolId, identity.userId, async client => {
      await liveSession(client, identity);
      const { rows } = await client.query<{ role: Role; name: string; teacher_capability: boolean; guardian_capability: boolean }>(
        `SELECT m.role,s.name,
          core.valid_member($1,$2,'teacher') AS teacher_capability,
          core.valid_member($1,$2,'guardian') AS guardian_capability
        FROM core.memberships m
        JOIN core.schools s ON s.school_id=m.school_id WHERE m.school_id=$1 AND m.user_id=$2 AND core.valid_member($1,$2)`,
        [schoolId, identity.userId]);
      if (!rows[0]) return null;
      const classes = await client.query<{ id: string }>('SELECT id FROM core.classes WHERE school_id=$1 ORDER BY id', [schoolId]);
      const scopes = await client.query<GradeScope>('SELECT id,stage,grade FROM core.grade_assignments WHERE school_id=$1 AND user_id=$2 AND active ORDER BY stage,grade', [schoolId, identity.userId]);
      const primary = capabilityOf(rows[0].role);
      const capabilities: Capability[] = [primary];
      if (primary === 'teacher' && rows[0].guardian_capability) capabilities.push('guardian');
      if (primary === 'guardian' && rows[0].teacher_capability) capabilities.push('teacher');
      const acting = identity.actingCapability;
      const capability = acting && (primary === 'teacher' || primary === 'guardian')
        && acting !== primary && capabilities.includes(acting) ? acting : primary;
      return { schoolId, schoolName: rows[0].name, role: rows[0].role, capability,
        capabilities, classIds: classes.rows.map(row => row.id),
        gradeScopes: scopes.rows.map(row => ({ id: row.id, stage: row.stage as Stage, grade: row.grade })) } as Membership;
    });
    if (membership) memberships.push(membership);
  }
  return { user: { id: identity.userId, displayName: identity.displayName }, csrfToken: identity.csrfToken, memberships };
}

export async function login(req: Request, res: Response, input: unknown): Promise<Session> {
  ensureSynthetic();
  checkOrigin(req);
  const { actorKey } = z.object({ actorKey: z.enum(demoActorKeys) }).strict().parse(input);
  const { rows } = await getAppPool().query('SELECT id,display_name FROM auth.accounts WHERE actor_key=$1 AND active', [actorKey]);
  if (!rows[0]) throw invisible();
  const token = randomBytes(32).toString('hex');
  const csrfToken = csrfFor(token);
  const identity = { userId: rows[0].id, displayName: rows[0].display_name, tokenHash: digest(token), csrfToken };
  const client = await getAppPool().connect();
  try {
    await client.query('BEGIN');
    const oldToken: unknown = req.cookies?.[COOKIE_NAME];
    if (typeof oldToken === 'string' && /^[a-f0-9]{64}$/.test(oldToken)) await client.query('DELETE FROM auth.sessions WHERE token_hash=$1', [digest(oldToken)]);
    await client.query('DELETE FROM auth.sessions WHERE expires_at<=statement_timestamp()');
    await client.query('INSERT INTO auth.sessions(token_hash,account_id,csrf_hash,expires_at) VALUES ($1,$2,$3,$4)', [identity.tokenHash, identity.userId, digest(csrfToken), new Date(Date.now() + SESSION_AGE_MS)]);
    await client.query('COMMIT');
  } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  res.cookie(COOKIE_NAME, token, { httpOnly: true, sameSite: 'strict', secure: secureSessionCookie(), path: '/v1', maxAge: SESSION_AGE_MS });
  return sessionView(identity);
}

export async function logout(identity: Identity, res: Response): Promise<{ ok: true }> {
  await getAppPool().query('DELETE FROM auth.sessions WHERE token_hash=$1', [identity.tokenHash]);
  res.clearCookie(COOKIE_NAME, { httpOnly: true, sameSite: 'strict', secure: secureSessionCookie(), path: '/v1' });
  return { ok: true };
}
