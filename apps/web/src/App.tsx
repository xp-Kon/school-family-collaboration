import { useCallback, useEffect, useRef, useState } from 'react';
import type { DemoActor, Session } from '../../../packages/contracts/src';
import { roleLabels, capabilityOf } from '../../../packages/contracts/src';
import { asError, request, useAction, useResource } from './api';
import type { RequestError } from './api';
import { ActionFeedback, ErrorPanel, Loading, StageNote } from './ui';
import { Workspace } from './Workspace';
import { SupportPlans } from './SupportPlans';
import { ProtectedApp } from './ProtectedApp';

const noop = () => {};
const membershipKey = (schoolId: string, role: string) => `${schoolId}:${role}`;
type Route = 'workspace' | 'support-plans';
const SUPPORT_HASH = '#/support-plans';
const routeFromHash = (): Route => window.location.hash === SUPPORT_HASH ? 'support-plans' : 'workspace';
// 旧会话可能缺少身份字段，本地补齐派生能力，不要直接报错
function normalizeSession(value: Session): Session {
  return { ...value, memberships: value.memberships.map(item => ({
    ...item,
    capability: item.capability ?? capabilityOf(item.role),
    gradeScopes: item.gradeScopes ?? [],
  })) };
}

function Login({ onLogin, onLock }: { onLogin: (session: Session) => void; onLock: (locked: boolean) => void }) {
  const actors = useResource<{ actors: DemoActor[] }>('/demo/actors', noop);
  const action = useAction(noop);
  const [actorKey, setActorKey] = useState('');
  useEffect(() => { onLock(action.locked); return () => onLock(false); }, [action.locked, onLock]);
  return <section className="login-card" aria-labelledby="login-title">
    <span className="eyebrow">演示环境入口</span><h2 id="login-title">选择登录身份</h2>
    <p className="muted">请选择可用身份进入工作台。</p>
    {actors.loading && <Loading text="正在读取可用合成身份…" />}
    {actors.error && <ErrorPanel error={actors.error} retry={actors.reload} />}
    {actors.data && <form onSubmit={event => {
      event.preventDefault();
      action.run<Session>({ path: '/demo/login', body: { actorKey }, label: '登录', onSuccess: onLogin });
    }}>
      <fieldset disabled={action.locked}>
        <label htmlFor="actor">合成身份</label>
        <select id="actor" value={actorKey} required onChange={event => setActorKey(event.target.value)}>
          <option value="">请选择身份，不会自动登录</option>
          {actors.data.actors.map(actor => <option key={actor.key} value={actor.key}>{actor.displayName} · {roleLabels[actor.role]} · {actor.schoolName}</option>)}
        </select>
        {!actors.data.actors.length && <p>暂时没有可用的演示身份，请稍后重试。</p>}
        <button className="full-width" disabled={!actorKey} type="submit">进入工作台</button>
      </fieldset>
    </form>}
    <ActionFeedback action={action} refresh={actors.reload} />
    <p className="fine-print">仅限合成数据，请勿输入真实学生信息。</p>
  </section>;
}

export function App() {
  const [protectedMode, setProtectedMode] = useState(false);
  return protectedMode ? <ProtectedApp onReturn={() => setProtectedMode(false)} /> : <CoreApp onProtected={() => setProtectedMode(true)} />;
}

