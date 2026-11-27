import { useEffect, useState } from 'react';
import type { ProtectedCaseView, ProtectedIdentityView, ProtectedPolicy, ProtectedSession } from '../../../packages/contracts/src/protected';
import { RequestError } from './api';
import { useProtectedResource } from './protectedApi';
import type { AccessFailure, ProtectedAction } from './protectedApi';
import { AccessGrantForm, HandoverForm, IdentityForm, StaffEntryForm, StudentStatementForm, TransitionForm } from './ProtectedForms';
import { caseStatusNames, entryKindNames, nextActionNames, ProtectedError, protectedCasePath, staffingNames } from './protectedUi';
import { dateTime, Loading } from './ui';

type Props = {
  id: string; session: ProtectedSession; policy: ProtectedPolicy; action: ProtectedAction;
  onAccessFailure: AccessFailure; onRefresh: () => void; onChanged: (view?: ProtectedCaseView) => void;
};

export function ProtectedCase(props: Props) {
  const detail = useProtectedResource<ProtectedCaseView>(protectedCasePath(props.session.schoolId, props.id), props.onAccessFailure);
  return <>
    <div className="detail-toolbar"><span className="eyebrow">仅当前求助授权</span><button type="button" className="quiet" disabled={props.action.locked} onClick={props.onRefresh}>刷新求助授权</button></div>
    {detail.loading && <Loading text="正在检查求助权限并读取详情…" />}
    {detail.error && <ProtectedError error={detail.error} retry={props.action.locked ? undefined : props.onRefresh} />}
    {detail.data && <ProtectedCaseContent key={`${detail.data.id}:${detail.data.version}`} {...props} view={detail.data} />}
  </>;
}

function ProtectedCaseContent({ view, session, policy, action, onChanged, onAccessFailure }: Props & { view: ProtectedCaseView }) {
  const [identity, setIdentity] = useState<ProtectedIdentityView | null>(null);
  const [identityGeneration, setIdentityGeneration] = useState(0);
  const student = session.actor.role === 'student';
  useEffect(() => { if (action.locked) setIdentity(null); }, [action.locked]);
  useEffect(() => {
    if (student) return;
    const expiries = view.accessGrants.filter(grant => grant.actorId === session.actor.id && !grant.revokedAt).map(grant => Date.parse(grant.expiresAt)).filter(Number.isFinite);
    if (!expiries.length) return;
    const delay = Math.max(0, Math.max(...expiries) - Date.now());
    const timer = window.setTimeout(() => {
      setIdentity(null);
      onAccessFailure(new RequestError(403, '当前求助授权已到期，已清空内容，请重新确认当前授权。'));
    }, Math.min(delay, 2147483647));
    return () => window.clearTimeout(timer);
  }, [student, session.actor.id, view.accessGrants, onAccessFailure]);
  const run: ProtectedAction['run'] = command => {
    setIdentity(null);
    action.run(command);
  };
  const formProps = { view, session, action: { ...action, run }, onChanged };
  // 响应再宽也不给学号看教职工记录，这里再过滤一次
  const entries = student ? view.entries.filter(entry => entry.kind === 'statement' || entry.kind === 'response' || entry.kind === 'appeal') : view.entries;
  return <article>
    <h2>{student ? '我的求助' : '求助详情'}</h2>
    <dl className="notice-meta protected-meta">
      <div><dt>当前状态</dt><dd>{caseStatusNames[view.status]}</dd></div>
      <div><dt>求助版本</dt><dd>{view.version}</dd></div>
      <div><dt>后续行动</dt><dd>{nextActionNames[view.nextAction]}</dd></div>
      <div><dt>人员可用性</dt><dd>{staffingNames[view.staffing]}</dd></div>
      <div><dt>负责人</dt><dd>{view.owner?.displayName ?? '暂无负责人 / 无人接收'}</dd></div>
      <div><dt>提交时间</dt><dd>{dateTime(view.submittedAt)}</dd></div>
      <div><dt>明确接收</dt><dd>{view.receivedAt ? dateTime(view.receivedAt) : '尚未明确接收'}</dd></div>
      <div><dt>更新时间</dt><dd>{dateTime(view.updatedAt)}</dd></div>
    </dl>
    {(view.staffing !== 'assigned' || !view.receivedAt) && <p className="info-strip">尚不能视为有人正在处理。待接收或无人接收时，请不要等待平台应对即时危险；联系可信成年人及当地紧急渠道。</p>}
    <section aria-label="原始求助陈述"><h3>{student ? '我的求助陈述' : '提交人的事实陈述（不等于调查结论）'}</h3><p className="protected-text">{view.statement}</p></section>
    <section className="workflow-section" aria-label="不可变追加历史">
      <h3>{student ? '陈述、回应与申诉历史' : '不可变分类历史'}</h3>
      <p>记录只追加，不覆盖或改写。最多返回最新 50 条当前可见记录。{view.historyTruncated ? '历史已截断，更早记录未显示，不表示不存在。' : '系统未标记历史截断。'}</p>
      {!entries.length && <p>暂无当前可见的追加记录。</p>}
      <ol className="protected-list">{entries.slice(0, 50).map(entry => <li key={entry.id}>
        <h4>{entryKindNames[entry.kind]}</h4><p className="protected-text">{entry.text}</p><small>{dateTime(entry.createdAt)}{!student && <> · 记录人：{entry.kind === 'statement' || entry.kind === 'appeal' ? '提交人' : '保护人员'}</>}</small>
      </li>)}</ol>
    </section>
    {student ? <>
      {view.canWrite && view.status !== 'closed' && <StudentStatementForm {...formProps} />}
      {view.canWrite && view.status === 'closed' && <StudentStatementForm {...formProps} appeal />}
      {!view.canWrite && <p className="info-strip">当前未授权追加陈述或申诉。请刷新授权核实。</p>}
    </> : <>
      <p className="field-help">当前求助访问权限：{view.canWrite ? '可请求写入' : '只读'}；{view.canManageAccess ? '可请求管理授权' : '不可管理授权'}；{view.canReadIdentity ? '可按保护目的请求身份' : '不可查看身份'}。每次请求仍由系统重新检查授权、冲突与版本。</p>
      {view.canWrite && <><StaffEntryForm {...formProps} /><TransitionForm {...formProps} /></>}
      {view.canManageAccess && <><AccessGrantForm {...formProps} policy={policy} /><HandoverForm {...formProps} policy={policy} /></>}
      {view.canReadIdentity && <>
        <IdentityForm key={identityGeneration} {...formProps} onIdentity={value => { setIdentity(value); setIdentityGeneration(current => current + 1); }} />
        {identity && <section className="confirmation" aria-label="本次保护目的身份查看结果">
          <h3>仅本次视图临时可见 · 临时可见身份</h3><p className="protected-text">{identity.displayName}</p><p className="protected-text">学生编号：{identity.studentId}</p>
          <p>不写入本地存储、历史记录或日志。不要复制到协作工作台或外部渠道。</p><button type="button" className="secondary" onClick={() => setIdentity(null)}>清空身份查看结果</button>
        </section>}
      </>}
    </>}
  </article>;
}
