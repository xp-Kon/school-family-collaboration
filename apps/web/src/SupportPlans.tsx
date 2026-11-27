import { useCallback, useEffect, useId, useState } from 'react';
import type { Session, Membership, SchoolContext } from '../../../packages/contracts/src';
import { supportPolicy, type SupportActionInput, type SupportActionView, type SupportInterpretationInput,
  type SupportObservationInput, type SupportPlanList, type SupportPlanView, type SupportReviewInput,
  type SupportPlanInput, type SupportResponseInput } from '../../../packages/contracts/src';
import { useAction, useResource } from './api';
import { ErrorPanel, Loading, schoolPath, useMobileDetailScroll } from './ui';
import { schoolDateTime, schoolInstant } from './schoolTime';
import { RichTextEditor, RichTextView } from './RichText';
import { Modal } from './Modal';
import { richTextTextLength } from '../../../packages/contracts/src/richTextDocument.js';

type Props = { session: Session; membership: Membership; onUnauthorized: () => void; onLock: (locked: boolean) => void };
type Selection = { kind: 'list' } | { kind: 'detail'; id: string };

const sourceNames = supportPolicy.sourceNames;
const outcomeNames = supportPolicy.outcomeNames;
const actionStatusNames = supportPolicy.actionStatusNames;
const planStatusNames = supportPolicy.planStatusNames;
const verificationNames = supportPolicy.verificationNames;

