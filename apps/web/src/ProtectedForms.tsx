import { useId, useState } from 'react';
import type { FormEvent } from 'react';
import { protectedContract } from '../../../packages/contracts/src/protected';
import type { ProtectedCaseInput, ProtectedCaseView, ProtectedEntryInput, ProtectedGrantInput, ProtectedIdentityInput, ProtectedIdentityView, ProtectedPolicy, ProtectedSession, ProtectedStatementInput, ProtectedTransferInput, ProtectedTransferResult, ProtectedTransitionInput } from '../../../packages/contracts/src/protected';
import type { ProtectedAction } from './protectedApi';
import { entryKindNames, protectedCasePath, protectedSchoolPath } from './protectedUi';
import { dateTime } from './ui';

export type CaseFormProps = {
  view: ProtectedCaseView; session: ProtectedSession; action: ProtectedAction;
  onChanged: (view?: ProtectedCaseView) => void;
};

export function ProtectedCreateForm({ policy, action, session, onCreated, onCancel }: {
  policy: ProtectedPolicy; action: ProtectedAction; session: ProtectedSession;
  onCreated: (view: ProtectedCaseView) => void; onCancel: () => void;
}) {
  const id = useId();
  const [statement, setStatement] = useState('');
  const [involvedActorIds, setInvolvedActorIds] = useState<string[]>([]);
  const [acknowledged, setAcknowledged] = useState(false);
  const [error, setError] = useState('');
  return <form autoComplete="off" onSubmit={event => {
    event.preventDefault();
    if (!acknowledged || !statement.trim()) { setError('请填写非空求助陈述并确认已阅读告知。'); return; }
    const input: ProtectedCaseInput = { statement, involvedActorIds, noticeVersion: policy.version, acknowledged: true };
    action.run<ProtectedCaseView>({ path: `${protectedSchoolPath(session.schoolId)}/cases`, body: input, csrf: session.csrfToken, label: '提交保密求助', onSuccess: onCreated });
  }}>
    <h2>提交保密求助</h2><p>请先阅读上方保密边界、服务可用性与即时危险指引。提交不是已接收或已处理；正文自填姓名等信息也可能识别你。</p>
    <fieldset disabled={action.locked}>
      <label htmlFor={`${id}-statement`}>求助陈述</label><textarea id={`${id}-statement`} required rows={8} maxLength={protectedContract.maxStatementLength} value={statement} onChange={event => setStatement(event.target.value)} aria-describedby={`${id}-statement-help`} />
      <small id={`${id}-statement-help`}>最多 {protectedContract.maxStatementLength} 字，请勿填写真实姓名、联系方式或其他可识别信息。</small>
      <label htmlFor={`${id}-involved`}>涉及人员</label><select id={`${id}-involved`} multiple size={5} value={involvedActorIds} onChange={event => setInvolvedActorIds(Array.from(event.target.selectedOptions, option => option.value))} aria-describedby={`${id}-involved-help`}>
        {policy.involvedPeople.map(person => <option value={person.id} key={person.id}>{person.displayName}</option>)}
      </select>
      <small id={`${id}-involved-help`}>可多选或不选。键盘可用方向键及 Ctrl / Command 配合空格选择；涉及人员将由系统排除求助访问。</small>
      <label className="check-label"><input type="checkbox" required checked={acknowledged} onChange={event => setAcknowledged(event.target.checked)} />我已阅读保密边界、可用性和即时危险指引，理解不是完全匿名或即时处置，明确确认提交本次保密求助。</label>
      {error && <p role="alert" className="form-error">{error}</p>}
      <div className="button-row"><button type="submit" disabled={!acknowledged}>确认提交求助</button><button type="button" className="secondary" onClick={onCancel}>取消填写</button></div>
    </fieldset>
  </form>;
}

