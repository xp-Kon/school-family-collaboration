import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { HttpException } from '@nestjs/common';
import type { Request, Response } from 'express';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { protectedActorKeys, protectedContract, type ProtectedSession } from '../../../packages/contracts/src/protected.js';
import { protectedActors } from '../../../packages/protected-database/src/registry.js';
import { ensureProtectedSynthetic, protectedTransaction, type ProtectedPurpose } from '../../../packages/protected-database/src/pool.js';

export class ProtectedFailure extends HttpException {
  constructor(readonly code: string, message: string, status: number) { super(message, status); }
}
export const invisible = () => new ProtectedFailure('NOT_FOUND', '对象不可见或当前无权访问', 404);
export const conflict = () => new ProtectedFailure('CONFLICT', '版本、状态或请求内容冲突，请刷新后重试', 409);
export const invalid = () => new ProtectedFailure('INVALID_INPUT', '输入格式或范围无效', 400);
export const uuid = z.string().uuid();
export const version = z.number().int().min(1).max(2147483646);
export const expected = z.object({ expectedVersion: version }).strict();
export const empty = z.object({}).strict();
export type TrackedRequest = Request & { requestId: string };
export type EventCode = 'login' | 'logout' | 'session' | 'policy' | 'list' | 'queue' | 'read' | 'create' | 'claim' | 'statements' | 'entries' | 'transitions' | 'appeals' | 'grant' | 'revoke' | 'identity' | 'handover';
export interface ActorRow { id: string; school_id: string; display_name: string; school_name: string; role: 'student' | 'protector'; student_id: string | null; can_receive: boolean; can_manage_access: boolean; can_write: boolean; version: number }
export interface Context { client: PoolClient; actor: ActorRow; requestId: string; tokenHash: string; csrfToken: string; authorizationVersion: number }
const age = 8 * 60 * 60 * 1000;
// SESSION_COOKIE_SECURE=1 强制 Secure，0 关闭，不设置时仅生产环境开启
export function secureCookies(): boolean {
  const setting = process.env.SESSION_COOKIE_SECURE;
  if (setting === '1') return true;
  if (setting === '0') return false;
  return process.env.NODE_ENV === 'production';
}
const cookie = { httpOnly: true, sameSite: 'strict' as const, secure: secureCookies(), path: protectedContract.cookie.path };
export const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const csrfFor = (token: string) => createHmac('sha256', token).update('stsf:protected:csrf:v1').digest('hex');
export function ensureEnvironment(): void {
  ensureProtectedSynthetic();
  const origin = new URL(process.env.WEB_ORIGIN ?? '');
  if (origin.protocol !== 'http:' || !['127.0.0.1','localhost','[::1]'].includes(origin.hostname) || origin.origin !== process.env.WEB_ORIGIN) throw new Error('Exact local WEB_ORIGIN required');
}
export function origin(req: Request): void {
  if (req.get('Origin') !== process.env.WEB_ORIGIN) throw new ProtectedFailure('ORIGIN_REJECTED', '请求来源不受信任', 403);
}
export function sessionView(ctx: Context): ProtectedSession {
  const a = ctx.actor;
  return { actor: { id: a.id, displayName: a.display_name, role: a.role }, schoolId: a.school_id, schoolName: a.school_name,
    studentId: a.student_id, csrfToken: ctx.csrfToken, canReceive: a.can_receive, canManageAccess: a.can_manage_access };
}
export async function record(ctx: Context, code: EventCode, objectId: string | null = null, objectVersion: number | null = null, write = false, replay = false): Promise<void> {
  const values = [ctx.actor.school_id, randomUUID(), ctx.actor.id, code, objectId, objectVersion, ctx.authorizationVersion, ctx.requestId];
  await ctx.client.query(`INSERT INTO protection.audit_events(school_id,id,actor_id,code,object_id,object_version,authorization_version,request_id,result)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [...values, replay ? 'replayed' : 'allowed']);
  if (write && !replay) await ctx.client.query(`INSERT INTO protection.outbox(school_id,id,actor_id,code,object_id,object_version,authorization_version,request_id,result)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,'recorded')`, [values[0], randomUUID(), ...values.slice(2)]);
}
function keyHash(req: Request): string {
  const key = z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/).parse(req.get('Idempotency-Key'));
  return digest(key);
}
function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  return `{${Object.entries(value).sort(([a],[b]) => a.localeCompare(b)).map(([k,v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
}
export interface Reference { id: string | null; version: number | null }
// 只存引用，不存响应体和理由；重建响应与当前权限校验交给调用方
export async function idempotent(ctx: Context, req: Request, code: EventCode, target: string | null, effect: () => Promise<Reference>): Promise<{ ref: Reference; replay: boolean }> {
  const key = keyHash(req);
  const body = digest(canonical({ code, target, path: req.path, body: req.body, session: code === 'logout' ? ctx.tokenHash : null }));
  const prior = await ctx.client.query(`SELECT body_hash,result_id,result_version FROM protection.idempotency_keys WHERE school_id=$1 AND actor_id=$2 AND key_hash=$3`, [ctx.actor.school_id,ctx.actor.id,key]);
  if (prior.rows[0]) {
    if (prior.rows[0].body_hash !== body) throw conflict();
    return { ref: { id: prior.rows[0].result_id, version: prior.rows[0].result_version }, replay: true };
  }
  const ref = await effect();
  await ctx.client.query(`INSERT INTO protection.idempotency_keys(school_id,actor_id,key_hash,body_hash,code,target_id,result_id,result_version) VALUES($1,$2,$3,$4,$5,$6,$7,$8)`, [ctx.actor.school_id,ctx.actor.id,key,body,code,target,ref.id,ref.version]);
  return { ref, replay: false };
}
export async function authenticated<T>(req: TrackedRequest, purpose: ProtectedPurpose, school: string | undefined, work: (ctx: Context) => Promise<T>): Promise<T> {
  const token: unknown = req.cookies?.[protectedContract.cookie.name];
  if (typeof token !== 'string' || !/^[a-f0-9-]{36}\.[a-f0-9]{64}$/.test(token)) throw new ProtectedFailure('UNAUTHENTICATED','请先进入保密求助',401);
  const registry = protectedActors.find(a => a.id === token.slice(0,36));
  if (!registry) throw new ProtectedFailure('UNAUTHENTICATED','会话无效',401);
  if (school !== undefined) { uuid.parse(school); if (school !== registry.school) throw invisible(); }
  if (req.method === 'POST') { origin(req); keyHash(req); }
  return protectedTransaction(registry.school,registry.id,purpose,async client => {
    const tokenHash = digest(token);
    const rows = await client.query(`SELECT a.*,s.csrf_hash FROM protection.actors a JOIN protection.sessions s ON s.school_id=a.school_id AND s.actor_id=a.id
      WHERE a.school_id=$1 AND a.id=$2 AND a.active AND s.token_hash=$3 AND s.revoked_at IS NULL AND s.expires_at>statement_timestamp()`, [registry.school,registry.id,tokenHash]);
    if (!rows.rows[0]) throw new ProtectedFailure('UNAUTHENTICATED','会话已到期或身份已停用',401);
    if (req.method === 'POST') {
      const supplied = req.get('X-CSRF-Token');
      if (!supplied || !/^[a-f0-9]{64}$/.test(supplied) || !timingSafeEqual(Buffer.from(digest(supplied)),Buffer.from(rows.rows[0].csrf_hash))) throw new ProtectedFailure('CSRF_REJECTED','请求校验失败，请重新登录',403);
    }
    const actor = rows.rows[0] as ActorRow;
    return work({ client,actor,requestId:req.requestId,tokenHash,csrfToken:csrfFor(token),authorizationVersion:actor.version });
  });
}
export async function login(req: TrackedRequest, res: Response): Promise<ProtectedSession> {
  ensureEnvironment(); origin(req);
  const input = z.object({ actorKey: z.enum(protectedActorKeys) }).strict().parse(req.body);
  const a = protectedActors.find(a => a.key === input.actorKey)!;
  const token = `${a.id}.${randomBytes(32).toString('hex')}`;
  const tokenHash = digest(token), csrfToken = csrfFor(token);
  // 切换身份只吊销当前 cookie 对应的旧会话，不是该 actor 的所有会话；
  // 会话表是 FORCE RLS，所以要先在旧身份自己的事务上下文里吊销
  const presented = req.cookies?.[protectedContract.cookie.name];
  const presentedToken = typeof presented === 'string' ? presented : null;
  const previous = presentedToken ? protectedActors.find(actor => actor.id === presentedToken.slice(0,36)) : undefined;
  if (presentedToken && previous && previous.id !== a.id) await protectedTransaction(previous.school,previous.id,'session',client =>
    client.query('UPDATE protection.sessions SET revoked_at=clock_timestamp() WHERE school_id=$1 AND actor_id=$2 AND token_hash=$3 AND revoked_at IS NULL', [previous.school,previous.id,digest(presentedToken)]));
  const result = await protectedTransaction(a.school,a.id,'session',async client => {
    const row = await client.query('SELECT * FROM protection.actors WHERE school_id=$1 AND id=$2 AND active', [a.school,a.id]);
    if (!row.rows[0]) throw invisible();
    const ctx: Context = { client,actor:row.rows[0],requestId:req.requestId,tokenHash,csrfToken,authorizationVersion:row.rows[0].version };
    if (presentedToken) await client.query('UPDATE protection.sessions SET revoked_at=clock_timestamp() WHERE school_id=$1 AND actor_id=$2 AND token_hash=$3 AND revoked_at IS NULL', [a.school,a.id,digest(presentedToken)]);
    await client.query('INSERT INTO protection.sessions(school_id,token_hash,actor_id,csrf_hash,expires_at) VALUES($1,$2,$3,$4,$5)', [a.school,tokenHash,a.id,digest(csrfToken),new Date(Date.now()+age)]);
    await record(ctx,'login',null,null,true);
    return sessionView(ctx);
  });
  res.cookie(protectedContract.cookie.name,token,{ ...cookie,maxAge:age });
  return result;
}
export async function logout(req: TrackedRequest, res: Response): Promise<{ok:true}> {
  empty.parse(req.body);
  await authenticated(req,'session',undefined,async ctx => {
    const { replay } = await idempotent(ctx,req,'logout',null,async () => {
      await ctx.client.query('UPDATE protection.sessions SET revoked_at=clock_timestamp() WHERE school_id=$1 AND token_hash=$2', [ctx.actor.school_id,ctx.tokenHash]);
      return { id:null,version:null };
    });
    await record(ctx,'logout',null,null,true,replay);
  });
  res.clearCookie(protectedContract.cookie.name,cookie);
  return { ok:true };
}