export function SupportPlans({ session, membership, onUnauthorized, onLock }: Props) {
  const teacher = membership.capability === 'teacher';
  const action = useAction(onUnauthorized);
  const [selection, setSelection] = useState<Selection>({ kind: 'list' });
  const [creating, setCreating] = useState(false);
  useMobileDetailScroll(selection.kind === 'detail' ? selection.id : creating ? 'creating' : null);
  const [cursors, setCursors] = useState<string[]>([]);
  const [formEpoch, setFormEpoch] = useState(0);
  const [message, setMessage] = useState('');
  const base = schoolPath(membership.schoolId);
  const endpoint = `${base}/support-plans`;
  const cursor = cursors.at(-1);
  const context = useResource<SchoolContext>(`${base}/context`, onUnauthorized);
  const plans = useResource<SupportPlanList>(`${endpoint}?limit=20${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`, onUnauthorized);
  const plan = useResource<SupportPlanView>(selection.kind === 'detail' ? `${endpoint}/${encodeURIComponent(selection.id)}` : null, onUnauthorized);
  const readError = plans.error || plan.error;
  const scopeError = [plans.error, plan.error].find(error => error && (error.status === 403 || error.status === 404));
  useEffect(() => { onLock(action.locked); return () => onLock(false); }, [action.locked, onLock]);
  function reset() { setSelection({ kind: 'list' }); setCreating(false); setFormEpoch(value => value + 1); }
  function reloadAll() { plans.reload(); plan.reload(); setFormEpoch(value => value + 1); }
  function changed(text: string) { reloadAll(); setMessage(text); }
  const closeCreate = useCallback(() => setCreating(false), []);
  const followable = (plans.data?.items ?? []).filter(item => item.status === 'active');
  if (scopeError) return <section className="collaboration-workspace panel" aria-label="支持计划工作区">
    <p className="info-strip" role="alert">访问权限已变化，列表与表单已清空，请重新加载。</p>
    <button type="button" className="secondary" onClick={reset}>返回计划列表</button>
  </section>;
  const visiblePlans = plans.data?.items ?? [];
  return <section className="collaboration-workspace panel" aria-label="支持计划工作区">
    <p className="info-strip">{supportPolicy.notice}</p>
    <div aria-live="polite">{message && <p className="success-strip" role="status">{message}</p>}</div>
    {teacher && context.error && <div className="error-panel" role="alert">
      <strong>暂时无法读取学生名单，创建入口已停用</strong><p>{context.error.message}</p>
      <button type="button" className="secondary" onClick={context.reload}>重新读取学生名单</button>
    </div>}
    <div className="notice-layout">
      <section className="notice-list" aria-label="支持计划列表" aria-busy={plans.loading}>
        <div className="list-header"><div className="list-header-row"><span className="eyebrow">支持计划</span>{teacher && <button type="button" disabled={action.locked || !context.data} onClick={() => { setMessage(''); reset(); setCreating(true); }}>创建支持计划</button>}</div><small>每页最多 20 条；当前页不代表全部记录。</small></div>
        {plans.loading && <Loading text="正在读取支持计划…" />}
        {plans.error && <ErrorPanel error={plans.error} retry={plans.reload} />}
        {plans.data && <>
          {!visiblePlans.length && <div className="empty-state compact"><h3>当前页暂无支持计划</h3><p>{teacher ? '可以为任教班级的学生创建支持计划。' : '不代表其他家庭的数据。'}</p></div>}
          <div className="notice-items">{visiblePlans.map(item => <button type="button" key={item.id} className={`notice-item ${selection.kind === 'detail' && selection.id === item.id ? 'selected' : ''}`} aria-current={selection.kind === 'detail' && selection.id === item.id ? 'true' : undefined} disabled={action.locked} onClick={() => { setMessage(''); setCreating(false); setSelection({ kind: 'detail', id: item.id }); }}>
            <span className="item-tags"><span className="badge">{planStatusNames[item.status]}</span></span><strong>{item.studentName} · {item.goal}</strong><span>{item.className} · 负责人 {item.ownerName}</span><small>计划版本 {item.version} · {schoolDateTime(item.createdAt)}</small>
          </button>)}</div>
          <nav className="pagination" aria-label="支持计划分页"><button type="button" className="quiet" disabled={action.locked || !cursors.length} onClick={() => { setCursors(cursors.slice(0, -1)); reset(); }}>上一页</button><span>第 {cursors.length + 1} 页</span><button type="button" className="quiet" disabled={action.locked || !plans.data.nextCursor} onClick={() => { if (plans.data?.nextCursor) { setCursors([...cursors, plans.data.nextCursor]); reset(); } }}>下一页</button></nav>
        </>}
      </section>
      <section className="detail-panel" aria-label="计划详情工作区">
        {creating && teacher && context.data && <Modal open title="创建支持计划" size="large" onClose={closeCreate}>
          <PlanCreateForm key={`create:${formEpoch}`} context={context.data} classIds={membership.classIds} plans={followable} locked={action.locked}
            onCancel={closeCreate}
            onSubmit={input => action.run<SupportPlanView>({ path: endpoint, body: input, csrf: session.csrfToken, label: '创建支持计划', onSuccess: result => { setCursors([]); setCreating(false); setSelection({ kind: 'detail', id: result.id }); plans.reload(); setMessage('已创建支持计划；尚未提出任何行动。'); } })} />
        </Modal>}
        {!creating && selection.kind === 'detail' && <>
          <div className="detail-toolbar"><span className="eyebrow">支持计划 · 当前版本</span><button type="button" className="quiet" disabled={action.locked || plan.loading} onClick={reloadAll}>刷新详情</button></div>
          {plan.loading && <Loading text="正在读取计划详情…" />}
          {plan.data && <PlanDetail key={`${plan.data.id}:${plan.data.version}:${formEpoch}`} plan={plan.data} teacher={teacher} locked={action.locked}
            onAction={input => action.run<SupportPlanView>({ path: `${endpoint}/${encodeURIComponent(plan.data!.id)}/actions`, body: { ...input, expectedVersion: plan.data!.version }, csrf: session.csrfToken, label: '提出支持行动', onSuccess: () => changed('已保存行动提案；未确认的行动不是承诺。') })}
            onRespond={(actionId, input) => action.run<SupportPlanView>({ path: `${endpoint}/${encodeURIComponent(plan.data!.id)}/actions/${encodeURIComponent(actionId)}/respond`, body: { ...input, expectedVersion: plan.data!.version }, csrf: session.csrfToken, label: '确认本人回应', onSuccess: () => changed('已记录本人回应；接受或拒绝均保留原记录。') })}
            onObserve={input => action.run<SupportPlanView>({ path: `${endpoint}/${encodeURIComponent(plan.data!.id)}/observations`, body: { ...input, expectedVersion: plan.data!.version }, csrf: session.csrfToken, label: '记录观察事实', onSuccess: () => changed('已保存观察事实；与解释分开存储。') })}
            onInterpret={input => action.run<SupportPlanView>({ path: `${endpoint}/${encodeURIComponent(plan.data!.id)}/interpretations`, body: { ...input, expectedVersion: plan.data!.version }, csrf: session.csrfToken, label: '记录解释', onSuccess: () => changed('已保存解释；解释不自动等同于事实。') })}
            onReview={input => action.run<SupportPlanView>({ path: `${endpoint}/${encodeURIComponent(plan.data!.id)}/reviews`, body: { ...input, expectedVersion: plan.data!.version }, csrf: session.csrfToken, label: '保存复核结论', onSuccess: () => changed('已保存复核结论；非“完成有效”结论保留计划继续调整。') })} />}
        </>}
        {selection.kind === 'list' && !creating && !readError && <div className="empty-state detail-empty"><h2>选择计划查看详情</h2><p>查看不会确认行动或记录结论；提交时会校验版本。</p></div>}
        {!creating && readError && <ErrorPanel error={readError} retry={reloadAll} />}
      </section>
    </div>
  </section>;
}

