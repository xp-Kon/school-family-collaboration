import { useCallback, useEffect, useRef, useState } from 'react';
import type { ApiError } from '../../../packages/contracts/src';

// status 0 = 没发出去
export class RequestError extends Error {
  constructor(public status: number, message: string, public code = '', public requestId = '') {
    super(message);
  }
}

export function asError(error: unknown): RequestError {
  return error instanceof RequestError ? error : new RequestError(0, '未提交：无法连接服务。当前页面的内容保持不变；连接恢复后可用原请求重试，结果以服务端为准。');
}

export function isDemoMode(): boolean {
  return typeof window !== 'undefined'
    && (window as Window & { __STSF_DEMO__?: boolean }).__STSF_DEMO__ === true;
}

export async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
  if (isDemoMode()) {
    const handler = (window as Window & {
      __STSF_DEMO_REQUEST__?: (path: string, options?: RequestInit) => Promise<unknown>;
    }).__STSF_DEMO_REQUEST__;
    if (typeof handler !== 'function') {
      throw new RequestError(500, '演示数据层未加载，请刷新页面。', 'DEMO_UNAVAILABLE', 'demo');
    }
    try {
      return await handler(path, options) as T;
    } catch (error) {
      const failure = error as { demoStatus?: unknown; demoMessage?: unknown; demoCode?: unknown };
      if (typeof failure.demoStatus === 'number') {
        throw new RequestError(failure.demoStatus, typeof failure.demoMessage === 'string'
          ? failure.demoMessage : '演示站无法完成该操作。', typeof failure.demoCode === 'string'
          ? failure.demoCode : 'DEMO_READ_ONLY', 'demo');
      }
      throw error;
    }
  }
  const headers = new Headers(options.headers);
  let acting: string | null = null;
  try {
    const stored = window.localStorage.getItem('stsf-acting-capability');
    if (stored === 'teacher' || stored === 'guardian') acting = stored;
  } catch { acting = null; }
  if (acting) headers.set('X-Acting-Capability', acting);
  const response = await fetch(`/v1${path}`, { ...options, headers, credentials: 'same-origin', cache: 'no-store' });
  const data: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const detail = data as Partial<ApiError> | null;
    throw new RequestError(response.status, detail?.message || '服务未能完成请求。', detail?.code, detail?.requestId);
  }
  // 2xx 但空体也当失败
  if (data === null) throw new RequestError(502, '服务返回了无法识别的响应。请勿把本次操作视为成功。');
  return data as T;
}

export function uploadFile<T>(path: string, file: Blob, options: {
  filename: string;
  mimeType: string;
  csrf?: string;
  signal?: AbortSignal;
}): Promise<T> {
  const query = `?filename=${encodeURIComponent(options.filename)}&mimeType=${encodeURIComponent(options.mimeType)}`;
  return request<T>(`${path}${query}`, {
    method: 'POST',
    body: file,
    signal: options.signal,
    headers: {
      'Content-Type': 'application/octet-stream',
      'Idempotency-Key': crypto.randomUUID(),
      ...(options.csrf ? { 'X-CSRF-Token': options.csrf } : {}),
    },
  });
}

// path + revision 判断数据是否过期
export function useResource<T>(path: string | null, onUnauthorized: () => void) {
  const [revision, setRevision] = useState(0);
  const [state, setState] = useState<{ path: string | null; revision: number; data: T | null; error: RequestError | null }>({ path: null, revision: -1, data: null, error: null });
  const reload = useCallback(() => setRevision(value => value + 1), []);
  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    request<T>(path, { signal: controller.signal }).then(data => {
      if (!controller.signal.aborted) setState({ path, revision, data, error: null });
    }).catch(error => {
      if (controller.signal.aborted) return;
      const failure = asError(error);
      setState({ path, revision, data: null, error: failure });
      // 只有 401 踢回登录页
      if (failure.status === 401) onUnauthorized();
    });
    return () => controller.abort();
  }, [path, revision, onUnauthorized]);
  const current = state.path === path && state.revision === revision;
  return { data: current ? state.data : null, error: current ? state.error : null, loading: !!path && (!current || (!state.data && !state.error)), reload };
}

type Command<T> = {
  path: string;
  body: unknown;
  csrf?: string;
  label: string;
  onSuccess: (data: T) => void;
};
type Pending = {
  path: string;
  body: string;
  csrf?: string;
  label: string;
  key: string;
  denied?: boolean;
  onSuccess: (data: unknown) => void;
};

export function useAction(onUnauthorized: () => void, onDenied?: () => void) {
  const pending = useRef<Pending | null>(null);
  const active = useRef(true);
  const controller = useRef<AbortController | null>(null);
  const inFlight = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<RequestError | null>(null);
  const [label, setLabel] = useState('');
  useEffect(() => {
    active.current = true;
    return () => { active.current = false; pending.current = null; controller.current?.abort(); };
  }, []);
  async function send(job: Pending) {
    // 连点两下在这里挡掉
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    controller.current = new AbortController();
    try {
      const data = await request<unknown>(job.path, {
        method: 'POST',
        signal: controller.current.signal,
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': job.key, ...(job.csrf ? { 'X-CSRF-Token': job.csrf } : {}) },
        body: job.body,
      });
      if (!active.current) return;
      pending.current = null;
      inFlight.current = false;
      setBusy(false);
      setLabel('');
      job.onSuccess(data);
      if (job.denied) onDenied?.();
    } catch (cause) {
      if (!active.current) return;
      const failure = asError(cause);
      inFlight.current = false;
      setBusy(false);
      setError(failure);
      if (failure.status === 401) {
        pending.current = null;
        setLabel('');
        onUnauthorized();
      } else if (failure.status === 403 || failure.status === 404) {
        job.denied = true;
        onDenied?.();
      }
    }
  }
  function run<T>(command: Command<T>) {
    if (pending.current) return;
    const job: Pending = { ...command, body: JSON.stringify(command.body), key: crypto.randomUUID(), onSuccess: data => command.onSuccess(data as T) };
    pending.current = job;
    setLabel(job.label);
    void send(job);
  }
  function discard() {
    if (busy || (pending.current && error && (error.status === 0 || error.status >= 500))) return;
    pending.current = null;
    setError(null);
    setLabel('');
  }
  // 409 不自动重发
  return { run, busy, error, label, locked: !!pending.current, discard, retry: () => { if (pending.current && error?.status !== 409) void send(pending.current); } };
}

export type Action = ReturnType<typeof useAction>;
