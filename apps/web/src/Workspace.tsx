import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { Membership, SchoolContext, Session } from '../../../packages/contracts/src';
import { roleLabels, stageGradeLabel } from '../../../packages/contracts/src';
import { useAction, useResource } from './api';
import { ActionFeedback, ErrorPanel, Loading, schoolPath } from './ui';
import { Notices } from './Notices';
import { LeaveAttendance } from './LeaveAttendance';
import { Collaboration } from './Collaboration';
import { RelationshipChanges } from './RelationshipChanges';
import { PrivacyPanel, PrivacyHandling, Relationships, ContentReports } from './Panels';
import { Exports } from './Exports';
import { MyToday, type MyTodayTarget } from './MyToday';
import { MyContentReports } from './MyContentReports';
import { Homework } from './Homework';
import { Activities } from './Activities';
import { HealthLife } from './HealthLife';
import { Growth } from './Growth';
import { Aid } from './Aid';
import { Governance } from './Governance';
import { Imports } from './Imports';
import { PrivacyLedger } from './PrivacyLedger';
import { Assistant } from './Assistant';
import { Academic } from './Academic';
import { AdminIdentity } from './AdminIdentity';
import { StudentSelf } from './StudentSelf';
import { Workload } from './Workload';
import { ContentProtection } from './ContentProtection';
import { WorkloadInsights } from './WorkloadInsights';

type WorkspaceTab = 'today' | 'notices' | 'relationships' | 'relationshipChanges' | 'workItems' | 'leaveRequests' | 'attendance' | 'collaborationSlots' | 'collaborationAppointments' | 'homework' | 'activities' | 'healthLife' | 'growth' | 'aid' | 'governance' | 'imports' | 'privacyLedger' | 'assistant' | 'academic' | 'privacy' | 'privacyRights' | 'contentReports' | 'contentProtection' | 'myReports' | 'exports' | 'adminIdentity' | 'studentSelf' | 'workload';
type NavGroup = 'leave' | 'collaboration' | 'relationship';

const tabTitles: Record<WorkspaceTab, string> = {
  today: '我的今天', notices: '通知协作', relationships: '关系与权限', relationshipChanges: '变更清单',
  workItems: '未关闭事项', leaveRequests: '请假申请', attendance: '实际考勤',
  collaborationSlots: '预约时段', collaborationAppointments: '我的预约与行动', homework: '作业与反馈',
  activities: '活动与课后服务', healthLife: '健康与生活', growth: '成长记录', aid: '资助申请',
  governance: '治理与共建', imports: '名单导入', privacyLedger: '隐私与记录', assistant: '制度问答',
  academic: '学期与教学班', privacy: '隐私申请', privacyRights: '信息权利处理',
  contentReports: '内容举报处理', contentProtection: '内容保护复核', myReports: '我的举报',
  exports: '信息导出', adminIdentity: '学校管理', studentSelf: '我的在校信息', workload: '工作概览',
};

// 页签放 URL hash 里
const TAB_HASH_PREFIX = '#/';
const SUPPORT_HASH = '#/support-plans';
// 顺序即侧栏顺序
const workspaceTabs: readonly WorkspaceTab[] = ['today', 'notices', 'relationships', 'privacy', 'privacyRights', 'contentReports', 'contentProtection', 'myReports', 'leaveRequests', 'attendance', 'collaborationSlots', 'collaborationAppointments', 'homework', 'activities', 'healthLife', 'growth', 'aid', 'governance', 'imports', 'privacyLedger', 'relationshipChanges', 'workItems', 'exports', 'assistant', 'academic', 'adminIdentity', 'studentSelf', 'workload'];
const workspaceTabSet = new Set<string>(workspaceTabs);
const teacherOnlyTabs = new Set<WorkspaceTab>(['relationshipChanges', 'workItems', 'exports', 'privacyRights', 'contentReports', 'contentProtection', 'imports', 'workload']);
// 兼容旧锚点
const legacyTabNames: Record<string, WorkspaceTab> = { leaveAttendance: 'leaveRequests', collaboration: 'collaborationSlots' };
const defaultTabForGroup: Record<NavGroup, WorkspaceTab> = { leave: 'leaveRequests', collaboration: 'collaborationSlots', relationship: 'relationshipChanges' };