function PlanCreateForm({ context, classIds, plans, locked, onSubmit, onCancel }: { context: SchoolContext; classIds: string[];
  plans: SupportPlanList['items']; locked: boolean; onSubmit: (input: SupportPlanInput) => void; onCancel: () => void }) {
  const prefix = useId();
  const students = context.students.filter(item => classIds.includes(item.classId));
  const [input, setInput] = useState({ studentId: '', goal: '', studentParticipation: '', followsPlanId: '' });
  const [error, setError] = useState('');
  return <form className="notice-form" aria-label="创建支持计划" onSubmit={event => {
    event.preventDefault();
    if (locked) return;
    if (!input.studentId || richTextTextLength(input.goal) < 1 || richTextTextLength(input.studentParticipation) < 1) { setError('请选择任教班级的学生，填写目标与学生适龄参与说明。'); return; }
    setError(''); onSubmit({ studentId: input.studentId, goal: input.goal.trim(), studentParticipation: input.studentParticipation.trim(), ...(input.followsPlanId ? { followsPlanId: input.followsPlanId } : {}) });
  }}>
    <p className="info-strip">目标要具体可观察（如“确认作业安排是否有时间冲突”）。学校职责不转移给家庭。</p>
    <fieldset disabled={locked}>
      <label htmlFor={`${prefix}-student`}>学生</label>
      <select id={`${prefix}-student`} required value={input.studentId} onChange={event => setInput({ ...input, studentId: event.target.value })}>
        <option value="">请选择任教班级的学生</option>
        {students.map(item => <option key={item.id} value={item.id}>{item.name} · {item.className}</option>)}
      </select>
      {!students.length && <p className="info-strip">当前没有任教班级的学生，不能创建支持计划。</p>}
      <label htmlFor={`${prefix}-goal`}>计划目标</label>
      <RichTextEditor id={`${prefix}-goal`} label="计划目标" rows={3} required maxLength={supportPolicy.maxGoalLength} value={input.goal} onChange={value => setInput({ ...input, goal: value })} />
      <label htmlFor={`${prefix}-participation`}>学生适龄参与说明</label>
      <RichTextEditor id={`${prefix}-participation`} label="学生适龄参与说明" rows={3} required maxLength={supportPolicy.maxTextLength} value={input.studentParticipation} onChange={value => setInput({ ...input, studentParticipation: value })} />
      <label htmlFor={`${prefix}-follows`}>承接的计划（可选）</label>
      <select id={`${prefix}-follows`} value={input.followsPlanId} onChange={event => setInput({ ...input, followsPlanId: event.target.value })}>
        <option value="">独立的新计划，不承接其他计划</option>
        {plans.map(item => <option key={item.id} value={item.id}>{item.studentName} · {item.goal}</option>)}
      </select>
      <label className="check-label"><input type="checkbox" required />我已确认目标经过学生适龄参与，且学校职责不会被转移给家庭。</label>
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="button-row"><button type="submit">创建支持计划</button><button type="button" className="secondary" onClick={onCancel}>取消创建</button></div>
    </fieldset>
  </form>;
}

