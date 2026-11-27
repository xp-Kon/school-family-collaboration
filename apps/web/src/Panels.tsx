import { useEffect, useId, useRef, useState } from 'react';
import type { ContentReportList, ContentReportStatus, ContentReportView, NotificationList, PrivacyRequestList, PrivacyRequestStatus } from '../../../packages/contracts/src';
import type { SchoolContext } from '../../../packages/contracts/src';
import type { CollaborationProps, NoticesProps } from './Notices';
import { GuardianInvitations } from './GuardianInvitations';
import { Modal } from './Modal';
import { useResource } from './api';
import { ErrorPanel, schoolPath } from './ui';

import { privacyItemKindLabels, privacyStatusLabels } from '../../../packages/contracts/src';

type Relationship = SchoolContext['relationships'][number];
const typeLabels: Record<string, string> = { access: '查阅', correction: '更正', deletion: '删除' };
const reportStatusNames: Record<ContentReportStatus, string> = { pending: '待处理', upheld: '举报成立', dismissed: '已核实驳回', appealed: '已申诉' };

export function Relationships({ session, membership, context, action, onChanged, announce }: CollaborationProps & { onChanged: () => void; announce: (text: string) => void }) {
  const [selected, setSelected] = useState<Relationship | null>(null);
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  const heading = useRef<HTMLHeadingElement>(null);
  const titleId = useId();
  const reasonField = useId();
  useEffect(() => { if (selected) heading.current?.focus(); }, [selected]);
  return <section className="panel">
    <p className="info-strip">撤销后，该关系立即失去访问与回应权限且无法恢复；已阅读或留存的内容无法追回。</p>
    <div className="table-scroll" tabIndex={0} role="region" aria-label="当前监护关系表，可横向滚动"><table><caption>当前身份可见的监护关系，不展示其他班级或学校数量</caption><thead><tr><th scope="col">学生</th><th scope="col">监护人</th><th scope="col">状态</th><th scope="col">关系版本</th>{membership.capability === 'teacher' && <th scope="col">操作</th>}</tr></thead><tbody>{context.relationships.map(row => {
      const student = context.students.find(item => item.id === row.studentId);
      const canRevoke = membership.capability === 'teacher' && row.active && !!student && membership.classIds.includes(student.classId) && context.classes.some(item => item.id === student.classId);
      return <tr key={row.id}><th scope="row">{row.studentName}{student && <small>{student.className}</small>}</th><td>{row.guardianName}</td><td><span className={`badge ${row.active ? 'published' : 'withdrawn'}`}>{row.active ? '有效关联' : '已撤销'}</span></td><td>{row.version}</td>{membership.capability === 'teacher' && <td>{canRevoke ? <button type="button" className="danger-quiet" disabled={action.locked} aria-label={`撤销${row.studentName}与${row.guardianName}的关系`} onClick={() => { setSelected(row); setReason(''); setError(''); }}>撤销关系</button> : '无可用操作'}</td>}</tr>;
    })}</tbody></table></div>
    {!context.relationships.length && <div className="empty-state compact"><h3>暂无可见关系</h3><p>只显示你当前可查看的监护关系。</p></div>}
    {selected && <form className="confirmation" aria-labelledby={titleId} onSubmit={event => {
      event.preventDefault();
      if (!reason.trim()) { setError('请填写具体撤销原因，不能只含空白。'); return; }
      action.run<{ ok: true }>({ path: `${schoolPath(membership.schoolId)}/relationships/${encodeURIComponent(selected.id)}/revoke`, body: { expectedVersion: selected.version, reason: reason.trim() }, csrf: session.csrfToken, label: '撤销关系', onSuccess: () => { setSelected(null); setReason(''); onChanged(); announce('关系已撤销。该关系不再授予访问或回应权限，刷新不能恢复；已读内容无法追回。'); } });
    }}><h3 ref={heading} tabIndex={-1} id={titleId}>撤销 {selected.studentName} / {selected.guardianName} 的关系</h3><p>本次提交基于关系版本 {selected.version}；如遇版本冲突，请重新加载核对。其他有效关系不受影响。</p><fieldset disabled={action.busy}><label htmlFor={reasonField}>撤销原因</label><textarea id={reasonField} required rows={3} value={reason} onChange={event => setReason(event.target.value)} placeholder="仅填写必要原因；请勿填写真实姓名、联系方式等敏感信息" /><label className="check-label"><input type="checkbox" required />我已核对本班关系，并了解撤销后的权限影响。</label>{error && <p role="alert" className="form-error">{error}</p>}<div className="button-row"><button type="submit" className="danger">确认撤销关系</button><button type="button" className="secondary" onClick={() => { setSelected(null); setReason(''); }}>取消撤销</button></div></fieldset></form>}
    <GuardianInvitations session={session} membership={membership} context={context} action={action} announce={announce} onChanged={onChanged} />
  </section>;
}