function groupForTab(tab: WorkspaceTab): NavGroup | null {
  if (tab === 'leaveRequests' || tab === 'attendance') return 'leave';
  if (tab === 'collaborationSlots' || tab === 'collaborationAppointments') return 'collaboration';
  if (tab === 'relationshipChanges' || tab === 'workItems') return 'relationship';
  return null;
}

function defaultTabFor(membership: Membership): WorkspaceTab {
  if (membership.capability === 'health_worker') return 'healthLife';
  if (membership.capability === 'student') return 'studentSelf';
  return 'today';
}

// 权限判断都在这里
function tabForMembership(name: string, membership: Membership): WorkspaceTab | null {
  const mapped: string = legacyTabNames[name] ?? name;
  if (!workspaceTabSet.has(mapped)) return null;
  const tab = mapped as WorkspaceTab;
  if (membership.capability === 'health_worker') return tab === 'healthLife' ? tab : null;
  if (membership.capability === 'student') return tab === 'studentSelf' ? tab : null;
  if (tab === 'adminIdentity') return membership.role === 'school_admin' ? tab : null;
  if (tab === 'studentSelf') return null;
  if (teacherOnlyTabs.has(tab) && membership.capability !== 'teacher') return null;
  if ((tab === 'privacy' || tab === 'myReports') && membership.capability !== 'guardian') return null;
  return tab;
}

// 锚点不重置页签
function tabFromHash(hash: string, membership: Membership): WorkspaceTab | null {
  if (hash === '' || hash === '#') return defaultTabFor(membership);
  if (!hash.startsWith(TAB_HASH_PREFIX) || hash === SUPPORT_HASH) return null;
  return tabForMembership(hash.slice(TAB_HASH_PREFIX.length), membership) ?? defaultTabFor(membership);
}

function workspaceLabel(membership: Membership): string {
  const scopes = (membership.gradeScopes ?? []).map(scope => stageGradeLabel(scope.stage, scope.grade));
  if (membership.role === 'grade_lead') return scopes.length ? `${roleLabels[membership.role]} · ${scopes.join('、')}` : `${roleLabels[membership.role]} · 教师工作台`;
  if (membership.role === 'parent_committee') return `${roleLabels[membership.role]} · 监护人工作台`;
  return `${roleLabels[membership.role]}工作台`;
}