function PlanDetail({ plan, teacher, locked, onAction, onRespond, onObserve, onInterpret, onReview }: {
  plan: SupportPlanView; teacher: boolean; locked: boolean;
  onAction: (input: Omit<SupportActionInput, 'expectedVersion'>) => void;
  onRespond: (actionId: string, input: Omit<SupportResponseInput, 'expectedVersion'>) => void;
  onObserve: (input: Omit<SupportObservationInput, 'expectedVersion'>) => void;
  onInterpret: (input: Omit<SupportInterpretationInput, 'expectedVersion'>) => void;
  onReview: (input: Omit<SupportReviewInput, 'expectedVersion'>) => void;
}) {
  const [panel, setPanel] = useState<'none' | 'action' | 'observe' | 'interpret' | 'review'>('none');
  const close = useCallback(() => setPanel('none'), []);
  return <div>
    <h2>{plan.studentName}的支持计划</h2>
    <dl className="notice-meta">
      <div><dt>计划状态</dt><dd>{planStatusNames[plan.status]}</dd></div>
      <div><dt>班级</dt><dd>{plan.className}</dd></div>
      <div><dt>计划负责人</dt><dd>{plan.ownerName}</dd></div>
      <div><dt>计划版本</dt><dd>{plan.version}</dd></div>
      {plan.followsPlanId && <div><dt>承接计划</dt><dd>承接自上一个支持计划</dd></div>}
    </dl>
    <section className="panel"><h3>计划目标</h3><RichTextView text={plan.goal} /><h3>学生适龄参与</h3><RichTextView text={plan.studentParticipation} /></section>
    {plan.status === 'active' && <div className="button-row">
      <button type="button" disabled={locked} onClick={() => setPanel('action')}>提出支持行动</button>
      <button type="button" disabled={locked} onClick={() => setPanel('observe')}>记录观察事实</button>
      <button type="button" disabled={locked} onClick={() => setPanel('interpret')}>记录解释</button>
      {plan.canReview && teacher && <button type="button" disabled={locked} onClick={() => setPanel('review')}>计划复核</button>}
    </div>}
    {panel === 'action' && <Modal open title="提出支持行动" size="large" onClose={close}>
      <ActionForm plan={plan} locked={locked} onSubmit={input => { close(); onAction(input); }} onCancel={close} />
    </Modal>}
    {panel === 'observe' && <Modal open title="记录观察事实" size="large" onClose={close}>
      <ObservationForm locked={locked} onSubmit={input => { close(); onObserve(input); }} onCancel={close} />
    </Modal>}
    {panel === 'interpret' && <Modal open title="记录解释" size="large" onClose={close}>
      <InterpretationForm plan={plan} locked={locked} onSubmit={input => { close(); onInterpret(input); }} onCancel={close} />
    </Modal>}
    {panel === 'review' && plan.canReview && teacher && <Modal open title="计划复核" size="large" onClose={close}>
      <ReviewForm locked={locked} onSubmit={input => { close(); onReview(input); }} onCancel={close} />
    </Modal>}
    <section className="panel" aria-label="行动列表"><h3>行动（{plan.actions.length}）</h3>
      <p className="field-help">行动来源分为学校职责、家庭自愿和学生自发；负责人只有一人，未确认不是承诺。</p>
      {!plan.actions.length && <p className="info-strip">尚无行动提案；提案须经负责人本人确认后才成为承诺。</p>}
      {plan.actions.map(item => <ActionCard key={item.id} item={item} locked={locked} onRespond={onRespond} />)}
    </section>
    <section className="panel" aria-label="观察列表"><h3>观察事实（{plan.observations.length}）</h3>
      <p className="field-help">每条观察都有来源、发生时间、记录时间与核实状态，与解释分开记录。</p>
      {!plan.observations.length && <p className="info-strip">尚无观察事实。</p>}
      {plan.observations.map(item => <div key={item.id} className="notice-item static"><RichTextView text={item.text} /><span>来源：{item.source}</span><small>{verificationNames[item.verification]} · 发生 {schoolDateTime(item.occurredAt)} · 记录 {schoolDateTime(item.recordedAt)} · 记录人 {item.recordedByName}</small></div>)}
    </section>
    <section className="panel" aria-label="解释列表"><h3>解释（{plan.interpretations.length}）</h3>
      <p className="field-help">解释标明提出人、依据与不确定性，不自动等同于事实，也不生成学生综合人格分或风险标签。</p>
      {!plan.interpretations.length && <p className="info-strip">尚无解释记录。</p>}
      {plan.interpretations.map(item => <div key={item.id} className="notice-item static"><RichTextView text={item.text} /><span>依据：{item.basis}</span><span>不确定性：{item.uncertainty}</span><small>提出人 {item.authorName} · {schoolDateTime(item.createdAt)}{item.basisObservationIds.length ? ` · 引用观察 ${item.basisObservationIds.length} 条` : ''}</small></div>)}
    </section>
    <section className="panel" aria-label="复核列表"><h3>计划复核（{plan.reviews.length}）</h3>
      <p className="field-help">复核结论允许“未改善”“信息不足”“需调整”与“已完成有效”；非“完成有效”结论保留计划继续调整或推进新计划。</p>
      {!plan.reviews.length && <p className="info-strip">尚无复核结论。</p>}
      {plan.reviews.map(item => <div key={item.id} className="notice-item static"><span className="item-tags"><span className="badge">{outcomeNames[item.outcome]}</span></span><RichTextView text={item.text} /><small>复核人 {item.reviewerName} · {schoolDateTime(item.createdAt)}</small></div>)}
    </section>
    {plan.historyTruncated && <p className="info-strip">仅显示最近的历史记录。</p>}
  </div>;
}

