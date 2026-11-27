import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { DeliveryStatus, LeaveDecisionInput, LeaveInput, LeaveList, LeavePolicy, LeaveView, SchoolContext } from '../../../packages/contracts/src';
import { useResource } from './api';
import type { RequestError } from './api';
import type { NoticesProps } from './Notices';
import { ErrorPanel, Loading, schoolPath, useMobileDetailScroll, versionLabel } from './ui';
import { schoolDateTime, schoolInstant, schoolLocalInput } from './schoolTime';

const leaveStatusNames: Record<LeaveView['status'], string> = { draft: '草稿（未提交）', pending: '待审批', approved: '已批准', rejected: '已驳回', withdrawn: '已撤回' };
const categoryNames: Record<LeaveInput['category'], string> = { personal: '事假', health: '健康相关（不收集诊断）', other: '其他' };
const deliveryNames: Record<DeliveryStatus, string> = { not_requested: '未请求派发', queued: '排队中', accepted: '消息已进入队列', failed: '消息发送失败', unknown: '派发结果未知', suppressed: '未发送' };

export function Leaves(props: NoticesProps) {
  const { membership, context, session, action, onUnauthorized, announce } = props;
  const teacher = membership.capability === 'teacher';
  const endpoint = `${schoolPath(membership.schoolId)}/leave-requests`;
  const policy = useResource<LeavePolicy>(`${schoolPath(membership.schoolId)}/leave-policy`, onUnauthorized);
  const [cursors, setCursors] = useState<string[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  useMobileDetailScroll(selected ?? (creating ? 'creating' : null));
  const [accessError, setAccessError] = useState<RequestError | null>(null);
  const cursor = cursors.at(-1);
  const list = useResource<LeaveList>(`${endpoint}?limit=20${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`, onUnauthorized);
  const clearInvisible = useCallback((error: RequestError) => { setAccessError(error); setSelected(null); setCreating(false); list.reload(); }, [list.reload]);
  return <>
    {teacher ? <details className="panel d3-policy" aria-label="请假审批规则">
      <summary>请假审批规则</summary>
      {policy.loading && <Loading text="正在读取学校的请假审批规则…" />}
      {policy.error && <ErrorPanel error={policy.error} retry={policy.reload} />}
      {policy.data && <>
        <dl className="notice-meta"><div><dt>规则版本</dt><dd>{versionLabel(policy.data.version)}</dd></div><div><dt>学期</dt><dd>{schoolDateTime(policy.data.termStartsAt)} 至 {schoolDateTime(policy.data.termEndsAt)}（结束时刻不含）</dd></div><div><dt>审批时长</dt><dd>标准权限 {policy.data.standardMaxHours} 小时；延长审批权限 {policy.data.extendedMaxHours} 小时</dd></div></dl>
        <p>72 小时内由本班标准或延长审批权限的审批人处理，超过 72 小时须由延长审批权限的审批人处理；超过 720 小时或跨学期请联系学校人工核实，不自动拆单或重新申请。</p>
        <p className="field-help">超过标准权限会升级为延长审批，不是自动批准。</p>
        <details><summary>查看审批人及权限</summary><ul>{policy.data.approvers.map(person => <li key={person.userId}>{person.displayName} · {person.tier === 'extended' ? '延长审批权限' : '标准权限'}</li>)}</ul><p>能否审批以当前授权及最终权限为准，不允许自审。</p></details>
      </>}
    </details> : <section className="panel d3-policy" aria-label="请假规则">
      <h2>请假规则</h2><p>以学校正式发布为准；本页仅展示当前规则版本。请勿填写诊断、病历或真实个人信息。</p>
      {policy.loading && <Loading text="正在读取学校的请假审批规则…" />}
      {policy.error && <ErrorPanel error={policy.error} retry={policy.reload} />}
      {policy.data && <>
        <dl className="notice-meta"><div><dt>规则版本</dt><dd>{versionLabel(policy.data.version)}</dd></div><div><dt>学校时区</dt><dd>学校当地时间（北京时间）</dd></div><div><dt>学期</dt><dd>{schoolDateTime(policy.data.termStartsAt)} 至 {schoolDateTime(policy.data.termEndsAt)}（结束时刻不含）</dd></div><div><dt>审批时长</dt><dd>标准权限 {policy.data.standardMaxHours} 小时；延长审批权限 {policy.data.extendedMaxHours} 小时</dd></div></dl>
        <p>72 小时内由本班标准或延长审批权限的审批人处理，超过 72 小时须由延长审批权限的审批人处理；超过 720 小时或跨学期请联系学校人工核实。</p><p className="field-help">超过标准权限将升级为延长审批，不是自动批准。跨学期或超出延长审批权限请联系学校人工核实，不自动拆单或重新申请。</p>
        <details><summary>查看审批人及权限</summary><ul>{policy.data.approvers.map(person => <li key={person.userId}>{person.displayName} · {person.tier === 'extended' ? '延长审批权限' : '标准权限'}</li>)}</ul><p>能否审批以当前授权及最终权限为准，不允许自审。</p></details>
      </>}
    </section>}
    {accessError && <ErrorPanel error={accessError} />}
    <div className="notice-layout">
      <section className="notice-list" aria-label="已授权请假列表" aria-busy={list.loading}>
        <div className="list-header"><div className="list-header-row"><span className="eyebrow">{teacher ? '授权班级 · 非草稿' : '本人申请 · 当前监护关系'}</span>{!teacher && <button type="button" disabled={action.locked || !context.students.length || !policy.data} onClick={() => { setCreating(true); setSelected(null); announce(''); }}>新建请假</button>}</div><small>每页最多 20 项，列表按当前权限分页。</small></div>
        {list.loading && <Loading />}{list.error && <ErrorPanel error={list.error} retry={list.reload} />}
        {list.data && <>
          {!list.data.items.length && <div className="empty-state compact"><h3>当前页暂无请假申请</h3><p>{teacher ? '监护人的草稿不会出现在这里。' : '保存草稿后仍须本人明确提交。'}</p></div>}
          <div className="notice-items">{list.data.items.filter(item => !teacher || item.status !== 'draft').map(item => <button type="button" key={item.id} data-testid={`leave-open-${item.id}`} className={`notice-item ${selected === item.id ? 'selected' : ''}`} aria-label={`打开${item.studentName}的请假申请，${schoolDateTime(item.startsAt)}`} aria-pressed={selected === item.id} disabled={action.locked} onClick={() => { setSelected(item.id); setCreating(false); announce(''); }}>
            <span className="item-tags"><span className={`badge ${item.status}`}>{leaveStatusNames[item.status]}</span><span>{item.reviewTier === 'extended' ? '延长审批' : '标准审批'}</span></span><strong>{item.studentName} · {item.className}</strong><span>{schoolDateTime(item.startsAt)} 至 {schoolDateTime(item.endsAt)}</span><small>派发：{deliveryNames[item.delivery.status]} · 请求版本 {item.version}</small>
          </button>)}</div>
          <div className="pagination"><button type="button" className="quiet" disabled={!cursors.length || action.locked} onClick={() => { setCursors(value => value.slice(0, -1)); setSelected(null); setCreating(false); }}>上一页</button><span>第 {cursors.length + 1} 页</span><button type="button" className="quiet" disabled={!list.data.nextCursor || action.locked} onClick={() => { if (list.data?.nextCursor) setCursors(value => [...value, list.data!.nextCursor!]); setSelected(null); setCreating(false); }}>下一页</button></div>
        </>}
      </section>
      <section className="detail-panel" aria-label="请假详情工作区">
        {creating && !teacher && policy.data ? <LeaveForm students={context.students} policy={policy.data} locked={action.locked} onCancel={() => setCreating(false)} onSubmit={input => action.run<LeaveView>({ path: endpoint, body: input, csrf: session.csrfToken, label: '保存请假草稿', onSuccess: result => { setCreating(false); setSelected(result.id); setCursors([]); list.reload(); announce('请假草稿已保存，尚未提交、审批或派发。请核对后明确提交。'); } })} /> : selected && list.data ? <LeaveDetail key={selected} {...props} id={selected} onChanged={list.reload} onInvisible={clearInvisible} /> : <div className="empty-state detail-empty"><h2>选择请假申请</h2><p>{teacher ? '选择一条请假申请查看详情；审批只处理申请，不会创建、修改或推定到离校事实。' : '先保存草稿，再明确提交。审批只处理申请，不会创建、修改或推定到离校事实。'}</p></div>}
      </section>
    </div>
  </>;
}

function LeaveForm({ students, policy, locked, onCancel, onSubmit }: { students: SchoolContext['students']; policy: LeavePolicy; locked: boolean; onCancel: () => void; onSubmit: (input: LeaveInput) => void }) {
  const prefix = useId();
  const studentRef = useRef<HTMLSelectElement>(null);
  const startRef = useRef<HTMLInputElement>(null);
  const endRef = useRef<HTMLInputElement>(null);
  const reasonRef = useRef<HTMLTextAreaElement>(null);
  const [input, setInput] = useState<LeaveInput>({ studentId: '', startsAt: '', endsAt: '', category: 'personal', reason: '' });
  const [error, setError] = useState('');
  return <form className="notice-form" aria-label="新建请假" onSubmit={event => {
    event.preventDefault();
    const startsAt = schoolInstant(input.startsAt);
    const endsAt = schoolInstant(input.endsAt);
    if (!input.studentId) { setError('请选择当前关联孩子。'); studentRef.current?.focus(); return; }
    if (!startsAt || !endsAt || Date.parse(startsAt) >= Date.parse(endsAt)) {
      setError('请填写有效的学校时间，结束时间须晚于开始时间。');
      (!startsAt ? startRef : endRef).current?.focus();
      return;
    }
    if (!input.reason.trim()) { setError('必要说明不能只含空白，请只填写必要的说明。'); reasonRef.current?.focus(); return; }
    if (Date.parse(startsAt) < Date.parse(policy.termStartsAt) || Date.parse(endsAt) > Date.parse(policy.termEndsAt) || (Date.parse(endsAt) - Date.parse(startsAt)) / 3600000 > policy.extendedMaxHours) { setError('当前时段跨越当前学期或超过延长审批权限，请联系学校人工核实；不会自动拆分或提交申请。'); startRef.current?.focus(); return; }
    setError(''); onSubmit({ ...input, startsAt, endsAt, reason: input.reason.trim() });
  }}>
    <h2>新建请假</h2><p className="info-strip">先保存草稿，提交后才进入审批。时间按学校当地时间（北京时间）填写；不要填写真实诊断或病历。</p>
    <fieldset disabled={locked}>
      <label htmlFor={`${prefix}-student`}>请假学生</label><select id={`${prefix}-student`} ref={studentRef} required value={input.studentId} onChange={event => setInput({ ...input, studentId: event.target.value })}><option value="">请选择当前关联孩子</option>{students.map(student => <option key={student.id} value={student.id}>{student.name} · {student.className}</option>)}</select>
      <div className="form-grid"><div><label htmlFor={`${prefix}-start`}>开始时间</label><input id={`${prefix}-start`} ref={startRef} type="datetime-local" required min={schoolLocalInput(policy.termStartsAt)} max={schoolLocalInput(policy.termEndsAt)} value={input.startsAt} onChange={event => setInput({ ...input, startsAt: event.target.value })} /></div><div><label htmlFor={`${prefix}-end`}>结束时间</label><input id={`${prefix}-end`} ref={endRef} type="datetime-local" required min={schoolLocalInput(policy.termStartsAt)} max={schoolLocalInput(policy.termEndsAt)} value={input.endsAt} onChange={event => setInput({ ...input, endsAt: event.target.value })} /></div></div>
      <label htmlFor={`${prefix}-category`}>请假类别</label><select id={`${prefix}-category`} required value={input.category} onChange={event => setInput({ ...input, category: event.target.value as LeaveInput['category'] })}>{Object.entries(categoryNames).map(([value, name]) => <option key={value} value={value}>{name}</option>)}</select>
      <label htmlFor={`${prefix}-reason`}>必要说明</label><textarea id={`${prefix}-reason`} ref={reasonRef} required maxLength={1000} rows={4} value={input.reason} onChange={event => setInput({ ...input, reason: event.target.value })} />
      <label className="check-label"><input type="checkbox" required />我已核对学生和时段，确认仅保存请假草稿，不代表提交或批准。</label>
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="button-row"><button type="submit">保存请假草稿</button><button type="button" className="secondary" onClick={onCancel}>取消新建</button></div>
    </fieldset>
  </form>;
}

function LeaveDetail(props: NoticesProps & { id: string; onChanged: () => void; onInvisible: (error: RequestError) => void }) {
  const detail = useResource<LeaveView>(`${schoolPath(props.membership.schoolId)}/leave-requests/${encodeURIComponent(props.id)}`, props.onUnauthorized);
  useEffect(() => { if (detail.error && [403, 404].includes(detail.error.status)) props.onInvisible(detail.error); }, [detail.error, props.onInvisible]);
  return <>
    <div className="detail-toolbar"><span className="eyebrow">请假详情 · 当前版本</span><button type="button" className="quiet" disabled={props.action.locked || detail.loading} onClick={detail.reload}>刷新详情</button></div>
    {detail.loading && <Loading />}{detail.error && <ErrorPanel error={detail.error} retry={detail.reload} />}
    {detail.data && <LeaveContent key={`${detail.data.id}:${detail.data.version}`} {...props} leave={detail.data} changed={() => { detail.reload(); props.onChanged(); }} />}
  </>;
}

function LeaveContent({ leave, changed, ...props }: NoticesProps & { leave: LeaveView; changed: () => void }) {
  const { membership, session, action, announce } = props;
  const teacher = membership.capability === 'teacher';
  const applicant = !teacher && leave.applicantId === session.user.id;
  const canSubmit = applicant && leave.status === 'draft';
  const canWithdraw = applicant && leave.canWithdraw;
  const canDecide = teacher && leave.canDecide && leave.status === 'pending' && leave.applicantId !== session.user.id;
  const prefix = useId();
  const decisionRef = useRef<HTMLTextAreaElement>(null);
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const path = `${schoolPath(membership.schoolId)}/leave-requests/${encodeURIComponent(leave.id)}`;
  function update(suffix: string, body: { expectedVersion: number } | LeaveDecisionInput, label: string) {
    action.run<LeaveView>({ path: `${path}/${suffix}`, body, csrf: session.csrfToken, label, onSuccess: result => { changed(); announce(`已保存：${leaveStatusNames[result.status]}。审批与派发独立，未创建或删除考勤事实。`); } });
  }
  return <>
    <article className="notice-content"><h2>{leave.studentName}的请假申请</h2>
      <dl className="notice-meta"><div><dt>班级</dt><dd>{leave.className}</dd></div><div><dt>请求状态</dt><dd>{leaveStatusNames[leave.status]}</dd></div><div><dt>请假时段</dt><dd>{schoolDateTime(leave.startsAt)} 至 {schoolDateTime(leave.endsAt)}</dd></div><div><dt>审批层级</dt><dd>{leave.reviewTier === 'extended' ? '已升级为延长审批，需要权限足够的审批人' : '标准审批'}</dd></div><div><dt>规则版本</dt><dd>{versionLabel(leave.policyVersion)}</dd></div><div><dt>请求版本</dt><dd>{leave.version}</dd></div><div><dt>提交时间</dt><dd>{schoolDateTime(leave.submittedAt)}</dd></div><div><dt>决策时间</dt><dd>{schoolDateTime(leave.decidedAt)}</dd></div></dl>
      {teacher ? <p className="info-strip">教师只能看到学生、时段和流程状态，不会看到请假类别与具体说明。</p> : applicant && <dl className="notice-meta"><div><dt>请假类别</dt><dd>{leave.category === null ? '未提供' : categoryNames[leave.category]}</dd></div><div><dt>必要说明</dt><dd className="d3-text">{leave.reason ?? '未提供'}</dd></div></dl>}
      {leave.decisionNote && <div><h3>已留存审批说明</h3><p className="d3-text">{leave.decisionNote}</p></div>}
      {leave.status === 'withdrawn' && <p className="info-strip">申请已撤回；原审批说明与考勤记录仍然保留。</p>}
    </article>
    <section className="workflow-section" aria-label="请假派发状态"><h3>派发状态（独立于审批）</h3><p><strong>{deliveryNames[leave.delivery.status]}</strong> · 尝试 {leave.delivery.attempts} 次</p>
      {leave.delivery.lastError && <p>{leave.delivery.lastError === 'simulated_failure' ? '消息发送失败。' : '消息发送超时。'}</p>}
      <p>排队或进入队列不代表真实送达或已读。失败、结果未知或未发送不会自动重新申请或重新批准；未知结果不自动重发。请刷新查看最新状态。</p>
    </section>
    {(canSubmit || canWithdraw) && <form className="workflow-section" aria-label="请假提交或撤回" onSubmit={event => {
      event.preventDefault(); const intent = (event.nativeEvent as SubmitEvent).submitter?.getAttribute('value');
      if (intent === 'submit' && canSubmit) update('submit', { expectedVersion: leave.version }, '提交请假');
      if (intent === 'withdraw' && canWithdraw) update('withdraw', { expectedVersion: leave.version }, '撤回请假');
    }}><h3>本人确认操作</h3><p>{leave.status === 'approved' ? '撤回已批准申请即取消请假；不能撤销已发生的到离校事实。' : '提交后进入待审批；撤回后保留申请记录，不能据此推定到离校。'}</p><fieldset disabled={action.locked}><label className="check-label"><input type="checkbox" required />我已核对当前申请，确认执行所选操作；撤回即取消申请，不会删除实际考勤。</label><div className="button-row">{canSubmit && <button type="submit" value="submit">提交请假</button>}{canWithdraw && <button type="submit" value="withdraw" className="danger-quiet">撤回请假</button>}</div></fieldset></form>}
    {canDecide && <form className="workflow-section" aria-label="请假审批" onSubmit={event => {
      event.preventDefault(); const intent = (event.nativeEvent as SubmitEvent).submitter?.getAttribute('value');
      if (!note.trim()) { setError('审批说明不能为空或只含空白，请填写中性、必要的决策说明。'); decisionRef.current?.focus(); return; }
      if (intent !== 'approve' && intent !== 'reject') return;
      setError(''); update('decisions', { expectedVersion: leave.version, action: intent, note: note.trim() }, intent === 'approve' ? '批准请假' : '驳回请假');
    }}><h3>按当前权限审批</h3><fieldset disabled={action.locked}><label htmlFor={`${prefix}-decision`}>审批说明</label><textarea id={`${prefix}-decision`} ref={decisionRef} required maxLength={1000} rows={3} value={note} onChange={event => setNote(event.target.value)} /><label className="check-label"><input type="checkbox" required />我已核对时段和审批权限，确认执行所选审批决定；不把批准作为到离校事实。</label>{error && <p className="form-error" role="alert">{error}</p>}<div className="button-row"><button type="submit" value="approve">批准请假</button><button type="submit" value="reject" className="danger-quiet">驳回请假</button></div></fieldset></form>}
    {teacher && leave.status === 'pending' && !canDecide && <p className="info-strip">当前身份不能审批本申请，请由有权限的审批人处理。</p>}
  </>;
}