export function StudentStatementForm({ view, session, action, onChanged, appeal = false }: CaseFormProps & { appeal?: boolean }) {
  const id = useId();
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const label = appeal ? '申诉说明' : '补充陈述';
  const button = appeal ? '提交申诉' : '保存补充陈述';
  return <form className="workflow-section" autoComplete="off" onSubmit={event => {
    event.preventDefault();
    if (!text.trim()) { setError('陈述不能只含空白。'); return; }
    const input: ProtectedStatementInput = { expectedVersion: view.version, text };
    action.run<ProtectedCaseView>({ path: `${protectedCasePath(session.schoolId, view.id)}/${appeal ? 'appeals' : 'statements'}`, body: input, csrf: session.csrfToken, label: button, onSuccess: onChanged });
  }}>
    <h3>{label}</h3><p>{appeal ? '申诉会请求重新人工审阅，不保证改变结案结果。' : '只追加，不改写已提交的陈述。'}</p>
    <fieldset disabled={action.locked}>
      <label htmlFor={id}>{label}</label><textarea id={id} required rows={5} maxLength={protectedContract.maxEntryLength} value={text} onChange={event => setText(event.target.value)} />
      <label className="check-label"><input type="checkbox" required />我已核对版本 {view.version}，明确确认{button}。</label>
      {error && <p role="alert" className="form-error">{error}</p>}
      <button type="submit">{button}</button>
    </fieldset>
  </form>;
}

const staffKinds: ProtectedEntryInput['kind'][] = ['observation', 'protection_action', 'referral', 'receipt', 'review', 'decision', 'response'];
export function StaffEntryForm({ view, session, action, onChanged }: CaseFormProps) {
  const id = useId();
  const [kind, setKind] = useState<ProtectedEntryInput['kind'] | ''>('');
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  return <form className="workflow-section" autoComplete="off" onSubmit={event => {
    event.preventDefault();
    if (!kind || !text.trim()) { setError('请选择记录类型并填写非空正文。'); return; }
    const input: ProtectedEntryInput = { expectedVersion: view.version, kind, text };
    action.run<ProtectedCaseView>({ path: `${protectedCasePath(session.schoolId, view.id)}/entries`, body: input, csrf: session.csrfToken, label: '保存处理记录', onSuccess: onChanged });
  }}>
    <h3>追加分类记录</h3><p>事实陈述、观察、行动、复核与决定分别记录，不混为结论。记录不可改写。response（给提交人的回应）会让提交人看到；其他员工记录仅对当前获求助授权的人员可见。</p>
    <fieldset disabled={action.locked}>
      <label htmlFor={`${id}-kind`}>记录类型</label><select id={`${id}-kind`} required value={kind} onChange={event => setKind(event.target.value as ProtectedEntryInput['kind'] | '')}>
        <option value="">请选择分类</option>{staffKinds.map(value => <option value={value} key={value}>{entryKindNames[value]} · {value}</option>)}
      </select>
      <p className="field-help">{kind === 'response' ? '当前选择的正文将给提交人看到，请明确核对披露范围。' : '此分类不作为给提交人的回应；提交人不能查看员工内部记录。'}</p>
      <label htmlFor={`${id}-text`}>记录正文</label><textarea id={`${id}-text`} required rows={6} maxLength={protectedContract.maxEntryLength} value={text} onChange={event => setText(event.target.value)} />
      <label className="check-label"><input key={kind} type="checkbox" required />我已核对版本 {view.version}、记录分类与可见范围，明确确认追加记录。</label>
      {error && <p role="alert" className="form-error">{error}</p>}
      <button type="submit">保存处理记录</button>
    </fieldset>
  </form>;
}