function ActionCard({ item, locked, onRespond }: { item: SupportActionView; locked: boolean;
  onRespond: (actionId: string, input: Omit<SupportResponseInput, 'expectedVersion'>) => void }) {
  const prefix = useId();
  const [responding, setResponding] = useState(false);
  const [decision, setDecision] = useState<SupportResponseInput['decision'] | ''>('');
  const [note, setNote] = useState('');
  return <div className="notice-item static">
    <span className="item-tags"><span className="badge source-chip">{sourceNames[item.source]}</span><span className="badge">{actionStatusNames[item.status]}</span></span>
    <RichTextView text={item.description} />
    <span>负责人：{item.ownerName}（{item.ownerRole === 'teacher' ? '教师' : '监护人'}，唯一）</span>
    <span>复核时间：{schoolDateTime(item.reviewAt)}</span>
    <span>成功判断依据：{item.successCriterion}</span>
    {item.studentVoice && <span>学生本人的适龄表达：{item.studentVoice}</span>}
    <small>提案人 {item.proposedByName} · {schoolDateTime(item.createdAt)}{item.respondedAt ? ` · 本人回应 ${schoolDateTime(item.respondedAt)}` : ''}</small>
    {item.responseNote && <small>回应说明：{item.responseNote}</small>}
    {item.status === 'proposed' && !item.canRespond && <p className="info-strip">等待 {item.ownerName} 本人确认；未确认前不算承诺。</p>}
    {item.canRespond && !responding && <button type="button" className="secondary" disabled={locked} onClick={() => setResponding(true)}>本人回应行动：{item.description}</button>}
    {item.canRespond && responding && <form className="confirmation" aria-label="本人行动确认" onSubmit={event => {
      event.preventDefault();
      if (locked || !decision) return;
      onRespond(item.id, { decision, note: note.trim() });
      setResponding(false);
    }}>
      <h4>本人行动确认</h4><p>这是你本人负责的行动。接受与拒绝均须明确确认；查看和提案都不代表接受。</p>
      <fieldset disabled={locked}>
        <label htmlFor={`${prefix}-decision`}>本人决定</label>
        <select id={`${prefix}-decision`} required value={decision} onChange={event => setDecision(event.target.value as typeof decision)}>
          <option value="">请选择，不会自动接受</option>
          <option value="accept">接受行动</option>
          <option value="decline">拒绝行动</option>
        </select>
        <label htmlFor={`${prefix}-note`}>{decision === 'decline' ? '拒绝说明（可选）' : '回应说明（可选）'}</label>
        <textarea id={`${prefix}-note`} rows={3} maxLength={supportPolicy.maxTextLength} value={note} onChange={event => setNote(event.target.value)} />
        <label className="check-label"><input type="checkbox" required />我就是该行动负责人，确认提交本人选择，不代他人回应。</label>
        <div className="button-row"><button type="submit">确认本人回应</button><button type="button" className="secondary" onClick={() => setResponding(false)}>暂不回应</button></div>
      </fieldset>
    </form>}
  </div>;
}