export function PrivacyPanel({ session, membership, context, action, onUnauthorized }: NoticesProps) {
  const prefix = useId();
  const [type, setType] = useState<'access' | 'correction' | 'deletion'>('access');
  const [studentId, setStudentId] = useState('');
  const [details, setDetails] = useState('');
  const [error, setError] = useState('');
  const [result, setResult] = useState<{ id: string; status: 'received' } | null>(null);
  const list = useResource<PrivacyRequestList>(`${schoolPath(membership.schoolId)}/privacy-requests`, onUnauthorized);
  // 403 说明当前身份已无权读取，不留旧状态，直接回登录态
  useEffect(() => { if (list.error?.status === 403) onUnauthorized(); }, [list.error, onUnauthorized]);
  return <section className="panel privacy-panel"><p className="info-strip">提交后由授权教师处理。处理清单逐项完成后才会标记办结；拒绝时会附理由与救济渠道。</p>
    <form onSubmit={event => {
      event.preventDefault();
      if (!details.trim()) { setError('请填写申请说明，不能只含空白。'); return; }
      setError('');
      setResult(null);
      action.run<{ id: string; status: 'received' }>({ path: `${schoolPath(membership.schoolId)}/privacy-requests`, body: { type, studentId, details: details.trim() }, csrf: session.csrfToken, label: '提交隐私申请', onSuccess: response => { setResult(response); setDetails(''); list.reload(); } });
    }}><fieldset disabled={action.locked || !context.students.length}>
      <div className="form-grid"><div><label htmlFor={`${prefix}-student`}>关联孩子</label><select id={`${prefix}-student`} required value={studentId} onChange={event => setStudentId(event.target.value)}><option value="">请选择孩子</option>{context.students.map(student => <option key={student.id} value={student.id}>{student.name} · {student.className}</option>)}</select></div><div><label htmlFor={`${prefix}-type`}>申请类型</label><select id={`${prefix}-type`} value={type} onChange={event => setType(event.target.value as typeof type)}><option value="access">查阅</option><option value="correction">更正</option><option value="deletion">删除</option></select></div></div>
      <label htmlFor={`${prefix}-details`}>申请说明</label><textarea id={`${prefix}-details`} rows={5} required value={details} onChange={event => setDetails(event.target.value)} placeholder="填写申请目的与范围" aria-describedby={`${prefix}-help`} /><small id={`${prefix}-help`} className="field-help">不要填写真实身份号码、联系方式或保密求助内容。</small>
      {error && <p className="form-error" role="alert">{error}</p>}<button type="submit">提交申请</button>
    </fieldset></form>
    {!context.students.length && <p>当前没有有效关联孩子，无法提交申请。</p>}
    <div aria-live="polite">{result && <div className="success-strip"><strong>申请已受理</strong><p>申请编号：{result.id}</p><p>已进入处理流程；受理本身不等于数据已提供、更正或删除。</p></div>}</div>
    <div className="section-heading"><h3>我的申请与处理进度</h3></div>
    {list.data && !!list.data.items.length && <div className="table-scroll" tabIndex={0} role="region" aria-label="我的隐私申请列表"><table><caption>仅显示本人提交的申请；处理结论以最新状态为准</caption><thead><tr><th scope="col">类型</th><th scope="col">状态</th><th scope="col">处理人</th><th scope="col">结论说明</th><th scope="col">救济渠道</th><th scope="col">处理清单</th></tr></thead><tbody>{list.data.items.map(row => <tr key={row.id}>
      <th scope="row">{typeLabels[row.type]}<small>{row.studentName}</small></th>
      <td><span className={`badge ${row.status === 'fulfilled' ? 'published' : row.status === 'rejected' ? 'withdrawn' : 'draft'}`}>{privacyStatusLabels[row.status as PrivacyRequestStatus]}</span></td>
      <td>{row.handledByName ?? '待处理'}</td>
      <td className="d3-text">{row.outcomeReason ?? '—'}</td>
      <td className="d3-text">{row.remedyChannel ?? '—'}</td>
      <td>{row.items.length ? <ul className="privacy-items">{row.items.map(item => <li key={item.id}>{privacyItemKindLabels[item.kind]}：{item.state === 'done' ? '已完成' : item.state === 'retained' ? '依法保留' : '待处理'}{item.basis && <small>（{item.basis}）</small>}</li>)}</ul> : '尚未开始处理'}</td>
    </tr>)}</tbody></table></div>}
    {list.data && !list.data.items.length && <div className="empty-state compact"><h3>暂无申请记录</h3><p>提交后会在此显示处理进度与结论。</p></div>}
    {list.loading && <p className="loading" role="status">正在加载申请记录…</p>}
    {list.error && <ErrorPanel error={list.error} retry={list.reload} />}
  </section>;
}

