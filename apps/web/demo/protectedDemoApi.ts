import { RequestError } from '../src/api';
import type { ProtectedSession } from '../../../packages/contracts/src/protected';

interface CapturedResponse { status: number; body: unknown }
interface CapturedRole {
  session: ProtectedSession;
  responses: Record<string, CapturedResponse>;
}
interface CapturedProtected {
  actors: { actors: { key: string; displayName: string; role: string; schoolName: string; schoolId: string }[] };
  data: Record<string, CapturedRole>;
}

// 同 demoApi，回放数据不内联，作为静态资源在启动时加载
const CAPTURED_URL = new URL('./captured-protected.json', import.meta.url).href;
const ACTOR_KEY = 'stsf-demo-protected-actor';
const READ_ONLY = '静态一比一回放以浏览为主；该写操作请在本地完整环境体验。';

let captured: CapturedProtected | null = null;
let loading: Promise<void> | null = null;

function isCapturedProtected(value: unknown): value is CapturedProtected {
  const raw = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  return Boolean(raw && raw.actors && typeof raw.actors === 'object' && raw.data && typeof raw.data === 'object');
}

/** 启动时加载保密求助的回放数据，并发调用共用一个请求 */
export function loadProtectedDemoData(): Promise<void> {
  if (captured) return Promise.resolve();
  if (!loading) {
    loading = fetchCaptured().catch(cause => { loading = null; throw cause; });
  }
  return loading;
}

async function fetchCaptured(): Promise<void> {
  let response: Response;
  try {
    response = await fetch(CAPTURED_URL, { credentials: 'same-origin' });
  } catch {
    throw new RequestError(0, '保密求助回放数据加载失败，请确认本地静态服务已启动后刷新页面。', 'DEMO_DATA_UNAVAILABLE');
  }
  if (!response.ok) {
    throw new RequestError(0, `保密求助回放数据加载失败（HTTP ${response.status}）。请刷新页面重试。`, 'DEMO_DATA_UNAVAILABLE');
  }
  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch {
    throw new RequestError(0, '保密求助回放数据无法解析，请确认静态资源未被截断。', 'DEMO_DATA_INVALID');
  }
  if (!isCapturedProtected(parsed)) {
    throw new RequestError(0, '保密求助回放数据格式不正确，请重新生成演示资源。', 'DEMO_DATA_INVALID');
  }
  captured = parsed;
}

function requireData(): CapturedProtected {
  if (!captured) {
    throw new RequestError(409, '保密求助回放数据尚未加载完成，请稍后重试。', 'DEMO_NOT_READY');
  }
  return captured;
}

function storedActor(data: CapturedProtected): string | null {
  try {
    const value = window.sessionStorage.getItem(ACTOR_KEY);
    return value && data.data[value] ? value : null;
  } catch { return null; }
}

function rememberActor(key: string | null): void {
  try {
    if (key) window.sessionStorage.setItem(ACTOR_KEY, key);
    else window.sessionStorage.removeItem(ACTOR_KEY);
  } catch { /* 存储不可用 */ }
}

function activeRole(data: CapturedProtected): CapturedRole {
  const key = storedActor(data);
  if (!key) throw new RequestError(401, '请选择测试数据身份进入保密求助区。', 'UNAUTHENTICATED');
  return data.data[key]!;
}

function lookup(role: CapturedRole, pathname: string, search: string): CapturedResponse | undefined {
  const exact = role.responses[`${pathname}${search}`];
  if (exact) return exact;
  return Object.entries(role.responses).find(([candidate]) => candidate.split('?')[0] === pathname)?.[1];
}

async function bodyOf(options?: RequestInit): Promise<Record<string, unknown>> {
  if (!options?.body || typeof options.body !== 'string') return {};
  try { return JSON.parse(options.body) as Record<string, unknown>; } catch { return {}; }
}

function policyFor(data: CapturedProtected, role: CapturedRole, schoolId: string): unknown {
  const own = role.responses[`/schools/${schoolId}/policy`];
  if (own) return own.body;
  for (const other of Object.values(data.data)) {
    if (other.session.schoolId !== schoolId) continue;
    const found = other.responses[`/schools/${schoolId}/policy`];
    if (found) return found.body;
  }
  return null;
}

export async function demoProtectedRequest<T>(rawPath: string, options: RequestInit = {}): Promise<T> {
  const method = (options.method ?? 'GET').toUpperCase();
  const url = new URL(`http://protected${rawPath}`);
  const path = url.pathname;

  const data = requireData();

  if (method === 'GET' && path === '/demo/actors') return data.actors as T;
  if (method === 'POST' && path === '/demo/login') {
    const input = await bodyOf(options);
    const key = typeof input.actorKey === 'string' ? input.actorKey : '';
    const role = data.data[key];
    if (!role) throw new RequestError(400, '该测试数据身份不在演示范围内。', 'INVALID_INPUT');
    rememberActor(key);
    return role.session as T;
  }
  if (method === 'GET' && path === '/session') return activeRole(data).session as T;
  if (method === 'POST' && path === '/logout') {
    rememberActor(null);
    return { ok: true } as T;
  }

  const role = activeRole(data);
  if (method === 'POST' && path.endsWith('/identity-access')) {
    const input = await bodyOf(options);
    if (typeof input.reason !== 'string' || !input.reason.trim()) {
      throw new RequestError(400, '请填写必要的保护理由，不能只含空白。', 'INVALID_INPUT');
    }
    const found = role.responses[path];
    if (found?.status === 200) return found.body as T;
    throw new RequestError(409, '当前演示数据未包含该求助的身份查看结果。', 'DEMO_UNAVAILABLE');
  }
  if (method !== 'GET') throw new RequestError(409, READ_ONLY, 'DEMO_READ_ONLY');

  const found = lookup(role, path, url.search);
  if (found) return found.body as T;
  if (path.endsWith('/cases')) return { items: [], nextCursor: null } as T;
  if (path.endsWith('/intake-queue')) return { items: [], nextCursor: null } as T;
  const schoolId = role.session.schoolId;
  if (path === `/schools/${schoolId}/policy`) {
    const policy = policyFor(data, role, schoolId);
    if (policy) return policy as T;
  }
  throw new RequestError(409, '该演示数据暂不可用，请返回列表后重试。', 'DEMO_UNAVAILABLE');
}