function ActionForm({ plan, locked, onSubmit, onCancel }: { plan: SupportPlanView; locked: boolean;
  onSubmit: (input: Omit<SupportActionInput, 'expectedVersion'>) => void; onCancel: () => void }) {
  const prefix = useId();
  const [input, setInput] = useState({ source: '', description: '', ownerId: '', reviewAt: '', successCriterion: '', studentVoice: '' });
  const [error, setError] = useState('');
  const teacherOptions = [{ id: plan.ownerId, label: `${plan.ownerName} · 计划负责教师` }];
  const guardianOptions = plan.guardians.map(item => ({ id: item.id, label: `${item.name} · 监护人` }));
  // 学校职责只能由教师负责，家庭自愿只能由监护人负责
  const ownerOptions = input.source === 'school_duty' ? teacherOptions : input.source === 'family_voluntary' ? guardianOptions : [...teacherOptions, ...guardianOptions];
  return <form className="notice-form" aria-label="提出支持行动" onSubmit={event => {
    event.preventDefault();
    if (locked) return;
    const reviewAt = schoolInstant(input.reviewAt);
    if (!input.source || richTextTextLength(input.description) < 1 || !input.ownerId || !reviewAt || !input.successCriterion.trim()
      || (input.source === 'student_initiated' && !input.studentVoice.trim())) {
      setError('请填写行动内容、来源、负责人、有效复核时间与成功判断依据；学生自发行动须记录学生本人的适龄表达。'); return;
    }
    setError('');
    onSubmit({ source: input.source as SupportActionInput['source'], description: input.description.trim(), ownerId: input.ownerId,
      reviewAt, successCriterion: input.successCriterion.trim(), ...(input.source === 'student_initiated' ? { studentVoice: input.studentVoice.trim() } : {}) });
  }}>
    <p className="info-strip">学校行动由任教教师负责；家庭行动由监护人本人确认，可拒绝；学生行动须注明学生本人意愿（学生暂无账号）。</p>
    <fieldset disabled={locked}>
      <label htmlFor={`${prefix}-source`}>行动来源</label>
      <select id={`${prefix}-source`} required value={input.source} onChange={event => setInput({ ...input, source: event.target.value, ownerId: '' })}>
        <option value="">请选择行动来源</option>
        {supportPolicy.sources.map(value => <option key={value} value={value}>{sourceNames[value]}</option>)}
      </select>
      <label htmlFor={`${prefix}-description`}>行动内容</label>
      <RichTextEditor id={`${prefix}-description`} label="行动内容" rows={3} required maxLength={supportPolicy.maxTextLength} value={input.description} onChange={value => setInput({ ...input, description: value })} />
      <label htmlFor={`${prefix}-owner`}>行动负责人（唯一）</label>
      <select id={`${prefix}-owner`} required value={input.ownerId} onChange={event => setInput({ ...input, ownerId: event.target.value })}>
        <option value="">请选择负责人</option>
        {ownerOptions.map(option => <option key={option.id} value={option.id}>{option.label}</option>)}
      </select>
      <label htmlFor={`${prefix}-review-at`}>复核时间（学校时区）</label>
      <input id={`${prefix}-review-at`} type="datetime-local" required value={input.reviewAt} onChange={event => setInput({ ...input, reviewAt: event.target.value })} />
      <label htmlFor={`${prefix}-criterion`}>成功判断依据</label>
      <textarea id={`${prefix}-criterion`} rows={3} required maxLength={supportPolicy.maxCriterionLength} value={input.successCriterion} onChange={event => setInput({ ...input, successCriterion: event.target.value })} />
      {input.source === 'student_initiated' && <>
        <label htmlFor={`${prefix}-voice`}>学生本人的适龄表达（必填）</label>
        <textarea id={`${prefix}-voice`} rows={3} required maxLength={supportPolicy.maxTextLength} value={input.studentVoice} onChange={event => setInput({ ...input, studentVoice: event.target.value })} />
      </>}
      <label className="check-label"><input type="checkbox" required />我确认来源标注真实：学校职责不会标为家庭自愿，家庭自愿行动不会被强制。</label>
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="button-row"><button type="submit">保存支持行动</button><button type="button" className="secondary" onClick={onCancel}>取消提案</button></div>
    </fieldset>
  </form>;
}

