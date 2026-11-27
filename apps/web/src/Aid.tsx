import { useId, useRef, useState } from 'react';
import type { AidApplicationList, AidApplicationView, AidCategory, AidChecklistState, AidStatus } from '../../../packages/contracts/src';
import { aidCategoryLabels, aidStatusLabels, aidSupportPolicy } from '../../../packages/contracts/src';
import type { NoticesProps } from './Notices';
import { Modal } from './Modal';
import { useResource } from './api';
import { dateTime, ErrorPanel, schoolPath } from './ui';

const statusTone: Record<AidStatus, string> = {
  submitted: 'draft', reviewing: 'draft', needs_supplement: 'draft',
  approved: 'published', declined: 'withdrawn', appealed: 'withdrawn',
};
const checklistStateLabels: Record<AidChecklistState, string> = { declared: '已声明', missing: '缺失' };
const categories = Object.keys(aidCategoryLabels) as AidCategory[];

type ChecklistRow = { id: string; item: string; state: AidChecklistState; note: string };
const blankRow = (): ChecklistRow => ({ id: crypto.randomUUID(), item: '', state: 'declared', note: '' });
type SupplementBody = { summary: string; details?: string; checklist: { item: string; state: AidChecklistState; note?: string }[] };

// 补正只重填原有摘要/详情/清单，不接受新附件
function SupplementForm({ application, disabled, onSubmit }: {
  application: AidApplicationView;
  disabled: boolean;
  onSubmit: (body: SupplementBody) => void;
}) {
  const prefix = useId();
  const [summary, setSummary] = useState(application.summary);
  const [details, setDetails] = useState(application.details ?? '');
  const [rows, setRows] = useState<ChecklistRow[]>(() => application.checklist.map(item => ({
    id: crypto.randomUUID(), item: item.item, state: item.state, note: item.note ?? '',
  })));
  const [error, setError] = useState('');
  function send() {
    const checklist = rows.map(row => ({ item: row.item.trim(), state: row.state, note: row.note.trim() }));
    if (!summary.trim()) { setError('请填写补正后的中性申请说明，不能只含空白。'); return; }
    if (checklist.some(row => !row.item)) { setError('材料项名称不能为空。'); return; }
    if (new Set(checklist.map(row => row.item)).size !== checklist.length) { setError('材料项不得重复。'); return; }
    setError('');
    onSubmit({
      summary: summary.trim(),
      ...(details.trim() ? { details: details.trim() } : {}),
      checklist: checklist.map(row => ({ item: row.item, state: row.state, ...(row.note ? { note: row.note } : {}) })),
    });
  }
  return <fieldset disabled={disabled}>
    <h4>补正材料并重新提交</h4>
    <p className="info-strip">提交后状态回到“审核中”，由处理教师继续决定；只更新需要的说明与材料项，仍不收附件。</p>
    <label htmlFor={`${prefix}-supplement-summary`}>补正后的申请说明（中性描述）</label>
    <textarea id={`${prefix}-supplement-summary`} rows={2} maxLength={aidSupportPolicy.maxSummaryLength} value={summary} onChange={event => { setSummary(event.target.value); setError(''); }} />
    <label htmlFor={`${prefix}-supplement-details`}>补正后的家庭隐私说明（可选，留空即清除）</label>
    <textarea id={`${prefix}-supplement-details`} rows={3} maxLength={aidSupportPolicy.maxDetailsLength} value={details} onChange={event => setDetails(event.target.value)} placeholder="仅申请人与处理教师可见；请勿填写真实姓名、联系方式等敏感信息" />
    <h4>材料清单（仅声明，不收附件）</h4>
    <ul className="privacy-items">{rows.map((row, index) => <li key={row.id}>
      <div className="form-grid">
        <div><label htmlFor={`${prefix}-supplement-item-${index}`}>补正材料项 {index + 1}</label><input id={`${prefix}-supplement-item-${index}`} required maxLength={aidSupportPolicy.maxItemLength} value={row.item} onChange={event => setRows(values => values.map(entry => entry.id === row.id ? { ...entry, item: event.target.value } : entry))} placeholder="例如：在读情况" /></div>
        <div><label htmlFor={`${prefix}-supplement-state-${index}`}>补正材料状态 {index + 1}</label><select id={`${prefix}-supplement-state-${index}`} value={row.state} onChange={event => setRows(values => values.map(entry => entry.id === row.id ? { ...entry, state: event.target.value as AidChecklistState } : entry))}><option value="declared">已声明（可提供）</option><option value="missing">缺失（需说明）</option></select></div>
      </div>
      <label htmlFor={`${prefix}-supplement-note-${index}`}>补正材料备注 {index + 1}（可选）</label>
      <input id={`${prefix}-supplement-note-${index}`} maxLength={aidSupportPolicy.maxItemNoteLength} value={row.note} onChange={event => setRows(values => values.map(entry => entry.id === row.id ? { ...entry, note: event.target.value } : entry))} placeholder="例如：已当面说明；不写真实敏感信息" />
      {rows.length > 1 && <button type="button" className="quiet" onClick={() => setRows(values => values.filter(entry => entry.id !== row.id))}>移除补正材料项 {index + 1}</button>}
    </li>)}</ul>
    {rows.length < aidSupportPolicy.maxChecklistItems && <button type="button" className="secondary" onClick={() => setRows(values => [...values, blankRow()])}>添加材料项</button>}
    {error && <p role="alert" className="form-error">{error}</p>}
    <div className="button-row"><button type="button" disabled={disabled} onClick={send}>提交补正材料</button></div>
  </fieldset>;
}

