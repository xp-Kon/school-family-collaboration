import { useCallback, useEffect, useRef, useState } from 'react';
import type { ProtectedActorKey, ProtectedActorOption, ProtectedSession } from '../../../packages/contracts/src/protected';
import { asError } from './api';
import type { RequestError } from './api';
import { protectedRequest, useProtectedAction, useProtectedResource } from './protectedApi';
import { EmergencyGuidance, ProtectedBoundary, ProtectedError, ProtectedFeedback } from './protectedUi';
import { ProtectedWorkspace } from './ProtectedWorkspace';
import { Loading } from './ui';
import './protected.css';

const ignoreAccessFailure = () => {};

// 登录完成后重新 GET /session，不拿迟到的登录响应当真
function ProtectedLogin({ onLogin, onLock }: { onLogin: () => void; onLock: (locked: boolean) => void }) {
  const actors = useProtectedResource<{ actors: ProtectedActorOption[] }>('/demo/actors', ignoreAccessFailure);
  const [actorKey, setActorKey] = useState<ProtectedActorKey | ''>('');
  const [generation, setGeneration] = useState(0);
  const clear = useCallback(() => { setActorKey(''); setGeneration(value => value + 1); actors.reload(); }, [actors.reload]);
  const action = useProtectedAction(clear);
  useEffect(() => { onLock(action.locked); return () => onLock(false); }, [action.locked, onLock]);
  return <section className="login-card" aria-labelledby="protected-login-title">
    <h2 id="protected-login-title">保密求助身份</h2>
    <p>学生可直接进入，无需先登录协作工作台。此处不读取或使用协作工作台身份。</p>
    <p className="fine-print">测试数据入口：本页身份与求助记录均为测试数据，不代表真实人员或真实处置。</p>
    {actors.loading && <Loading text="正在读取测试数据身份…" />}
    {actors.error && <ProtectedError error={actors.error} retry={action.locked ? undefined : clear} />}
    {actors.data && <form key={generation} autoComplete="off" onSubmit={event => {
      event.preventDefault();
      if (!actorKey) return;
      action.run<ProtectedSession>({ path: '/demo/login', body: { actorKey }, label: '进入保密求助区', onSuccess: onLogin });
    }}>
      <fieldset disabled={action.locked}>
        <label htmlFor="protected-actor">测试数据身份</label>
        <select id="protected-actor" required value={actorKey} onChange={event => setActorKey(event.target.value as ProtectedActorKey | '')}>
          <option value="">请选择，不会自动登录</option>
          {actors.data.actors.map(actor => <option key={actor.key} value={actor.key}>{actor.displayName} · {actor.role === 'student' ? '学生' : '保护人员'} · {actor.schoolName}</option>)}
        </select>
        <label className="check-label"><input type="checkbox" required />我确认从测试数据入口使用所选测试身份进入保密求助区。</label>
        <button type="submit" disabled={!actorKey}>进入保密求助区</button>
      </fieldset>
    </form>}
    <ProtectedFeedback action={action} refresh={clear} />
  </section>;
}