function ObservationForm({ locked, onSubmit, onCancel }: { locked: boolean;
  onSubmit: (input: Omit<SupportObservationInput, 'expectedVersion'>) => void; onCancel: () => void }) {
  const prefix = useId();
  const [text, setText] = useState('');
  const [source, setSource] = useState('');
  const [occurredAt, setOccurredAt] = useState('');
  const [verification, setVerification] = useState<SupportObservationInput['verification']>('unverified');
  const [error, setError] = useState('');
  return <form className="notice-form" aria-label="记录观察事实" onSubmit={event => {
    event.preventDefault();
    if (locked) return;
    const instant = schoolInstant(occurredAt);
    if (richTextTextLength(text) < 1 || !source.trim() || !instant) { setError('请填写观察内容、来源及有效的发生时间（北京时间）。'); return; }
    setError(''); onSubmit({ text: text.trim(), source: source.trim(), occurredAt: instant, verification });
  }}>
    <p className="field-help">只记录可核实的具体事实（含来源与发生时间），与解释分开存储；不填写健康、侵害或举报材料，也不做任何综合评分。</p>
    <fieldset disabled={locked}>
      <label htmlFor={`${prefix}-text`}>观察内容</label>
      <RichTextEditor id={`${prefix}-text`} label="观察内容" rows={3} required maxLength={supportPolicy.maxTextLength} value={text} onChange={setText} />
      <label htmlFor={`${prefix}-source`}>事实来源</label>
      <input id={`${prefix}-source`} required maxLength={supportPolicy.maxSourceLength} value={source} onChange={event => setSource(event.target.value)} />
      <label htmlFor={`${prefix}-occurred`}>事实发生时间（学校时区）</label>
      <input id={`${prefix}-occurred`} type="datetime-local" required value={occurredAt} onChange={event => setOccurredAt(event.target.value)} />
      <label htmlFor={`${prefix}-verification`}>核实状态</label>
      <select id={`${prefix}-verification`} value={verification} onChange={event => setVerification(event.target.value as SupportObservationInput['verification'])}>
        <option value="unverified">待核实</option>
        <option value="verified">已核实</option>
      </select>
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="button-row"><button type="submit">保存观察事实</button><button type="button" className="secondary" onClick={onCancel}>取消记录</button></div>
    </fieldset>
  </form>;
}