// 家庭困难描述属于家庭隐私，列表只带元数据，正文只渲染服务端确实返回的部分
export function Aid({ session, membership, context, action, onUnauthorized, announce }: NoticesProps) {
  const prefix = useId();
  const teacher = membership.capability === 'teacher';
  const base = `${schoolPath(membership.schoolId)}/aid-applications`;
  const [studentId, setStudentId] = useState('');
  const [category, setCategory] = useState<AidCategory>('meal');
  const [summary, setSummary] = useState('');
  const [details, setDetails] = useState('');
  const [rows, setRows] = useState<ChecklistRow[]>([blankRow()]);
  const [formError, setFormError] = useState('');
  const [formErrorField, setFormErrorField] = useState<'' | 'student' | 'summary' | 'item'>('');
  const studentRef = useRef<HTMLSelectElement>(null);
  const summaryRef = useRef<HTMLTextAreaElement>(null);
  const firstItemRef = useRef<HTMLInputElement>(null);
  const [submittedId, setSubmittedId] = useState('');
  const [selectedId, setSelectedId] = useState('');
  const [reviewNote, setReviewNote] = useState('');
  const [supplementNote, setSupplementNote] = useState('');
  const [decisionReason, setDecisionReason] = useState('');
  const [remedy, setRemedy] = useState('');
  const [appealReason, setAppealReason] = useState('');
  const [resolutionReason, setResolutionReason] = useState('');
  const [resolutionRemedy, setResolutionRemedy] = useState('');
  const list = useResource<AidApplicationList>(`${base}?limit=50`, onUnauthorized);
  const detail = useResource<AidApplicationView>(selectedId ? `${base}/${encodeURIComponent(selectedId)}` : null, onUnauthorized);
  const selected = detail.data;

  function clearProcessing() {
    setReviewNote(''); setSupplementNote(''); setDecisionReason(''); setRemedy(''); setAppealReason('');
    setResolutionReason(''); setResolutionRemedy('');
  }
  function openRow(id: string) {
    setSelectedId(id);
    clearProcessing();
  }
  function closeDetail() {
    setSelectedId('');
    clearProcessing();
  }
  function submit() {
    if (!studentId) { setFormErrorField('student'); setFormError('请选择需要申请支持的孩子。'); studentRef.current?.focus(); return; }
    if (!summary.trim()) { setFormErrorField('summary'); setFormError('请填写中性申请说明，不能只含空白。'); summaryRef.current?.focus(); return; }
    const checklist = rows.map(row => ({ item: row.item.trim(), state: row.state, note: row.note.trim() }));
    if (checklist.some(row => !row.item)) { setFormErrorField('item'); setFormError('材料项名称不能为空。'); firstItemRef.current?.focus(); return; }
    if (new Set(checklist.map(row => row.item)).size !== checklist.length) { setFormErrorField('item'); setFormError('材料项不得重复。'); firstItemRef.current?.focus(); return; }
    setFormError(''); setFormErrorField('');
    setSubmittedId('');
    action.run<{ id: string }>({ path: base, csrf: session.csrfToken, label: '提交资助申请',
      body: { studentId, category, summary: summary.trim(), ...(details.trim() ? { details: details.trim() } : {}),
        checklist: checklist.map(row => ({ item: row.item, state: row.state, ...(row.note ? { note: row.note } : {}) })) },
      onSuccess: response => {
        setSubmittedId(response.id);
        setSummary(''); setDetails(''); setRows([blankRow()]);
        list.reload();
      } });
  }
  function transition(path: string, body: unknown, label: string, message: string) {
    action.run<AidApplicationView>({ path, body, csrf: session.csrfToken, label,
      onSuccess: () => { clearProcessing(); detail.reload(); list.reload(); setSelectedId(''); announce(message); } });
  }
  const missing = selected?.checklist.some(item => item.state === 'missing') ?? false;
  // 申诉后 supplement_note 存的是申诉理由，标签随之切换
  const noteLabel = selected && (selected.status === 'appealed' || selected.appealResolvedAt) ? '申诉理由' : '补正要求';

  return <section className="panel">
    <div className="info-strip info-strip-stack">
      <p>仅登记声明的材料项，不收附件；不公示家庭隐私；仅申请人与处理教师可见详情；不替代真实资助流程。</p>
      <p>家庭困难说明与材料清单只用于校内审核，列表不会展示家庭情况；拒绝会附理由与救济渠道，结论可以申诉。</p>
    </div>

    {!teacher && <form className="confirmation" onSubmit={event => { event.preventDefault(); submit(); }}>
      <h3>提交资助申请</h3>
      <fieldset disabled={action.locked || !context.students.length}>
        <div className="form-grid">
          <div><label htmlFor={`${prefix}-student`}>关联孩子</label><select id={`${prefix}-student`} ref={studentRef} required value={studentId} onChange={event => setStudentId(event.target.value)} aria-invalid={formErrorField === 'student'}><option value="">请选择孩子</option>{context.students.map(student => <option key={student.id} value={student.id}>{student.name} · {student.className}</option>)}</select></div>
          <div><label htmlFor={`${prefix}-category`}>资助类别</label><select id={`${prefix}-category`} value={category} onChange={event => setCategory(event.target.value as AidCategory)}>{categories.map(value => <option key={value} value={value}>{aidCategoryLabels[value]}</option>)}</select></div>
        </div>
        <label htmlFor={`${prefix}-summary`}>申请说明（中性描述）</label>
        <textarea id={`${prefix}-summary`} ref={summaryRef} rows={2} required maxLength={aidSupportPolicy.maxSummaryLength} value={summary} onChange={event => { setSummary(event.target.value); setFormError(''); setFormErrorField(''); }} placeholder="只写需要的支持类型与用途，不写家庭隐私或孩子隐私" aria-invalid={formErrorField === 'summary'} aria-describedby={formErrorField === 'summary' ? `${prefix}-form-error` : undefined} />
        <small className="field-help">最多 {aidSupportPolicy.maxSummaryLength} 字，所有本校教师都可能看到这段中性说明。</small>
        <label htmlFor={`${prefix}-details`}>家庭隐私说明（可选）</label>
        <textarea id={`${prefix}-details`} rows={3} maxLength={aidSupportPolicy.maxDetailsLength} value={details} onChange={event => setDetails(event.target.value)} placeholder="仅申请人与处理教师可见；请勿填写真实姓名、联系方式等敏感信息" />
        <h4>材料清单（仅声明，不收附件）</h4>
        <ul className="privacy-items">{rows.map((row, index) => <li key={row.id}>
          <div className="form-grid">
            <div><label htmlFor={`${prefix}-item-${index}`}>材料项 {index + 1}</label><input id={`${prefix}-item-${index}`} ref={index === 0 ? firstItemRef : undefined} required maxLength={aidSupportPolicy.maxItemLength} value={row.item} onChange={event => setRows(values => values.map(entry => entry.id === row.id ? { ...entry, item: event.target.value } : entry))} placeholder="例如：在读情况" aria-invalid={index === 0 && formErrorField === 'item'} aria-describedby={index === 0 && formErrorField === 'item' ? `${prefix}-form-error` : undefined} /></div>
            <div><label htmlFor={`${prefix}-state-${index}`}>材料状态 {index + 1}</label><select id={`${prefix}-state-${index}`} value={row.state} onChange={event => setRows(values => values.map(entry => entry.id === row.id ? { ...entry, state: event.target.value as AidChecklistState } : entry))}><option value="declared">已声明（可提供）</option><option value="missing">缺失（需说明）</option></select></div>
          </div>
          <label htmlFor={`${prefix}-note-${index}`}>材料备注 {index + 1}（可选）</label>
          <input id={`${prefix}-note-${index}`} maxLength={aidSupportPolicy.maxItemNoteLength} value={row.note} onChange={event => setRows(values => values.map(entry => entry.id === row.id ? { ...entry, note: event.target.value } : entry))} placeholder="例如：已当面说明；不写真实敏感信息" />
          {rows.length > 1 && <button type="button" className="quiet" onClick={() => setRows(values => values.filter(entry => entry.id !== row.id))}>移除材料项 {index + 1}</button>}
        </li>)}</ul>
        {rows.length < aidSupportPolicy.maxChecklistItems && <button type="button" className="secondary" onClick={() => setRows(values => [...values, blankRow()])}>添加材料项</button>}
        {formError && <p id={`${prefix}-form-error`} role="alert" className="form-error">{formError}</p>}
        <div className="button-row"><button type="submit">提交资助申请</button><button type="button" className="secondary" onClick={() => { setStudentId(''); setCategory('meal'); setSummary(''); setDetails(''); setRows([blankRow()]); setFormError(''); setFormErrorField(''); }}>取消填写</button></div>
      </fieldset>
    </form>}
    {!teacher && !context.students.length && <p>当前没有有效关联孩子，无法提交申请。</p>}
    <div aria-live="polite">{submittedId && <div className="success-strip"><strong>资助申请已提交</strong><p>已进入处理流程；受理不等于已获得资助。</p></div>}</div>

    <div className="section-heading"><h3>{teacher ? '本校资助申请' : '我的申请与进度'}</h3></div>
    {list.data && !!list.data.items.length && <div className="table-scroll" tabIndex={0} role="region" aria-label={teacher ? '本校资助申请列表' : '我的资助申请列表'}><table>
      <caption>{teacher ? '列表只显示中性元数据；家庭隐私说明与材料细节只在申请详情中对申请人或处理教师展示' : '仅显示本人提交的申请；结论与救济渠道以最新处理状态为准'}</caption>
      <thead><tr><th scope="col">{teacher ? '申请人' : '申请'}</th><th scope="col">学生</th>{teacher && <th scope="col">类别</th>}<th scope="col">中性说明</th><th scope="col">状态</th><th scope="col">处理人</th><th scope="col">家庭说明</th><th scope="col">版本</th><th scope="col">操作</th></tr></thead>
      <tbody>{list.data.items.map(row => <tr key={row.id}>
        <th scope="row">{teacher ? row.applicantName : aidCategoryLabels[row.category]}</th>
        <td>{row.studentName}</td>
        {teacher && <td>{aidCategoryLabels[row.category]}</td>}
        <td className="d3-text">{row.summary}</td>
        <td><span className={`badge ${statusTone[row.status]}`}>{aidStatusLabels[row.status]}</span>{row.outcomeReason && <small>{row.outcomeReason}</small>}</td>
        <td>{row.handledByName ?? '待处理'}</td>
        <td>{row.hasDetails && teacher ? '含隐私说明（列表不展示）' : row.hasDetails ? '已填写（仅相关人可见）' : '未填写'}</td>
        <td>{row.version}</td>
        <td><button type="button" className="secondary" disabled={action.locked} onClick={() => openRow(row.id)}>{teacher && row.canProcess ? '打开处理表单' : '查看详情'}</button></td>
      </tr>)}</tbody></table></div>}
    {list.data && !list.data.items.length && <div className="empty-state compact"><h3>暂无资助申请</h3><p>{teacher ? '家长提交后会显示在这里，列表不含家庭隐私说明。' : '提交后会在此显示处理进度与结论。'}</p></div>}
    {list.loading && <p className="loading" role="status">正在加载资助申请…</p>}
    {list.error && <ErrorPanel error={list.error} retry={list.reload} />}

    <Modal open={!!selectedId} title={selected ? `申请详情 · ${aidCategoryLabels[selected.category]} · ${selected.studentName}` : '资助申请详情'} onClose={closeDetail} size="large">
    {detail.loading && <p className="loading" role="status">正在加载申请详情…</p>}
    {detail.error && <ErrorPanel error={detail.error} retry={detail.reload} />}
    {selected && <form className="confirmation" onSubmit={event => event.preventDefault()}>
      <dl className="notice-meta">
        <div><dt>申请人</dt><dd>{selected.applicantName}</dd></div>
        <div><dt>状态</dt><dd><span className={`badge ${statusTone[selected.status]}`}>{aidStatusLabels[selected.status]}</span> · 版本 {selected.version}</dd></div>
        <div><dt>提交时间</dt><dd>{dateTime(selected.createdAt)}</dd></div>
        <div><dt>处理人</dt><dd>{selected.handledByName ?? '尚未分配'}{selected.handledAt ? ` · ${dateTime(selected.handledAt)}` : ''}</dd></div>
      </dl>
      <p className="d3-text">中性说明：{selected.summary}</p>
      {selected.details ? <p className="d3-text">家庭隐私说明：{selected.details}</p>
        : selected.detailsVisible ? <p className="info-strip">本申请包含家庭隐私说明，仅申请人与处理教师可见，不在此展示。</p>
        : <p className="info-strip">申请人未填写家庭隐私说明。</p>}
      <h4>材料清单（仅声明项，不收附件）</h4>
      <ul className="privacy-items">{selected.checklist.map((item, index) => <li key={`${item.item}-${index}`}>{item.item}：{checklistStateLabels[item.state]}{item.note && <small>（{item.note}）</small>}</li>)}</ul>
      {selected.reviewNote && <p>复核备注：{selected.reviewNote}</p>}
      {selected.supplementNote && <p>{noteLabel}：{selected.supplementNote}</p>}
      {selected.outcomeReason && <p className="d3-text">结论说明：{selected.outcomeReason}</p>}
      {selected.remedyChannel && <p className="d3-text">救济渠道：{selected.remedyChannel}</p>}
      {selected.appealResolvedAt && <div className="info-strip">
        <p>申诉已于 {dateTime(selected.appealResolvedAt)} 复核：{selected.status === 'approved' ? '复核后通过' : '复核后维持原结论'}。</p>
        <p>复核结论已记录，本次申诉不能再次提交。</p>
      </div>}

      {!teacher && selected.status === 'needs_supplement' && <SupplementForm
        key={`${selected.id}-${selected.version}`}
        application={selected}
        disabled={action.locked}
        onSubmit={body => transition(`${base}/${encodeURIComponent(selected.id)}/supplement-response`,
          { expectedVersion: selected.version, ...body }, '提交补正材料', '补正材料已提交，状态回到审核中，请等待老师决定。')} />}

      {teacher && selected.canProcess && (selected.status === 'submitted' || selected.status === 'needs_supplement') && <fieldset disabled={action.locked}>
        <h4>{selected.status === 'submitted' ? '开始复核' : '重新开始复核'}</h4>
        <label htmlFor={`${prefix}-review-note`}>复核备注（可选）</label>
        <textarea id={`${prefix}-review-note`} rows={2} maxLength={aidSupportPolicy.maxNoteLength} value={reviewNote} onChange={event => setReviewNote(event.target.value)} />
        <div className="button-row"><button type="button" className="secondary" disabled={action.locked} onClick={() => transition(`${base}/${encodeURIComponent(selected.id)}/review`, { expectedVersion: selected.version, ...(reviewNote.trim() ? { note: reviewNote.trim() } : {}) }, '开始复核', '已开始复核；家庭隐私说明仅对处理教师可见。')}>{selected.status === 'submitted' ? '开始复核' : '重新开始复核'}</button></div>
      </fieldset>}
      {teacher && selected.canProcess && selected.status === 'reviewing' && <fieldset disabled={action.locked}>
        <h4>要求补正</h4>
        <label htmlFor={`${prefix}-supplement-note`}>补正要求（必填）</label>
        <textarea id={`${prefix}-supplement-note`} rows={2} maxLength={aidSupportPolicy.maxNoteLength} value={supplementNote} onChange={event => setSupplementNote(event.target.value)} placeholder="写清需要补充的材料项；不写家庭隐私细节" />
        <div className="button-row"><button type="button" className="secondary" disabled={action.locked || !supplementNote.trim()} onClick={() => transition(`${base}/${encodeURIComponent(selected.id)}/supplement`, { expectedVersion: selected.version, note: supplementNote.trim() }, '要求补正', '补正要求已提交，申请人可见。')}>要求补正</button></div>
      </fieldset>}
      {teacher && selected.canProcess && (selected.status === 'reviewing' || selected.status === 'needs_supplement') && <fieldset disabled={action.locked}>
        <h4>作出决定</h4>
        <p className="info-strip">批准要求材料清单没有缺失项；拒绝必须附理由与救济渠道。结论与救济渠道会展示给申请人。</p>
        {missing && <p className="info-strip">材料清单仍有缺失项，当前不能批准；可以先要求补正，或拒绝并写明理由。</p>}
        <label htmlFor={`${prefix}-decision-reason`}>决定理由（必填）</label>
        <textarea id={`${prefix}-decision-reason`} rows={2} maxLength={aidSupportPolicy.maxReasonLength} value={decisionReason} onChange={event => setDecisionReason(event.target.value)} />
        <label htmlFor={`${prefix}-remedy`}>救济渠道（拒绝时必填，批准时不填）</label>
        <input id={`${prefix}-remedy`} maxLength={aidSupportPolicy.maxRemedyLength} value={remedy} onChange={event => setRemedy(event.target.value)} placeholder="例如：向学校资助工作小组书面申请复核" />
        <div className="button-row">
          <button type="button" disabled={action.locked || missing || !decisionReason.trim()} title={missing ? '材料清单仍有缺失项，无法批准' : undefined} onClick={() => transition(`${base}/${encodeURIComponent(selected.id)}/decide`, { expectedVersion: selected.version, action: 'approve', reason: decisionReason.trim() }, '批准申请', '批准决定已提交，结论对申请人可见。')}>批准申请</button>
          <button type="button" className="danger-quiet" disabled={action.locked || !decisionReason.trim() || !remedy.trim()} onClick={() => transition(`${base}/${encodeURIComponent(selected.id)}/decide`, { expectedVersion: selected.version, action: 'decline', reason: decisionReason.trim(), remedy: remedy.trim() }, '拒绝申请', '拒绝决定已提交，理由与救济渠道对申请人可见。')}>拒绝申请</button>
        </div>
      </fieldset>}
      {teacher && selected.canProcess && selected.status === 'appealed' && <fieldset disabled={action.locked}>
        <h4>复核申诉</h4>
        <p className="info-strip">复核批准同样要求材料清单没有缺失项；驳回必须写明理由与救济渠道。复核后结论会覆盖原结果并展示给申请人，本次申诉不再重复开启。</p>
        {missing && <p className="info-strip">材料清单仍有缺失项，当前不能批准申诉；请驳回并写明理由与救济渠道。</p>}
        <label htmlFor={`${prefix}-resolution-reason`}>复核理由（必填）</label>
        <textarea id={`${prefix}-resolution-reason`} rows={2} maxLength={aidSupportPolicy.maxReasonLength} value={resolutionReason} onChange={event => setResolutionReason(event.target.value)} />
        <label htmlFor={`${prefix}-resolution-remedy`}>复核救济渠道（驳回时必填，批准时不填）</label>
        <input id={`${prefix}-resolution-remedy`} maxLength={aidSupportPolicy.maxRemedyLength} value={resolutionRemedy} onChange={event => setResolutionRemedy(event.target.value)} placeholder="例如：向学校资助工作小组书面申请再次复核" />
        <div className="button-row">
          <button type="button" disabled={action.locked || missing || !resolutionReason.trim()} title={missing ? '材料清单仍有缺失项，无法批准申诉' : undefined} onClick={() => transition(`${base}/${encodeURIComponent(selected.id)}/appeal-resolution`, { expectedVersion: selected.version, action: 'approve', reason: resolutionReason.trim() }, '批准申诉', '申诉已复核通过，结论对申请人可见。')}>批准申诉</button>
          <button type="button" className="danger-quiet" disabled={action.locked || !resolutionReason.trim() || !resolutionRemedy.trim()} onClick={() => transition(`${base}/${encodeURIComponent(selected.id)}/appeal-resolution`, { expectedVersion: selected.version, action: 'decline', reason: resolutionReason.trim(), remedy: resolutionRemedy.trim() }, '驳回申诉', '申诉已复核驳回，理由与救济渠道对申请人可见。')}>驳回申诉</button>
        </div>
      </fieldset>}
      {teacher && !selected.canProcess && (selected.status === 'appealed'
        ? <p className="info-strip">申诉等待处理教师复核；如你不是处理教师，可以查看记录但不能代为复核。</p>
        : selected.appealResolvedAt
        ? <p className="info-strip">本申请已形成结论，申诉已复核，无进一步处理操作。</p>
        : <p className="info-strip">本申请已形成结论，无进一步处理操作；申请人可以申诉。</p>)}

      {!teacher && !selected.appealResolvedAt && (selected.status === 'approved' || selected.status === 'declined') && <fieldset disabled={action.locked}>
        <h4>对结论提出申诉</h4>
        <p className="info-strip">申诉会附在申请记录中，状态变为“已申诉”，等待处理教师复核；本流程不替代真实资助流程。</p>
        <label htmlFor={`${prefix}-appeal-reason`}>申诉理由（必填）</label>
        <textarea id={`${prefix}-appeal-reason`} rows={2} maxLength={aidSupportPolicy.maxReasonLength} value={appealReason} onChange={event => setAppealReason(event.target.value)} />
        <div className="button-row"><button type="button" className="secondary" disabled={action.locked || !appealReason.trim()} onClick={() => transition(`${base}/${encodeURIComponent(selected.id)}/appeal`, { expectedVersion: selected.version, reason: appealReason.trim() }, '提交申诉', '申诉已提交，等待老师复核；复核结论会在记录中更新。')}>提交申诉</button></div>
      </fieldset>}
    </form>}
    </Modal>
  </section>;
}