export function ProtectedApp({ onReturn }: { onReturn: () => void }) {
  const [session, setSession] = useState<ProtectedSession | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [restoring, setRestoring] = useState(true);
  const [restoreError, setRestoreError] = useState<RequestError | null>(null);
  const [message, setMessage] = useState('');
  const [workspaceLocked, setWorkspaceLocked] = useState(false);
  const [sessionConcealed, setSessionConcealed] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [generation, setGeneration] = useState(0);
  const restoreController = useRef<AbortController | null>(null);
  const autoRefreshAllowed = useRef(true);
  const handlingFailure = useRef(false);
  const accept = useCallback((value: ProtectedSession) => {
    restoreController.current?.abort();
    setSessionConcealed(false);
    setSession(value);
    setGeneration(current => current + 1);
    setWorkspaceLocked(false);
    setRestoring(false);
    setRestoreError(null);
    handlingFailure.current = false;
  }, []);
  const refresh = useCallback(() => {
    restoreController.current?.abort();
    setSession(null);
    setWorkspaceLocked(false);
    setRestoring(true);
    setRestoreError(null);
    setMessage('求助内容、选择、表单和身份查看结果已清空，正在重新读取当前授权。');
    autoRefreshAllowed.current = true;
    handlingFailure.current = false;
    setAttempt(value => value + 1);
  }, []);
  const accessFailure = useCallback((error: RequestError) => {
    if (handlingFailure.current) return;
    handlingFailure.current = true;
    restoreController.current?.abort();
    setSession(null);
    setWorkspaceLocked(false);
    setGeneration(value => value + 1);
    setMessage('登录状态或授权已变化。本地求助内容、原请求、选择、表单与身份查看结果已清空。');
    if (error.status === 401) {
      setRestoring(false);
      setRestoreError(null);
    } else if (autoRefreshAllowed.current) {
      autoRefreshAllowed.current = false;
      setRestoring(true);
      setRestoreError(null);
      setAttempt(value => value + 1);
    } else {
      // 持续被拒时不能自动循环发请求
      setRestoring(false);
      setRestoreError(error);
    }
  }, []);
  const logoutFailure = useCallback((error: RequestError) => {
    if (error.status === 401) {
      setLeaving(false);
      setMessage('登录状态已失效，本地内容已清空。');
    }
  }, []);
  const logout = useProtectedAction(logoutFailure);
  useEffect(() => {
    const controller = new AbortController();
    restoreController.current = controller;
    protectedRequest<ProtectedSession>('/session', { signal: controller.signal }).then(value => {
      if (!controller.signal.aborted) accept(value);
    }).catch(cause => {
      if (controller.signal.aborted) return;
      const error = asError(cause);
      setRestoreError(error.status === 401 ? null : error);
      setRestoring(false);
      handlingFailure.current = false;
    });
    return () => controller.abort();
  }, [attempt, accept]);
  function signOut() {
    if (!session) return;
    const csrf = session.csrfToken;
    restoreController.current?.abort();
    setSession(null);
    setWorkspaceLocked(false);
    setLeaving(true);
    setMessage('本地内容和原请求已清空，正在结束独立会话。');
    logout.run<{ ok: true }>({ path: '/logout', body: {}, csrf, label: '退出保密求助', onSuccess: () => {
      setLeaving(false);
      setMessage('已退出保密求助。可重新选择测试数据身份；协作工作台会话未被修改。');
    } });
  }
  return <div className="protected-app">
    <a className="skip-link" href="#protected-main">跳至保密求助内容</a>
    <header className="protected-topbar">
      <div><span className="eyebrow">保密求助 / 独立工作区</span><strong>保密求助</strong></div>
      <button type="button" className="secondary" disabled={workspaceLocked || leaving || logout.locked} onClick={onReturn}>返回协作工作台</button>
    </header>
    <main id="protected-main" className="protected-main">
      <ProtectedBoundary /><EmergencyGuidance />
      {message && <p className="info-strip" role="status">{message}</p>}
      {session && !restoring ? <>
        <section className="panel protected-session" aria-label="当前登录状态">
          <h1>保密求助工作区</h1>
          <p hidden={sessionConcealed}>{session.schoolName} · {session.actor.role === 'student' ? '学生' : '保护人员'} · {session.actor.displayName}</p>
          <p className="fine-print">当前学校由系统会话决定，不能自选跨校访问。切换身份请先退出；退出始终清空本地内容，未确定的写入可能已完成。</p>
          <form onSubmit={event => { event.preventDefault(); signOut(); }}>
            <label className="check-label"><input type="checkbox" required />我确认退出保密求助并清空当前内容。</label>
            <button type="submit" className="quiet">退出保密求助</button>
          </form>
        </section>
        <ProtectedWorkspace key={`${session.actor.id}:${generation}`} session={session} onAccessFailure={accessFailure} onRefresh={refresh} onLock={setWorkspaceLocked} onConceal={setSessionConcealed} />
      </> : leaving ? <section className="panel">
        <h2>内容已清空</h2><p>退出尚未确认前，不展示内容或允许新登录。</p>
        <ProtectedFeedback action={logout} refresh={() => { setLeaving(false); refresh(); }} />
        {logout.error && !logout.locked && <button type="button" className="secondary" onClick={() => { logout.clearKnownFailure(); setLeaving(false); refresh(); }}>重新检查登录状态</button>}
      </section> : restoring ? <Loading text="正在确认独立会话…" /> : restoreError ? <ProtectedError error={restoreError} retry={refresh} /> : <ProtectedLogin key={generation} onLock={setWorkspaceLocked} onLogin={refresh} />}
    </main>
  </div>;
}
