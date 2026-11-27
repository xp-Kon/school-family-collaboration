import { useCallback, useEffect, useRef, useState } from 'react';
import { protectedContract } from '../../../packages/contracts/src/protected';
import type { ProtectedCaseView, ProtectedSession } from '../../../packages/contracts/src/protected';
import { RequestError, asError } from './api';
import type { ApiError } from '../../../packages/contracts/src';

export async function protectedRequest<T>(path: string, options: RequestInit = {}): Promise<T> {
  const demo = (window as Window & { __STSF_DEMO_PROTECTED_REQUEST__?: (input: string, init?: RequestInit) => Promise<unknown> }).__STSF_DEMO_PROTECTED_REQUEST__;
  if (demo) return demo(path, options) as Promise<T>;
  const response = await fetch(`${protectedContract.prefix}${path}`, {
    ...options, credentials: 'same-origin', cache: 'no-store', referrerPolicy: 'no-referrer',
  });
  const data: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const detail = data as Partial<ApiError> | null;
    throw new RequestError(response.status, typeof detail?.message === 'string' ? detail.message : '保密求助服务未能完成请求。', detail?.code);
  }
  if (data === null) throw new RequestError(502, '响应无法识别，不能视为操作成功。');
  return data as T;
}

export type AccessFailure = (error: RequestError) => void;
export function useProtectedResource<T>(path: string | null, onAccessFailure: AccessFailure) {
  const [revision, setRevision] = useState(0);
  const [state, setState] = useState<{ path: string | null; revision: number; data: T | null; error: RequestError | null }>({ path: null, revision: -1, data: null, error: null });
  const reload = useCallback(() => setRevision(value => value + 1), []);
  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    protectedRequest<T>(path, { signal: controller.signal }).then(data => {
      if (!controller.signal.aborted) setState({ path, revision, data, error: null });
    }).catch(cause => {
      if (controller.signal.aborted) return;
      const error = asError(cause);
      setState({ path, revision, data: null, error });
      if ([401, 403, 404].includes(error.status)) onAccessFailure(error);
    });
    return () => controller.abort();
  }, [path, revision, onAccessFailure]);
  const current = state.path === path && state.revision === revision;
  return { data: current ? state.data : null, error: current ? state.error : null, loading: !!path && (!current || (!state.data && !state.error)), reload };
}

// 原请求整份存下来，重试连幂等键一起重发
type Pending = {
  path: string;
  body: string;
  csrf?: string;
  key: string;
  label: string;
  onSuccess: (data: unknown) => void;
  result?: { data: unknown };
};

// 只有 ready 才能继续写
type SessionReview = 'ready' | 'checking' | 'failed' | 'invalid';
function sameSession(expected: ProtectedSession, current: ProtectedSession) {
  return expected.actor.id === current.actor.id && expected.schoolId === current.schoolId
    && expected.csrfToken === current.csrfToken && expected.actor.role === current.actor.role
    && expected.studentId === current.studentId && expected.canReceive === current.canReceive
    && expected.canManageAccess === current.canManageAccess;
}