export function PrivacyHandling({ session, membership, action, onUnauthorized, announce }: NoticesProps) {
  const prefix = useId();
  const [selectedId, setSelectedId] = useState('');
  const [note, setNote] = useState('');
  const [rejectReason, setRejectReason] = useState('');
  const [rejectRemedy, setRejectRemedy] = useState('');
  const [itemForms, setItemForms] = useState<Record<string, { state: 'done' | 'retained'; basis: string }>>({});
  const [itemError, setItemError] = useState('');
  const [armed, setArmed] = useState<'' | 'fulfill' | 'reject'>('');
  const list = useResource<PrivacyRequestList>(`${schoolPath(membership.schoolId)}/privacy-requests`, onUnauthorized);
  useEffect(() => { if (list.error?.status === 403) onUnauthorized(); }, [list.error, onUnauthorized]);
  const selected = list.data?.items.find(item => item.id === selectedId) ?? null;
  const pending = selected?.items.filter(item => item.state === 'pending') ?? [];
  function runView(path: string, body: unknown, label: string, after?: () => void) {
    action.run<unknown>({ path, body, csrf: session.csrfToken, label, onSuccess: () => { list.reload(); setNote(''); setArmed(''); announce(`${label}已提交。`); after?.(); } });
  }
  return <section className="panel">
    <p className="info-strip">清单逐项记录“已完成”或“依法保留”（附依据）后才能办结；拒绝需附理由与救济渠道。仅授权教师可处理。</p>
    {list.data && !!list.data.items.length && <div className="table-scroll" tabIndex={0} role="region" aria-label="权利申请处理列表"><table><caption>本校全部权利申请，按当前授权范围显示</caption><thead><tr><th scope="col">申请人</th><th scope="col">学生</th><th scope="col">类型</th><th scope="col">状态</th><th scope="col">版本</th><th scope="col">操作</th></tr></thead><tbody>{list.data.items.map(row => <tr key={row.id}>
      <th scope="row">{row.requesterName}</th><td>{row.studentName}</td><td>{typeLabels[row.type]}</td>
      <td><span className={`badge ${row.status === 'fulfilled' ? 'published' : row.status === 'rejected' ? 'withdrawn' : 'draft'}`}>{privacyStatusLabels[row.status as PrivacyRequestStatus]}</span></td>
      <td>{row.version}</td>
      <td>{row.canProcess ? <button type="button" className="secondary" disabled={action.locked} onClick={() => { setSelectedId(row.id); setNote(''); setRejectReason(''); setRejectRemedy(''); setArmed(''); setItemError(''); }}>打开处理表单</button> : '无可用操作'}</td>
    </tr>)}</tbody></table></div>}
    {list.data && !list.data.items.length && <div className="empty-state compact"><h3>暂无待处理申请</h3><p>收到申请人提交后会显示在这里。</p></div>}
    {list.loading && <p className="loading" role="status">正在加载权利申请…</p>}
    {list.error && <ErrorPanel error={list.error} retry={list.reload} />}
    <Modal open={!!selected} title={selected ? `处理 ${typeLabels[selected.type]}申请 · ${selected.studentName} / ${selected.requesterName}` : '处理权利申请'} onClose={() => setSelectedId('')} size="large">
    {selected && <form className="confirmation" onSubmit={event => event.preventDefault()}>
      <p className="d3-text">申请说明：{selected.details}</p>
      {selected.reviewNote && <p>处理备注：{selected.reviewNote}</p>}
      <dl className="notice-meta"><div><dt>状态</dt><dd>{privacyStatusLabels[selected.status as PrivacyRequestStatus]} · 版本 {selected.version}</dd></div></dl>
      {selected.status === 'received' && <fieldset disabled={action.busy}><label htmlFor={`${prefix}-review-note`}>复核备注（可选）</label><textarea id={`${prefix}-review-note`} rows={2} value={note} onChange={event => setNote(event.target.value)} /><div className="button-row"><button type="button" className="secondary" disabled={action.locked} onClick={() => runView(`${schoolPath(membership.schoolId)}/privacy-requests/${encodeURIComponent(selected.id)}/review`, { expectedVersion: selected.version, ...(note.trim() ? { note: note.trim() } : {}) }, '开始复核')}>开始复核</button></div></fieldset>}
      {(selected.status === 'in_review' || selected.status === 'needs_verification') && <>
        <h4>处理清单（逐项记录）</h4>
        <ul className="privacy-items">{selected.items.map(item => <li key={item.id}>
          <strong>{privacyItemKindLabels[item.kind]}</strong>
          {item.state === 'pending' ? <><span role="radiogroup" aria-label={`${privacyItemKindLabels[item.kind]}的处理方式`}><label className="check-label"><input type="radio" name={`${prefix}-${item.kind}-state`} checked={(itemForms[item.kind]?.state ?? 'done') === 'done'} onChange={() => setItemForms(forms => ({ ...forms, [item.kind]: { state: 'done', basis: '' } }))} />已完成</label><label className="check-label"><input type="radio" name={`${prefix}-${item.kind}-state`} checked={itemForms[item.kind]?.state === 'retained'} onChange={() => setItemForms(forms => ({ ...forms, [item.kind]: { state: 'retained', basis: '' } }))} />依法保留</label></span>
            {itemForms[item.kind]?.state === 'retained' && <label>保留依据<input required value={itemForms[item.kind]?.basis ?? ''} onChange={event => setItemForms(forms => ({ ...forms, [item.kind]: { state: 'retained', basis: event.target.value } }))} placeholder="类别与法律依据" /></label>}
            <button type="button" className="secondary" disabled={action.locked} onClick={() => {
              const form = itemForms[item.kind] ?? { state: 'done' as const, basis: '' };
              if (form.state === 'retained' && !form.basis.trim()) { setItemError('依法保留必须填写依据。'); return; }
              setItemError('');
              runView(`${schoolPath(membership.schoolId)}/privacy-requests/${encodeURIComponent(selected.id)}/items`, { expectedVersion: selected.version, kind: item.kind, state: form.state, ...(form.state === 'retained' ? { basis: form.basis.trim() } : {}) }, '记录清单项');
            }}>记录</button></> : <span>{item.state === 'done' ? '已完成' : `依法保留（${item.basis}）`}</span>}
        </li>)}</ul>
        {itemError && <p role="alert" className="form-error">{itemError}</p>}
        <label htmlFor={`${prefix}-verify-note`}>核实备注（转入需事实核实时必填）</label><textarea id={`${prefix}-verify-note`} rows={2} value={note} onChange={event => setNote(event.target.value)} />
        <div className="button-row">
          {selected.status === 'in_review' && <button type="button" className="secondary" disabled={action.locked || !note.trim()} onClick={() => runView(`${schoolPath(membership.schoolId)}/privacy-requests/${encodeURIComponent(selected.id)}/verification`, { expectedVersion: selected.version, note: note.trim() }, '转入需事实核实')}>转入需事实核实</button>}
          <button type="button" className="secondary" disabled={action.locked || pending.length > 0} title={pending.length ? '仍有待处理清单项，无法办结' : undefined} onClick={() => armed === 'fulfill' ? runView(`${schoolPath(membership.schoolId)}/privacy-requests/${encodeURIComponent(selected.id)}/fulfill`, { expectedVersion: selected.version }, '办结', () => setSelectedId('')) : setArmed('fulfill')}>办结</button>
        </div>
        {armed === 'fulfill' && <p className="info-strip" role="status">办结不可撤销：再点一次「办结」按钮确认；切换申请、取消或刷新页面都不会提交。</p>}
        <h4>拒绝（附书面理由与救济渠道）</h4>
        <label htmlFor={`${prefix}-reject-reason`}>拒绝理由</label><textarea id={`${prefix}-reject-reason`} rows={2} value={rejectReason} onChange={event => setRejectReason(event.target.value)} />
        <label htmlFor={`${prefix}-reject-remedy`}>救济渠道</label><input id={`${prefix}-reject-remedy`} value={rejectRemedy} onChange={event => setRejectRemedy(event.target.value)} />
        <div className="button-row"><button type="button" className="danger-quiet" disabled={action.locked || !rejectReason.trim() || !rejectRemedy.trim()} onClick={() => armed === 'reject' ? runView(`${schoolPath(membership.schoolId)}/privacy-requests/${encodeURIComponent(selected.id)}/reject`, { expectedVersion: selected.version, reason: rejectReason.trim(), remedy: rejectRemedy.trim() }, '拒绝申请', () => setSelectedId('')) : setArmed('reject')}>拒绝申请</button></div>
        {armed === 'reject' && <p className="info-strip" role="status">拒绝决定不可撤销：再点一次「拒绝申请」按钮确认；切换申请、取消或刷新页面都不会提交。</p>}
      </>}
      {(selected.status === 'fulfilled' || selected.status === 'rejected') && <p className="info-strip">本申请已办结或拒绝，无进一步操作。</p>}
    </form>}
    </Modal>
  </section>;
}

