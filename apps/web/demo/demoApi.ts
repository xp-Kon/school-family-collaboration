import type { DemoActor, Session, SchoolContext } from '../../../packages/contracts/src/index.js';

interface CapturedResponse { status: number; body: unknown }
interface CapturedRole {
  session: Session;
  context: SchoolContext | null;
  responses: Record<string, CapturedResponse>;
}
interface CapturedData {
  capturedAt: string;
  actors: { actors: DemoActor[] };
  data: Record<string, CapturedRole>;
}

class DemoFailure extends Error {
  constructor(readonly demoStatus: number, readonly demoMessage: string, readonly demoCode = 'DEMO_READ_ONLY') {
    super(demoMessage);
  }
}

// 回放数据是独立静态资源，构建后按需加载，避免 1 MB 以上的 JSON 进首屏主包
const CAPTURED_URL = new URL('./captured-ui.json', import.meta.url).href;
const ACTOR_KEY = 'stsf-demo-actor';

let captured: CapturedData | null = null;
let loading: Promise<void> | null = null;

function isCapturedData(value: unknown): value is CapturedData {
  const raw = asObject(value);
  return Boolean(raw && typeof raw.capturedAt === 'string' && asObject(raw.actors) && asObject(raw.data));
}

/** 启动时加载回放数据，并发调用共用一个请求，失败后可以重试 */
export function loadDemoData(): Promise<void> {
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
    throw new DemoFailure(0, '回放数据加载失败，请确认本地静态服务已启动后刷新页面。', 'DEMO_DATA_UNAVAILABLE');
  }
  if (!response.ok) {
    throw new DemoFailure(0, `回放数据加载失败（HTTP ${response.status}）。请刷新页面重试。`, 'DEMO_DATA_UNAVAILABLE');
  }
  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch {
    throw new DemoFailure(0, '回放数据无法解析，请确认静态资源未被截断。', 'DEMO_DATA_INVALID');
  }
  if (!isCapturedData(parsed)) {
    throw new DemoFailure(0, '回放数据格式不正确，请重新生成演示资源。', 'DEMO_DATA_INVALID');
  }
  captured = parsed;
}

/** 数据没加载完就不接请求，避免渲染出空白页 */
function requireData(): CapturedData {
  if (!captured) {
    throw new DemoFailure(503, '演示回放数据尚未加载完成，请稍后重试。', 'DEMO_NOT_READY');
  }
  return captured;
}