export function useProtectedAction(onAccessFailure: AccessFailure, session?: ProtectedSession, casePath?: string) {
  // 用 ref，异步回调里要读最新值
  const pending = useRef<Pending | null>(null);
  const controller = useRef<AbortController | null>(null);
  const active = useRef(true);
  const inFlight = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<RequestError | null>(null);
  const [label, setLabel] = useState('');
  const reviewController = useRef<AbortController | null>(null);
  const reviewGeneration = useRef(0);
  const reviewState = useRef<SessionReview>('ready');
  const [review, setReview] = useState<SessionReview>('ready');
  const [reviewError, setReviewError] = useState<RequestError | null>(null);
  const markReview = useCallback((value: SessionReview) => {
    reviewState.current = value;
    setReview(value);
  }, []);
  const accessFailure = useCallback((failure: RequestError) => {
    controller.current?.abort();
    reviewController.current?.abort();
    reviewGeneration.current += 1;
    pending.current = null;
    inFlight.current = false;
    setBusy(false);
    setError(failure);
    setLabel('');
    setReviewError(null);
    if (session) markReview('invalid');
    onAccessFailure(failure);
  }, [onAccessFailure, session, markReview]);
  const complete = useCallback(() => {
    const job = pending.current;
    if (!active.current || controller.current?.signal.aborted || reviewState.current !== 'ready' || !job?.result) return;
    pending.current = null;
    inFlight.current = false;
    setBusy(false);
    setError(null);
    setLabel('');
    job.onSuccess(job.result.data);
  }, []);
  const recheckSession = useCallback(async () => {
    if (!session || !active.current || reviewState.current === 'invalid') return false;
    reviewController.current?.abort();
    const generation = ++reviewGeneration.current;
    markReview('checking');
    setReviewError(null);
    if (document.visibilityState !== 'visible') return false;
    const abort = new AbortController();
    reviewController.current = abort;
    const current = () => active.current && !abort.signal.aborted && generation === reviewGeneration.current;
    try {
      const job = pending.current;
      const handedOver = job?.path === `${casePath}/handover` && !!job.result;
      if (casePath && !handedOver) {
        const view = await protectedRequest<ProtectedCaseView>(casePath, { signal: abort.signal });
        if (!current()) return false;
        if (job?.path === `${casePath}/identity-access` && !view.canReadIdentity) {
          accessFailure(new RequestError(403, '当前求助的身份查看授权已变化，请重新确认。'));
          return false;
        }
      }
      const value = await protectedRequest<ProtectedSession>('/session', { signal: abort.signal });
      if (!current()) return false;
      if (!sameSession(session, value)) {
        accessFailure(new RequestError(403, '登录身份、会话或角色能力已变化，请重新确认当前授权。'));
        return false;
      }
      markReview('ready');
      complete();
      return true;
    } catch (cause) {
      if (!current()) return false;
      const failure = asError(cause);
      if ([401, 403, 404].includes(failure.status)) accessFailure(failure);
      else {
        markReview('failed');
        setReviewError(failure);
      }
      return false;
    }
  }, [session, casePath, markReview, accessFailure, complete]);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
      pending.current = null;
      inFlight.current = false;
      controller.current?.abort();
      reviewController.current?.abort();
      reviewGeneration.current += 1;
    };
  }, []);
  useEffect(() => {
    if (!session) return;
    // 用 generation 挡掉重复触发
    const focus = () => { if (document.visibilityState === 'visible') void recheckSession(); };
    const visibility = () => { void recheckSession(); };
    window.addEventListener('focus', focus);
    document.addEventListener('visibilitychange', visibility);
    return () => {
      window.removeEventListener('focus', focus);
      document.removeEventListener('visibilitychange', visibility);
    };
  }, [session, recheckSession]);
  async function send(job: Pending) {
    if (inFlight.current || !active.current || pending.current !== job || reviewState.current !== 'ready') return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    setLabel(job.label);
    const abort = new AbortController();
    controller.current = abort;
    try {
      const data = await protectedRequest<unknown>(job.path, {
        method: 'POST', signal: abort.signal,
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': job.key, ...(job.csrf ? { 'X-CSRF-Token': job.csrf } : {}) },
        body: job.body,
      });
      if (!active.current || abort.signal.aborted || pending.current !== job) return;
      job.result = { data };
      inFlight.current = false;
      setBusy(false);
      if (session) await recheckSession();
      else complete();
    } catch (cause) {
      if (!active.current || abort.signal.aborted || pending.current !== job) return;
      const failure = asError(cause);
      inFlight.current = false;
      setBusy(false);
      setError(failure);
      if ([401, 403, 404].includes(failure.status)) accessFailure(failure);
    }
  }
  function run<T>(command: { path: string; body: unknown; csrf?: string; label: string; onSuccess: (data: T) => void }) {
    if (pending.current || !active.current || reviewState.current !== 'ready') return;
    const job: Pending = { ...command, body: JSON.stringify(command.body), key: crypto.randomUUID(), onSuccess: data => command.onSuccess(data as T) };
    pending.current = job;
    void send(job);
  }
  const uncertain = !!error && (error.status === 0 || error.status >= 500);
  return {
    run, busy, error, label, uncertain, locked: !!pending.current || review !== 'ready',
    sessionBlocked: review !== 'ready', reviewError, recheckSession, accessFailure,
    retry: async () => {
      const job = pending.current;
      if (!job || !uncertain || inFlight.current || reviewState.current !== 'ready') return;
      if (session && !await recheckSession()) return;
      if (pending.current === job) await send(job);
    },
    clearKnownFailure: () => {
      if (inFlight.current || uncertain || pending.current?.result || reviewState.current !== 'ready') return false;
      pending.current = null;
      setError(null);
      setLabel('');
      return true;
    },
  };
}
export type ProtectedAction = ReturnType<typeof useProtectedAction>;