export function TransitionForm({ view, session, action, onChanged }: CaseFormProps) {
  const status: ProtectedTransitionInput['status'] | null = view.status === 'received' || view.status === 'appealed' ? 'in_progress' : view.status === 'in_progress' ? 'review_pending' : view.status === 'review_pending' ? 'closed' : null;
  if (!status) return null;
  const label = status === 'in_progress' ? '开始人工处理' : status === 'review_pending' ? '提交复核' : '确认结案';
  return <form className="workflow-section" onSubmit={event => {
    event.preventDefault();
    const input: ProtectedTransitionInput = { expectedVersion: view.version, status };
    action.run<ProtectedCaseView>({ path: `${protectedCasePath(session.schoolId, view.id)}/transitions`, body: input, csrf: session.csrfToken, label, onSuccess: onChanged });
  }}>
    <h3>人工状态流转</h3><p>仅按当前处理状态提出下一步请求。结案需要复核记录与给提交人的回应；有转介时还需接收凭据。是否满足条件由系统检查，不能从截断历史推定。</p>
    <fieldset disabled={action.locked}><label className="check-label"><input type="checkbox" required />我已核对版本 {view.version} 与后续责任，明确确认{label}。</label><button type="submit">{label}</button></fieldset>
  </form>;
}

function localDateTime(value: Date) {
  const pad = (part: number) => String(part).padStart(2, '0');
  return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}T${pad(value.getHours())}:${pad(value.getMinutes())}`;
}

export function AccessGrantForm({ view, session, action, onChanged, policy }: CaseFormProps & { policy: ProtectedPolicy }) {
  const id = useId();
  const [granteeId, setGranteeId] = useState('');
  const [permission, setPermission] = useState<ProtectedGrantInput['permission'] | ''>('');
  const [expires, setExpires] = useState('');
  const [error, setError] = useState('');
  return <section className="workflow-section" aria-label="求助授权管理">
    <h3>有期限的求助授权</h3><p>用途固定为求助支持，由系统确定，不接受自填目的或跨校提权。有效期不得超过 {protectedContract.maxGrantHours} 小时；涉及人员即使出现在候选中，也会被拒绝授权。</p>
    <form autoComplete="off" onSubmit={event => {
      event.preventDefault();
      const date = new Date(expires);
      const duration = date.getTime() - Date.now();
      if (!granteeId || !permission || !Number.isFinite(duration) || localDateTime(date) !== expires || duration <= 0 || duration > protectedContract.maxGrantHours * 3600000) { setError('请选择人员和权限，并填写未来 24 小时内的有效本地截止时间。'); return; }
      const input: ProtectedGrantInput = { expectedVersion: view.version, granteeId, permission, expiresAt: date.toISOString() };
      action.run<ProtectedCaseView>({ path: `${protectedCasePath(session.schoolId, view.id)}/access-grants`, body: input, csrf: session.csrfToken, label: '确认求助授权', onSuccess: onChanged });
    }}>
      <fieldset disabled={action.locked}>
        <label htmlFor={`${id}-actor`}>授权人员</label><select id={`${id}-actor`} required value={granteeId} onChange={event => setGranteeId(event.target.value)}><option value="">请选择当前校人员</option>{policy.staff.map(person => <option key={person.id} value={person.id}>{person.displayName}</option>)}</select>
        <label htmlFor={`${id}-permission`}>授权权限</label><select id={`${id}-permission`} required value={permission} onChange={event => setPermission(event.target.value as ProtectedGrantInput['permission'] | '')}><option value="">请选择最小必要权限</option><option value="read">只读</option><option value="write">读写</option></select>
        <label htmlFor={`${id}-expires`}>授权截止时间</label><input id={`${id}-expires`} type="datetime-local" required min={localDateTime(new Date())} max={localDateTime(new Date(Date.now() + protectedContract.maxGrantHours * 3600000))} value={expires} onChange={event => setExpires(event.target.value)} />
        <small>按此设备本地时区输入，提交时自动转换时间格式。最终有效期由系统验证。</small>
        <label className="check-label"><input type="checkbox" required />我已核对版本 {view.version}、保护目的、人员、权限与期限，明确确认求助授权。</label>
        {error && <p className="form-error" role="alert">{error}</p>}
        <button type="submit">确认求助授权</button>
      </fieldset>
    </form>
    <h4>当前授权记录</h4>
    {!view.accessGrants.length && <p>暂无授权记录。</p>}
    <ul className="protected-list">{view.accessGrants.map(grant => <li key={`${grant.id}:${grant.version}`}>
      <p>{grant.displayName} · {grant.permission === 'read' ? '只读' : '读写'} · 用途 求助支持 · 授权版本 {grant.version}</p><p>截止：{dateTime(grant.expiresAt)} · {grant.revokedAt ? `已撤销：${dateTime(grant.revokedAt)}` : Date.parse(grant.expiresAt) <= Date.now() ? '已到期' : '未撤销，访问仍须实时校验'}</p>
      {!grant.revokedAt && <form onSubmit={event => {
        event.preventDefault();
        action.run<ProtectedCaseView>({ path: `${protectedCasePath(session.schoolId, view.id)}/access-grants/${encodeURIComponent(grant.id)}/revoke`, body: { expectedVersion: view.version }, csrf: session.csrfToken, label: '撤销求助授权', onSuccess: onChanged });
      }}><fieldset disabled={action.locked}><label className="check-label"><input type="checkbox" required />我已核对人员与授权编号，确认撤销此项求助授权。</label><button type="submit" className="danger-quiet" data-testid={`protected-grant-revoke-${grant.id}`}>撤销求助授权</button></fieldset></form>}
    </li>)}</ul>
  </section>;
}

export function HandoverForm({ view, session, action, onChanged, policy }: CaseFormProps & { policy: ProtectedPolicy }) {
  const id = useId();
  const [staffId, setStaffId] = useState('');
  return <form className="workflow-section" onSubmit={event => {
    event.preventDefault();
    if (!staffId) return;
    const input: ProtectedTransferInput = { expectedVersion: view.version, staffId };
    action.run<ProtectedTransferResult>({ path: `${protectedCasePath(session.schoolId, view.id)}/handover`, body: input, csrf: session.csrfToken, label: '确认交接', onSuccess: () => onChanged() });
  }}>
    <h3>求助交接</h3><p>仅向当前校可接收人员提出交接。成功后旧 owner 失权，当前求助和身份查看结果立即清空，不假称已完成保护工作。</p>
    <fieldset disabled={action.locked}>
      <label htmlFor={id}>接管人员</label><select id={id} required value={staffId} onChange={event => setStaffId(event.target.value)}><option value="">请选择当前可接收人员</option>{policy.staff.filter(person => person.canReceive && person.id !== session.actor.id).map(person => <option key={person.id} value={person.id}>{person.displayName}</option>)}</select>
      <label className="check-label"><input type="checkbox" required />我已核对版本 {view.version} 和接管人员，明确确认交接及旧负责人失权。</label>
      <button type="submit" disabled={!staffId}>确认交接</button>
    </fieldset>
  </form>;
}

export function IdentityForm({ view, session, action, onIdentity }: Omit<CaseFormProps, 'onChanged'> & { onIdentity: (identity: ProtectedIdentityView) => void }) {
  const id = useId();
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!reason.trim()) { setError('请填写必要且具体的保护理由，不能仅含空白。'); return; }
    const input: ProtectedIdentityInput = { expectedVersion: view.version, purpose: 'safeguarding_response', reason };
    action.run<ProtectedIdentityView>({ path: `${protectedCasePath(session.schoolId, view.id)}/identity-access`, body: input, csrf: session.csrfToken, label: '按保护目的查看身份', onSuccess: identity => { setReason(''); onIdentity(identity); } });
  }
  return <form className="workflow-section" autoComplete="off" onSubmit={submit}>
    <h3>必要时查看临时可见身份</h3><p>用途固定为保护响应。需当前身份查看授权及系统内部审计成功，不是公开查询。结果仅在本次视图临时显示，刷新、失权、退出或切换即清空。</p>
    <fieldset disabled={action.locked}>
      <label htmlFor={id}>身份查看理由</label><textarea id={id} required rows={3} maxLength={protectedContract.maxIdentityReasonLength} value={reason} onChange={event => setReason(event.target.value)} />
      <label className="check-label"><input type="checkbox" required />我已核对版本 {view.version}，确认仅为本求助必要保护目的查看身份。</label>
      {error && <p role="alert" className="form-error">{error}</p>}
      <button type="submit">按保护目的查看身份</button>
    </fieldset>
  </form>;
}