export function Workspace({ session, membership, onUnauthorized, onLock, supportActive, onLeaveSupport, children }:
  { session: Session; membership: Membership; onUnauthorized: () => void; onLock: (locked: boolean) => void;
    supportActive: boolean; onLeaveSupport: () => void; children?: ReactNode }) {
  const capability = membership.capability;
  const teacher = capability === 'teacher';
  const admin = membership.role === 'school_admin';
  const student = capability === 'student';
  const healthWorker = capability === 'health_worker';
  const defaultTab = defaultTabFor(membership);
  // 首帧就从 hash 读
  const [tab, setTab] = useState<WorkspaceTab>(() => tabFromHash(window.location.hash, membership) ?? defaultTab);
  const [expandedGroup, setExpandedGroup] = useState<NavGroup | null>(() => groupForTab(tabFromHash(window.location.hash, membership) ?? defaultTab));
  const [generation, setGeneration] = useState(0);
  const [message, setMessage] = useState('');
  const [topbarTools, setTopbarTools] = useState<HTMLElement | null>(null);
  const [topbarNav, setTopbarNav] = useState<HTMLElement | null>(null);
  const [mobileNav, setMobileNav] = useState(() => window.matchMedia('(max-width: 760px)').matches);
  const [navOpen, setNavOpen] = useState(false);
  const navToggleRef = useRef<HTMLButtonElement>(null);
  const navCloseRef = useRef<HTMLButtonElement>(null);
  const mainRef = useRef<HTMLElement>(null);
  // 顶栏节点在 App 里
  useEffect(() => { setTopbarTools(document.getElementById('topbar-tools')); setTopbarNav(document.getElementById('topbar-nav')); }, []);
  useEffect(() => {
    const query = window.matchMedia('(max-width: 760px)');
    const onChange = () => { setMobileNav(query.matches); if (!query.matches) setNavOpen(false); };
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }, []);
  const closeNav = useCallback((restoreFocus: boolean) => {
    setNavOpen(false);
    if (restoreFocus) navToggleRef.current?.focus();
  }, []);
  useEffect(() => {
    if (!navOpen) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') closeNav(true); };
    window.addEventListener('keydown', onKey);
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const frame = window.requestAnimationFrame(() => navCloseRef.current?.focus());
    return () => {
      window.removeEventListener('keydown', onKey);
      document.body.style.overflow = previousOverflow;
      window.cancelAnimationFrame(frame);
    };
  }, [navOpen, closeNav]);
  const focusMain = useCallback(() => {
    const main = mainRef.current;
    if (!main) return;
    main.focus({ preventScroll: true });
    if (window.matchMedia('(max-width: 760px)').matches) {
      window.requestAnimationFrame(() => window.requestAnimationFrame(() => {
        const topbar = document.querySelector<HTMLElement>('.topbar');
        const top = window.scrollY + main.getBoundingClientRect().top - (topbar?.offsetHeight ?? 0);
        window.scrollTo(0, Math.max(0, top));
      }));
    } else {
      window.scrollTo(0, 0);
    }
  }, []);
  // generation 用来强制重挂载面板
  const context = useResource<SchoolContext>(`${schoolPath(membership.schoolId)}/context`, onUnauthorized);
  const refresh = useCallback(() => { context.reload(); setGeneration(value => value + 1); focusMain(); }, [context.reload, focusMain]);
  const action = useAction(onUnauthorized, refresh);
  useEffect(() => { onLock(action.locked); return () => onLock(false); }, [action.locked, onLock]);
  const openTab = (next: WorkspaceTab) => {
    setTab(next); setMessage(''); setExpandedGroup(groupForTab(next)); setNavOpen(false);
    if (supportActive) onLeaveSupport();
    const targetHash = `${TAB_HASH_PREFIX}${next}`;
    if (window.location.hash !== targetHash) window.location.hash = targetHash;
    focusMain();
  };
  const navigate = (target: MyTodayTarget) => openTab(target === 'leaveAttendance' ? 'leaveRequests' : target === 'collaboration' ? 'collaborationSlots' : target);
  const toggleGroup = (group: NavGroup) => {
    if (expandedGroup === group) { setExpandedGroup(null); return; }
    if (mobileNav) { setExpandedGroup(group); return; }
    openTab(defaultTabForGroup[group]);
  };
  useEffect(() => {
    const onHashChange = () => {
      const next = tabFromHash(window.location.hash, membership);
      if (next) { setTab(next); setMessage(''); setExpandedGroup(groupForTab(next)); setNavOpen(false); }
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, [membership]);
  const childCurrent = (child: WorkspaceTab) => !supportActive && tab === child ? 'page' : undefined;
  // 分组导航，重复结构抽出来
  const groupNav = (group: NavGroup, label: string, children: { tab: WorkspaceTab; label: string }[]) => {
    const open = expandedGroup === group;
    const childrenId = `nav-children-${group}`;
    return <div className="nav-group">
      <button type="button" className="nav-parent" aria-expanded={open} aria-controls={childrenId} data-active={!supportActive && groupForTab(tab) === group ? 'true' : undefined} disabled={action.locked} onClick={() => toggleGroup(group)}>{label}</button>
      {open && <div className="nav-children" id={childrenId} role="group" aria-label={label}>
        {children.map(child => <button key={child.tab} type="button" aria-current={childCurrent(child.tab)} disabled={action.locked} onClick={() => openTab(child.tab)}>{child.label}</button>)}
      </div>}
    </div>;
  };
  return <>
    {navOpen && <div className="nav-scrim" aria-hidden="true" onClick={() => closeNav(true)} />}
    {/* 收起时 inert，Tab 不会跑进去 */}
    <aside id="workspace-nav" className={`sidebar${navOpen ? ' nav-open' : ''}`} aria-label="工作区导航面板" inert={mobileNav && !navOpen}>
      <div className="sidebar-head">
        <a className="brand" href="#main-content" onClick={() => closeNav(false)}><span className="brand-mark" aria-hidden="true">校</span><span>校<sup className="brand-plus">+</sup><small>家校共育协作工作台</small></span></a>
        <button type="button" ref={navCloseRef} className="nav-close" onClick={() => closeNav(true)}>关闭菜单</button>
      </div>
      <div className="space-card"><span className="eyebrow">当前空间</span><strong>{membership.schoolName}</strong><span>{workspaceLabel(membership)}</span></div>
      <p className="sidebar-user">当前登录：{session.user.displayName}</p>
      {membership.capabilities?.includes('teacher') && membership.capabilities?.includes('guardian') && <div className="space-card acting-card">
        <label htmlFor="acting-capability">当前使用身份</label>
        <select id="acting-capability" value={membership.capability} disabled={action.locked}
          onChange={event => {
            try { window.localStorage.setItem('stsf-acting-capability', event.target.value); } catch { /* 存储不可用时只是记不住选择 */ }
            window.location.reload();
          }}>
          <option value="teacher">教师视角</option>
          <option value="guardian">家长视角</option>
        </select>
        <small>同一账号同时具备教师与家长关系时才能切换。切换只改变当前界面与请求身份，不扩大已有权限，也不搬迁任何数据。</small>
      </div>}
      {healthWorker ? <nav aria-label="工作区导航">
        <button type="button" aria-current={!supportActive && tab === 'healthLife' ? 'page' : undefined} disabled={action.locked} onClick={() => openTab('healthLife')}>健康与生活</button>
      </nav> : student ? <nav aria-label="工作区导航">
        <button type="button" aria-current={!supportActive && tab === 'studentSelf' ? 'page' : undefined} disabled={action.locked} onClick={() => openTab('studentSelf')}>我的在校信息</button>
      </nav> : <nav aria-label="工作区导航">
        <button type="button" aria-current={!supportActive && tab === 'today' ? 'page' : undefined} disabled={action.locked} onClick={() => openTab('today')}>我的今天</button>
        {admin && <button type="button" aria-current={!supportActive && tab === 'adminIdentity' ? 'page' : undefined} disabled={action.locked} onClick={() => openTab('adminIdentity')}>学校管理</button>}
        {teacher && <button type="button" aria-current={!supportActive && tab === 'workload' ? 'page' : undefined} disabled={action.locked} onClick={() => openTab('workload')}>工作概览</button>}
        <button type="button" aria-current={!supportActive && tab === 'notices' ? 'page' : undefined} disabled={action.locked} onClick={() => openTab('notices')}>通知协作</button>
        {groupNav('leave', '请假与考勤', [{ tab: 'leaveRequests', label: '请假申请' }, { tab: 'attendance', label: '实际考勤' }])}
        {groupNav('collaboration', '预约与行动', [{ tab: 'collaborationSlots', label: '预约时段' }, { tab: 'collaborationAppointments', label: '我的预约与行动' }])}
        <button type="button" aria-current={!supportActive && tab === 'homework' ? 'page' : undefined} disabled={action.locked} onClick={() => openTab('homework')}>作业与反馈</button>
        {teacher && groupNav('relationship', '关系变更', [{ tab: 'relationshipChanges', label: '变更清单' }, { tab: 'workItems', label: '未关闭事项' }])}
        {teacher && <button type="button" aria-current={!supportActive && tab === 'exports' ? 'page' : undefined} disabled={action.locked} onClick={() => openTab('exports')}>信息导出</button>}
        <button type="button" aria-current={supportActive ? 'page' : undefined} disabled={action.locked} onClick={() => { setMessage(''); setExpandedGroup(null); setNavOpen(false); window.location.hash = '#/support-plans'; focusMain(); }}>支持计划</button>
        <button type="button" aria-current={!supportActive && tab === 'relationships' ? 'page' : undefined} disabled={action.locked} onClick={() => openTab('relationships')}>关系与权限</button>
        {teacher && <button type="button" aria-current={!supportActive && tab === 'privacyRights' ? 'page' : undefined} disabled={action.locked} onClick={() => openTab('privacyRights')}>信息权利处理</button>}
        {teacher && <button type="button" aria-current={!supportActive && tab === 'contentReports' ? 'page' : undefined} disabled={action.locked} onClick={() => openTab('contentReports')}>内容举报处理</button>}
        {teacher && <button type="button" aria-current={!supportActive && tab === 'contentProtection' ? 'page' : undefined} disabled={action.locked} onClick={() => openTab('contentProtection')}>内容保护复核</button>}
        {!teacher && <button type="button" aria-current={!supportActive && tab === 'myReports' ? 'page' : undefined} disabled={action.locked} onClick={() => openTab('myReports')}>我的举报</button>}
        {!teacher && <button type="button" aria-current={!supportActive && tab === 'privacy' ? 'page' : undefined} disabled={action.locked} onClick={() => openTab('privacy')}>隐私申请</button>}
        <button type="button" aria-current={!supportActive && tab === 'activities' ? 'page' : undefined} disabled={action.locked} onClick={() => openTab('activities')}>活动与课后服务</button>
        <button type="button" aria-current={!supportActive && tab === 'healthLife' ? 'page' : undefined} disabled={action.locked} onClick={() => openTab('healthLife')}>健康与生活</button>
        <button type="button" aria-current={!supportActive && tab === 'growth' ? 'page' : undefined} disabled={action.locked} onClick={() => openTab('growth')}>成长记录</button>
        <button type="button" aria-current={!supportActive && tab === 'aid' ? 'page' : undefined} disabled={action.locked} onClick={() => openTab('aid')}>资助申请</button>
        <button type="button" aria-current={!supportActive && tab === 'governance' ? 'page' : undefined} disabled={action.locked} onClick={() => openTab('governance')}>治理与共建</button>
        <button type="button" aria-current={!supportActive && tab === 'privacyLedger' ? 'page' : undefined} disabled={action.locked} onClick={() => openTab('privacyLedger')}>隐私与记录</button>
        {teacher && <button type="button" aria-current={!supportActive && tab === 'imports' ? 'page' : undefined} disabled={action.locked} onClick={() => openTab('imports')}>名单导入</button>}
        <button type="button" aria-current={!supportActive && tab === 'assistant' ? 'page' : undefined} disabled={action.locked} onClick={() => openTab('assistant')}>制度问答</button>
        <button type="button" aria-current={!supportActive && tab === 'academic' ? 'page' : undefined} disabled={action.locked} onClick={() => openTab('academic')}>学期与教学班</button>
      </nav>}
      <p className="sidebar-footer">家校共育 · 协作工作台</p>
    </aside>
    <main id="main-content" className="workspace" tabIndex={-1} ref={mainRef}>
      <ActionFeedback action={action} refresh={refresh} />
      <div aria-live="polite">{message && <p className="success-strip" role="status">{message}</p>}</div>
      {context.loading && <Loading />}
      {context.error && <ErrorPanel error={context.error} retry={refresh} />}
      {supportActive && children}
      {/* 换 key 强制重挂载 */}
      {!supportActive && context.data && <div key={generation}>
        {tab === 'today' && <MyToday membership={membership} onUnauthorized={onUnauthorized} onNavigate={navigate} />}
        {tab === 'adminIdentity' && admin && <AdminIdentity session={session} membership={membership} context={context.data} action={action} onUnauthorized={onUnauthorized} announce={setMessage} />}
        {tab === 'workload' && teacher && <><Workload session={session} membership={membership} context={context.data} action={action} onUnauthorized={onUnauthorized} announce={setMessage} /><WorkloadInsights session={session} membership={membership} context={context.data} action={action} onUnauthorized={onUnauthorized} announce={setMessage} /></>}
        {tab === 'studentSelf' && student && <StudentSelf session={session} membership={membership} context={context.data} action={action} onUnauthorized={onUnauthorized} announce={setMessage} />}
        {tab === 'notices' && <Notices session={session} membership={membership} context={context.data} action={action} onUnauthorized={onUnauthorized} announce={setMessage} />}
        {(tab === 'leaveRequests' || tab === 'attendance') && <LeaveAttendance key={tab} section={tab === 'leaveRequests' ? 'leaves' : 'attendance'} session={session} membership={membership} context={context.data} action={action} onUnauthorized={onUnauthorized} onAccessChanged={refresh} announce={setMessage} />}
        {(tab === 'collaborationSlots' || tab === 'collaborationAppointments') && <Collaboration key={tab} section={tab === 'collaborationSlots' ? 'slots' : 'appointments'} onSectionChange={section => openTab(section === 'slots' ? 'collaborationSlots' : 'collaborationAppointments')} session={session} membership={membership} context={context.data} action={action} onUnauthorized={onUnauthorized} onAccessChanged={refresh} announce={setMessage} />}
        {tab === 'homework' && <Homework session={session} membership={membership} context={context.data} action={action} onUnauthorized={onUnauthorized} announce={setMessage} />}
        {(tab === 'relationshipChanges' || tab === 'workItems') && teacher && <RelationshipChanges key={tab} section={tab === 'relationshipChanges' ? 'changes' : 'items'} session={session} membership={membership} context={context.data} action={action} onUnauthorized={onUnauthorized} onAccessChanged={refresh} announce={setMessage} />}
        {tab === 'exports' && teacher && <Exports session={session} membership={membership} context={context.data} action={action} onUnauthorized={onUnauthorized} announce={setMessage} />}
        {tab === 'relationships' && <Relationships session={session} membership={membership} context={context.data} action={action} onChanged={refresh} announce={setMessage} />}
        {tab === 'privacyRights' && <PrivacyHandling session={session} membership={membership} context={context.data} action={action} onUnauthorized={onUnauthorized} announce={setMessage} />}
        {tab === 'contentReports' && teacher && <ContentReports session={session} membership={membership} context={context.data} action={action} onUnauthorized={onUnauthorized} announce={setMessage} />}
        {tab === 'contentProtection' && teacher && <ContentProtection session={session} membership={membership} context={context.data} action={action} onUnauthorized={onUnauthorized} announce={setMessage} />}
        {tab === 'myReports' && !teacher && <MyContentReports session={session} membership={membership} context={context.data} action={action} onUnauthorized={onUnauthorized} announce={setMessage} />}
        {tab === 'activities' && <Activities session={session} membership={membership} context={context.data} action={action} onUnauthorized={onUnauthorized} announce={setMessage} />}
        {tab === 'healthLife' && <HealthLife session={session} membership={membership} context={context.data} action={action} onUnauthorized={onUnauthorized} announce={setMessage} />}
        {tab === 'growth' && <Growth session={session} membership={membership} context={context.data} action={action} onUnauthorized={onUnauthorized} announce={setMessage} />}
        {tab === 'aid' && <Aid session={session} membership={membership} context={context.data} action={action} onUnauthorized={onUnauthorized} announce={setMessage} />}
        {tab === 'governance' && <Governance session={session} membership={membership} context={context.data} action={action} onUnauthorized={onUnauthorized} announce={setMessage} />}
        {tab === 'privacyLedger' && <PrivacyLedger session={session} membership={membership} context={context.data} action={action} onUnauthorized={onUnauthorized} announce={setMessage} />}
        {tab === 'imports' && teacher && <Imports session={session} membership={membership} context={context.data} action={action} onUnauthorized={onUnauthorized} announce={setMessage} />}
        {tab === 'assistant' && <Assistant session={session} onUnauthorized={onUnauthorized} />}
        {tab === 'academic' && <Academic session={session} membership={membership} context={context.data} action={action} onUnauthorized={onUnauthorized} announce={setMessage} />}
        {tab === 'privacy' && !teacher && <PrivacyPanel session={session} membership={membership} context={context.data} action={action} onUnauthorized={onUnauthorized} announce={setMessage} />}
      </div>}
    </main>
    {topbarNav && createPortal(<>
      <button ref={navToggleRef} type="button" className="nav-toggle" aria-expanded={navOpen} aria-controls="workspace-nav" onClick={() => setNavOpen(true)}>菜单</button>
      <span className="topbar-page-title">{supportActive ? '支持计划' : tabTitles[tab]}</span>
    </>, topbarNav)}
    {topbarTools && createPortal(<button type="button" className="secondary" disabled={action.locked || context.loading} onClick={() => { setMessage(''); refresh(); }}>刷新授权数据</button>, topbarTools)}
  </>;
}