type ReportDecision = 'uphold' | 'dismiss' | 'resolve-uphold' | 'resolve-dismiss';

export function ContentReports({ session, membership, action, onUnauthorized, announce }: NoticesProps) {
  const reportField = useId();
  const [selectedId, setSelectedId] = useState('');
  const [note, setNote] = useState('');
  const [noteError, setNoteError] = useState('');
  const [armed, setArmed] = useState<ReportDecision | null>(null);
  const list = useResource<ContentReportList>(`${schoolPath(membership.schoolId)}/content-reports`, onUnauthorized);
  // 举报数据只有 noticeId，标题和学生名从教师自己的通知列表里取，不在这里造
  const notices = useResource<NotificationList>(`${schoolPath(membership.schoolId)}/notifications?limit=50`, onUnauthorized);
  useEffect(() => { const error = list.error ?? notices.error; if (error?.status === 403) onUnauthorized(); }, [list.error, notices.error, onUnauthorized]);
  const noticeOf = (noticeId: string) => notices.data?.items.find(item => item.id === noticeId);
  const selected = list.data?.items.find(item => item.id === selectedId) ?? null;
  const selectedNotice = selected ? noticeOf(selected.noticeId) : null;
  function reset() { setSelectedId(''); setNote(''); setNoteError(''); setArmed(null); }
  // 处置一律写书面说明，具体动作只由最后按下的按钮决定
  function decide(decision: ReportDecision) {
    if (!selected) return;
    if (!noticeOf(selected.noticeId)) { setNoteError('原始通知不可见，暂不能处置。'); return; }
    const noteText = note.trim();
    if (!noteText) { setNoteError('处置举报必须填写书面说明，不能只含空白。'); return; }
    setNoteError('');
    if (armed !== decision) { setArmed(decision); return; }
    setArmed(null);
    const base = `${schoolPath(membership.schoolId)}/content-reports/${encodeURIComponent(selected.id)}`;
    const body = decision === 'resolve-uphold' ? { expectedVersion: selected.version, decision: 'uphold', note: noteText }
      : decision === 'resolve-dismiss' ? { expectedVersion: selected.version, decision: 'dismiss', note: noteText }
      : { expectedVersion: selected.version, note: noteText };
    const suffix = decision === 'uphold' ? 'uphold' : decision === 'dismiss' ? 'dismiss' : 'resolve';
    const label = decision === 'uphold' ? '举报成立（屏蔽通知）' : decision === 'dismiss' ? '核实驳回举报' : decision === 'resolve-uphold' ? '二审维持屏蔽' : '二审驳回';
    const message = decision === 'uphold' ? '举报已成立。这则通知已对家长隐藏，教师仍可查看并标注“已屏蔽”；决定已书面留痕，通知原文未修改。'
      : decision === 'dismiss' ? '举报已核实驳回。驳回是记录在案的教师决定，不修改或删除通知内容。'
      : decision === 'resolve-uphold' ? '二审维持举报成立：该通知继续对家长隐藏，教师仍可查看内容与申诉记录。'
      : '二审已驳回申诉。若没有其他成立的举报，这则通知将对家长恢复可见；决定已留痕，通知原文未修改。';
    action.run<unknown>({ path: `${base}/${suffix}`, body, csrf: session.csrfToken, label, onSuccess: () => { reset(); announce(message); list.reload(); } });
  }
  return <section className="panel">
    <p className="info-strip">举报成立会隐藏该通知对家长的展示，教师仍可查看并标注“已屏蔽”；驳回、二审与维持决定均书面留痕，不修改通知原文。仅授权教师可处理。</p>
    {list.data && !!list.data.items.length && <div className="table-scroll" tabIndex={0} role="region" aria-label="内容举报处理列表"><table><caption>本校内容举报，按当前授权范围显示</caption><thead><tr><th scope="col">申请人</th><th scope="col">学生</th><th scope="col">通知标题</th><th scope="col">理由</th><th scope="col">状态</th><th scope="col">版本</th><th scope="col">操作</th></tr></thead><tbody>{list.data.items.map(row => {
      const notice = noticeOf(row.noticeId);
      const students = notice ? [...new Set(notice.recipients.map(item => item.studentName))].join('、') : '—';
      return <tr key={row.id}>
      <th scope="row">{row.reporterName ?? '已隐去姓名'}</th><td>{students}</td><td>{notice?.title ?? '—'}</td><td className="d3-text">{row.reason}</td>
      <td><span className={`badge ${row.status === 'dismissed' ? 'published' : row.status === 'upheld' ? 'withdrawn' : 'draft'}`}>{reportStatusNames[row.status]}</span>{row.handledByName && <small>{row.handledByName}</small>}</td>
      <td>{row.version}</td>
      <td>{!notice && (row.canHandle || row.canResolve) ? <><button type="button" className="secondary" disabled title="原始通知不可见，暂不能处置">{row.canHandle ? '打开处置表单' : '打开二审表单'}</button><small>原始通知不可见，暂不能处置</small></> : row.canHandle ? <button type="button" className="secondary" disabled={action.locked} onClick={() => { setSelectedId(row.id); setNote(''); setNoteError(''); setArmed(null); }}>打开处置表单</button> : row.canResolve ? <button type="button" className="secondary" disabled={action.locked} onClick={() => { setSelectedId(row.id); setNote(''); setNoteError(''); setArmed(null); }}>打开二审表单</button> : '无可用操作'}</td>
    </tr>;
    })}</tbody></table></div>}
    {list.data && !list.data.items.length && <div className="empty-state compact"><h3>暂无内容举报</h3><p>收到举报提交后会显示在这里。</p></div>}
    {list.loading && <p className="loading" role="status">正在加载内容举报…</p>}
    {list.error && <ErrorPanel error={list.error} retry={list.reload} />}
    {notices.loading && <p className="loading" role="status">正在加载通知标题…</p>}
    {notices.error && <ErrorPanel error={notices.error} retry={notices.reload} />}
    <Modal open={!!selected} title={selected ? `${selected.status === 'appealed' ? '二审申诉' : '处置举报'} · ${selected.reporterName ?? '举报人已隐去姓名'}` : '处置举报'} onClose={reset} size="large">
    {selected && <form className="confirmation" onSubmit={event => event.preventDefault()}>
      <p className="d3-text">举报理由：{selected.reason}</p>
      {selected.upholdNote && <p>成立说明：{selected.upholdNote}</p>}
      {selected.handleNote && <p>驳回说明：{selected.handleNote}</p>}
      {selected.appealNote && <p>申诉说明：{selected.appealNote}</p>}
      <dl className="notice-meta"><div><dt>状态</dt><dd>{reportStatusNames[selected.status]} · 版本 {selected.version}</dd></div></dl>
      {!selectedNotice && <p className="form-error" role="alert">原始通知不可见，暂不能处置。</p>}
      {(selected.canHandle || selected.canResolve) && <fieldset disabled={action.busy || !selectedNotice}>
        <label htmlFor={`${reportField}-note`}>核实说明（必填）</label>
        <textarea id={`${reportField}-note`} required rows={3} maxLength={500} value={note} onChange={event => { setNote(event.target.value); setNoteError(''); setArmed(null); }} placeholder="记录核实经过与结论依据" />
        {noteError && <p role="alert" className="form-error">{noteError}</p>}
        {selected.canHandle
          ? <div className="button-row"><button type="button" className="danger" disabled={action.locked} onClick={() => decide('uphold')}>确认举报成立（屏蔽通知）</button><button type="button" className="danger-quiet" disabled={action.locked} onClick={() => decide('dismiss')}>确认核实驳回</button><button type="button" className="secondary" onClick={reset}>取消</button></div>
          : <div className="button-row"><button type="button" className="danger" disabled={action.locked} onClick={() => decide('resolve-uphold')}>二审维持屏蔽</button><button type="button" className="danger-quiet" disabled={action.locked} onClick={() => decide('resolve-dismiss')}>二审驳回（恢复可见）</button><button type="button" className="secondary" onClick={reset}>取消</button></div>}
        {armed && <p className="info-strip" role="status">这是不可撤销的书面决定：再点一次同一按钮确认提交；换点其他按钮或取消不会提交。</p>}
      </fieldset>}
      {!selected.canHandle && !selected.canResolve && <p className="info-strip">本举报已处理完毕，结论与说明已留档。</p>}
    </form>}
    </Modal>
  </section>;
}