function storedActor(data: CapturedData): string | null {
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

function activeRole(data: CapturedData): CapturedRole {
  const key = storedActor(data);
  if (!key) throw new DemoFailure(401, '请选择合成身份后进入工作台。', 'UNAUTHENTICATED');
  return data.data[key]!;
}

function normalize(path: string): string {
  return path.startsWith('/v1/') ? path : `/v1${path.startsWith('/') ? '' : '/'}${path}`;
}

function lookup(role: CapturedRole, pathname: string, search: string): CapturedResponse | undefined {
  const exact = role.responses[`${pathname}${search}`];
  if (exact) return exact;
  const byPath = Object.entries(role.responses).find(([candidate]) => candidate.split('?')[0] === pathname);
  return byPath?.[1];
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function findHealthRecord(role: CapturedRole, id: string): Record<string, unknown> | null {
  for (const response of Object.values(role.responses)) {
    const body = asObject(response.body);
    const items = body && Array.isArray(body.items) ? body.items : Array.isArray(response.body) ? response.body : [];
    for (const item of items) {
      const row = asObject(item);
      if (row?.id === id && typeof row.summary === 'string' && typeof row.detail === 'string') return row;
    }
  }
  return null;
}

function findNotice(role: CapturedRole, id: string): Record<string, unknown> | null {
  for (const response of Object.values(role.responses)) {
    const body = asObject(response.body);
    const items = body && Array.isArray(body.items) ? body.items : Array.isArray(response.body) ? response.body : [];
    for (const item of items) {
      const row = asObject(item);
      if (row?.id === id && Array.isArray(row.recipients)) return row;
    }
  }
  return null;
}

async function bodyOf(options?: RequestInit): Promise<Record<string, unknown>> {
  if (!options?.body || typeof options.body !== 'string') return {};
  try { return JSON.parse(options.body) as Record<string, unknown>; } catch { return {}; }
}

export async function demoRequest<T>(rawPath: string, options: RequestInit = {}): Promise<T> {
  const method = (options.method ?? 'GET').toUpperCase();
  const url = new URL(`http://demo${rawPath}`);
  const path = url.pathname;

  const data = requireData();

  if (method === 'GET' && path === '/demo/actors') return data.actors as T;
  if (method === 'POST' && path === '/demo/login') {
    const body = await bodyOf(options);
    const key = typeof body.actorKey === 'string' ? body.actorKey : '';
    const role = data.data[key];
    if (!role) throw new DemoFailure(400, '该合成身份不在此演示范围内。', 'INVALID_INPUT');
    rememberActor(key);
    return role.session as T;
  }
  if (method === 'GET' && path === '/session') return activeRole(data).session as T;
  if (method === 'POST' && path === '/logout') {
    rememberActor(null);
    return { ok: true } as T;
  }

  const role = activeRole(data);
  const normalized = normalize(rawPath);

  if (method === 'GET') {
    const found = lookup(role, normalized.split('?')[0]!, url.search);
    if (found && found.status === 200) return found.body as T;

    if (path.endsWith('/context') && role.context) return role.context as T;

    const notice = path.match(/^\/schools\/[^/]+\/notifications\/([^/]+)$/);
    if (notice) {
      const detail = findNotice(role, notice[1]!);
      if (detail) return detail as T;
      throw new DemoFailure(404, '演示数据未包含这条通知。');
    }
    const attachments = path.match(/^\/schools\/[^/]+\/notifications\/([^/]+)\/attachments$/);
    if (attachments) return { items: [] } as T;
    const discussion = path.match(/^\/schools\/[^/]+\/notifications\/([^/]+)\/discussion$/);
    if (discussion) {
      const detail = findNotice(role, discussion[1]!);
      return {
        notificationId: discussion[1], recordOnly: true, locked: false, canLock: false,
        notificationVersion: Number(detail?.contentVersion ?? 1), items: [], nextCursor: null,
      } as T;
    }
    const preview = path.match(/^\/schools\/[^/]+\/notifications\/([^/]+)\/preview$/);
    if (preview) {
      const detail = findNotice(role, preview[1]!);
      const recipients = detail && Array.isArray(detail.recipients) ? detail.recipients : [];
      const students = new Set(recipients.map(row => asObject(row)?.studentId).filter(Boolean));
      return { students: students.size, recipients: recipients.length, simulatedMessages: recipients.length } as T;
    }
    if (path.endsWith('/school-teachers')) return { items: [] } as T;
    if (path.endsWith('/notification-preferences')) {
      return {
        reminderDays: 3, quietFrom: '21:00', quietTo: '07:00', channel: 'online',
        informationEnabled: true, receiptEnabled: true, version: 0, updatedAt: null, quietNow: false,
      } as T;
    }
    if (path.endsWith('/notification-dispatches')) return { items: [] } as T;
    if (path.endsWith('/appointments') || path.endsWith('/appointment-slots')) return { items: [], nextCursor: null } as T;
    const healthRecord = path.match(/\/health-records\/([^/]+)$/);
    if (healthRecord) {
      const record = findHealthRecord(role, healthRecord[1]!);
      if (record) return record as T;
    }
    throw new DemoFailure(404, '该页面数据未包含在静态回放中。');
  }

  const response = path.match(/^\/schools\/[^/]+\/notifications\/([^/]+)\/responses$/);
  if (method === 'POST' && response) {
    const detail = findNotice(role, response[1]!);
    if (!detail) throw new DemoFailure(404, '演示数据未包含这条通知。');
    const body = await bodyOf(options);
    const studentId = String(body.studentId ?? '');
    const recipients = Array.isArray(detail.recipients) ? detail.recipients : [];
    const row = asObject(recipients.find(item => asObject(item)?.studentId === studentId)) ?? asObject(recipients[0]);
    if (row) {
      if (body.type === 'read') row.readAt = new Date().toISOString();
      if (body.type === 'received') row.receivedAt = new Date().toISOString();
      if (body.type === 'participation') row.participation = body.value === 'no' ? 'no' : 'yes';
      row.channel = body.channel === 'phone' || body.channel === 'paper' ? body.channel : 'online';
    }
    return { ...detail } as unknown as T;
  }

  throw new DemoFailure(403, '静态一比一回放以浏览为主；该写操作请在本地完整环境体验。');
}