function CoreApp({ onProtected }: { onProtected: () => void }) {
  const [session, setSession] = useState<Session | null>(null);
  const [school, setSchool] = useState('');
  const [restoring, setRestoring] = useState(true);
  const [restoreError, setRestoreError] = useState<RequestError | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [banner, setBanner] = useState('');
  const [workspaceLocked, setWorkspaceLocked] = useState(false);
  const [route, setRoute] = useState<Route>(routeFromHash);
  const mounted = useRef(true);
  useEffect(() => {
    const onHash = () => setRoute(routeFromHash());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);
  const acceptSession = useCallback((value: Session) => {
    const normalized = normalizeSession(value);
    setSession(normalized);
    const first = normalized.memberships[0];
    setSchool(first ? membershipKey(first.schoolId, first.role) : '');
    setBanner('');
    setWorkspaceLocked(false);
  }, []);
  const expire = useCallback(() => {
    setSession(null);
    setSchool('');
    setWorkspaceLocked(false);
    if (window.location.hash) window.location.hash = '';
    setBanner('会话已失效。本地会话、正文、请假与考勤详情和列表已清空，请重新登录。');
  }, []);
  const logout = useAction(expire);
  useEffect(() => {
    mounted.current = true;
    const controller = new AbortController();
    setRestoring(true);
    setRestoreError(null);
    request<Session>('/session', { signal: controller.signal }).then(value => {
      if (!controller.signal.aborted) acceptSession(value);
    }).catch(cause => {
      if (!controller.signal.aborted) {
        const error = asError(cause);
        if (error.status !== 401) setRestoreError(error);
      }
    }).finally(() => { if (mounted.current && !controller.signal.aborted) setRestoring(false); });
    return () => { mounted.current = false; controller.abort(); };
  }, [attempt, acceptSession]);
  function signOut() {
    if (!session) return;
    const csrf = session.csrfToken;
    setSession(null);
    setSchool('');
    setWorkspaceLocked(false);
    setBanner('本地会话和列表已清空，正在结束当前会话。');
    if (window.location.hash) window.location.hash = '';
    logout.run<{ ok: true }>({ path: '/logout', body: {}, csrf, label: '退出登录', onSuccess: () => setBanner('已退出登录，本地会话和列表已清空。') });
  }
  const membership = session?.memberships.find(item => membershipKey(item.schoolId, item.role) === school);
  if (!session || restoring) return <main className="login-layout" id="main-content">
    <div className="login-story"><a className="brand" href="#main-content"><span className="brand-mark" aria-hidden="true">校</span><span>校<sup className="brand-plus">+</sup><small>家校共育协作工作台</small></span></a>
      <span className="stage-pill">合成数据演示环境</span>
      <h1>家校共育协作工作台</h1>
      <p className="story-copy">用于学校发布通知、记录考勤、安排沟通和跟进支持事项。</p>
      <StageNote collapsible />
      <button type="button" className="secondary protected-entry" disabled={logout.locked || workspaceLocked} onClick={onProtected}>进入保密求助</button>
    </div>
    <div className="login-side">
      {banner && <p className="info-strip" role="status">{banner}</p>}
      {restoring ? <section className="login-card"><Loading text="正在恢复会话…" /></section> : logout.locked ? <section className="login-card"><h2>正在安全退出</h2><p>当前界面不再保留会话或列表。若退出失败，请重试以清除登录状态。</p><ActionFeedback action={logout} allowDiscard={false} /></section> : restoreError ? <section className="login-card"><h2>暂时无法确认会话</h2><ErrorPanel error={restoreError} retry={() => setAttempt(value => value + 1)} /><p className="fine-print">连接恢复前不会自动登录或展示缓存数据。</p></section> : <Login onLogin={acceptSession} onLock={setWorkspaceLocked} />}
    </div>
  </main>;
  return <>
    <a className="skip-link" href="#main-content">跳至主要内容</a>
    <div className="app-shell">
      <header className="topbar"><div className="topbar-left"><span className="eyebrow">家校共育 / 协作空间</span><div id="topbar-nav" className="topbar-nav" /><div id="topbar-tools" className="topbar-tools" /></div>
        <div className="account-controls"><label htmlFor="school">学校</label><select id="school" value={school} disabled={workspaceLocked} onChange={event => setSchool(event.target.value)}>
          {session.memberships.map(item => <option key={membershipKey(item.schoolId, item.role)} value={membershipKey(item.schoolId, item.role)}>{item.schoolName} · {roleLabels[item.role]}</option>)}
        </select><span className="account-name">{session.user.displayName}</span><button type="button" className="secondary" disabled={workspaceLocked} onClick={onProtected}>进入保密求助</button><button type="button" className="quiet" onClick={signOut}>退出登录</button></div>
      </header>
      {membership ? <Workspace key={school} session={session} membership={membership} onUnauthorized={expire} onLock={setWorkspaceLocked}
        supportActive={route === 'support-plans'}
        onLeaveSupport={() => { if (window.location.hash) window.location.hash = ''; setRoute('workspace'); }}>
        {route === 'support-plans' && <SupportPlans session={session} membership={membership} onUnauthorized={expire} onLock={setWorkspaceLocked} />}
      </Workspace> : <main id="main-content" className="no-membership"><h1>暂无可访问的学校</h1><p>当前账号没有有效的学校成员资格。不会展示其他学校的数据。</p></main>}
    </div>
  </>;
}