function InterpretationForm({ plan, locked, onSubmit, onCancel }: { plan: SupportPlanView; locked: boolean;
  onSubmit: (input: Omit<SupportInterpretationInput, 'expectedVersion'>) => void; onCancel: () => void }) {
  const prefix = useId();
  const [input, setInput] = useState({ text: '', basis: '', uncertainty: '', observations: [] as string[] });
  const [error, setError] = useState('');
  return <form className="notice-form" aria-label="记录解释" onSubmit={event => {
    event.preventDefault();
    if (locked) return;
    if (richTextTextLength(input.text) < 1 || !input.basis.trim() || !input.uncertainty.trim()) { setError('请填写解释内容、依据与不确定性。'); return; }
    setError('');
    onSubmit({ text: input.text.trim(), basis: input.basis.trim(), uncertainty: input.uncertainty.trim(), ...(input.observations.length ? { basisObservationIds: input.observations } : {}) });
  }}>
    <p className="field-help">解释是参与人的理解，不是事实；必须注明依据与不确定性。学生陈述可与原记录并存，不生成分数或标签。</p>
    <fieldset disabled={locked}>
      <label htmlFor={`${prefix}-text`}>解释内容</label>
      <RichTextEditor id={`${prefix}-text`} label="解释内容" rows={3} required maxLength={supportPolicy.maxTextLength} value={input.text} onChange={value => setInput({ ...input, text: value })} />
      <label htmlFor={`${prefix}-basis`}>依据</label>
      <textarea id={`${prefix}-basis`} rows={3} required maxLength={supportPolicy.maxTextLength} value={input.basis} onChange={event => setInput({ ...input, basis: event.target.value })} />
      <label htmlFor={`${prefix}-uncertainty`}>不确定性</label>
      <textarea id={`${prefix}-uncertainty`} rows={2} required maxLength={supportPolicy.maxTextLength} value={input.uncertainty} onChange={event => setInput({ ...input, uncertainty: event.target.value })} />
      {plan.observations.length > 0 && <>
        <p className="field-help" id={`${prefix}-observations`}>引用观察（可选，可多选）</p>
        <div role="group" aria-labelledby={`${prefix}-observations`}>
          {plan.observations.map(item => <label key={item.id} className="check-label"><input type="checkbox" checked={input.observations.includes(item.id)} onChange={event => setInput({ ...input, observations: event.target.checked ? [...input.observations, item.id] : input.observations.filter(id => id !== item.id) })} />{item.text.slice(0, 40)}</label>)}
        </div>
      </>}
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="button-row"><button type="submit">保存解释</button><button type="button" className="secondary" onClick={onCancel}>取消记录</button></div>
    </fieldset>
  </form>;
}

function ReviewForm({ locked, onSubmit, onCancel }: { locked: boolean;
  onSubmit: (input: Omit<SupportReviewInput, 'expectedVersion'>) => void; onCancel: () => void }) {
  const prefix = useId();
  const [outcome, setOutcome] = useState<SupportReviewInput['outcome'] | ''>('');
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  return <form className="notice-form" aria-label="计划复核" onSubmit={event => {
    event.preventDefault();
    if (locked || !outcome) return;
    if (richTextTextLength(text) < 1) { setError('请填写复核依据与结论，不能只含空白。'); return; }
    setError(''); onSubmit({ outcome, text: text.trim() });
  }}>
    <p className="info-strip">结论可选“未改善”“信息不足”“需调整”“已完成有效”；仅“已完成有效”关闭计划。</p>
    <fieldset disabled={locked}>
      <label htmlFor={`${prefix}-outcome`}>复核结论</label>
      <select id={`${prefix}-outcome`} required value={outcome} onChange={event => setOutcome(event.target.value as typeof outcome)}>
        <option value="">请选择复核结论</option>
        {supportPolicy.outcomes.map(value => <option key={value} value={value}>{outcomeNames[value]}{value === 'effective_completed' ? '（关闭计划）' : '（计划继续）'}</option>)}
      </select>
      <label htmlFor={`${prefix}-text`}>复核说明</label>
      <RichTextEditor id={`${prefix}-text`} label="复核说明" rows={4} required maxLength={supportPolicy.maxTextLength} value={text} onChange={setText} />
      <label className="check-label"><input type="checkbox" required />我是计划负责人，已核对事实与各行动回应，确认保存本次复核结论。</label>
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="button-row"><button type="submit">保存复核结论</button><button type="button" className="secondary" onClick={onCancel}>取消复核</button></div>
    </fieldset>
  </form>;
}
