import { useEffect, useId, useMemo, useState } from 'react';
import type { SchoolContext } from '../../../packages/contracts/src';
import { relationshipChangePolicy, workItemKindLabels, workItemVisibilityLabels,
  type RelationshipChangeList, type RelationshipChangePolicyView, type RelationshipChangePreview,
  type RelationshipChangeType, type RelationshipChangeView, type WorkItemKind, type WorkItemLinks,
  type WorkItemList, type WorkItemView, type WorkItemVisibility } from '../../../packages/contracts/src';
import { RequestError, useResource } from './api';
import type { NoticesProps } from './Notices';
import { ErrorPanel, Loading, schoolPath, useMobileDetailScroll } from './ui';
import { schoolDateTime, schoolInstant, schoolLocalInput } from './schoolTime';

type Props = NoticesProps & { onAccessChanged: (error: RequestError) => void; section: 'changes' | 'items' };
type Selection = string | null;

interface WorkItemLinkOption { id: string; title: string }
interface WorkItemLinkOptions {
  notices: WorkItemLinkOption[];
  leaveRequests: WorkItemLinkOption[];
  appointments: WorkItemLinkOption[];
  supportPlans: WorkItemLinkOption[];
}
type LinkKey = keyof WorkItemLinks;
type LinkOptionKey = keyof WorkItemLinkOptions;
const linkFields: { key: LinkKey; options: LinkOptionKey; label: string; noun: string }[] = [
  { key: 'noticeId', options: 'notices', label: '关联通知', noun: '通知' },
  { key: 'leaveRequestId', options: 'leaveRequests', label: '关联请假', noun: '请假申请' },
  { key: 'appointmentId', options: 'appointments', label: '关联预约', noun: '预约' },
  { key: 'supportPlanId', options: 'supportPlans', label: '关联支持计划', noun: '支持计划' },
];
const optionList = (options: WorkItemLinkOptions | null, key: LinkOptionKey) => options?.[key] ?? [];
const optionTitle = (options: WorkItemLinkOptions | null, key: LinkOptionKey, id: string) =>
  optionList(options, key).find(item => item.id === id)?.title;
const shortId = (id: string) => `编号 ${id.slice(0, 8)}`;
const emptyLinks = (): Record<LinkKey, string> => ({ noticeId: '', leaveRequestId: '', appointmentId: '', supportPlanId: '' });

const statusNames: Record<RelationshipChangeView['status'], string> = { pending: '待生效', effective: '已生效', cancelled: '已撤销' };
const badgeFor = (view: { status: RelationshipChangeView['status']; handoverStatus: RelationshipChangeView['handoverStatus'] }) =>
  view.status === 'effective' && view.handoverStatus === 'completed' ? 'published'
    : view.status === 'pending' || view.handoverStatus === 'blocked' ? 'draft'
      : view.status === 'cancelled' ? 'withdrawn' : '';
const typeLabel = (type: RelationshipChangeType) => relationshipChangePolicy.changeTypes.find(item => item.type === type)?.label ?? type;
const defaultRuleVersion = '校内事项规则 v1';
const kindOptions = Object.keys(workItemKindLabels) as WorkItemKind[];
const visibilityOptions = Object.keys(workItemVisibilityLabels) as WorkItemVisibility[];
const formComplete = (form: FormState): boolean => {
  switch (form.changeType) {
    case 'class_transfer': return !!form.studentId && !!form.targetClassId;
    case 'substitute_end': return !!form.subjectMemberId && !!form.sourceClassId;
    case 'guardianship_change': return !!form.subjectMemberId && !!form.studentId;
    case 'teacher_departure': return !!form.subjectMemberId;
  }
};

export function RelationshipChanges({ section, session, membership, context, action, onUnauthorized, onAccessChanged, announce }: Props) {
  const prefix = useId();
  const teacher = membership.capability === 'teacher';
  const [changeCursors, setChangeCursors] = useState<string[]>([]);
  const [itemCursors, setItemCursors] = useState<string[]>([]);
  const [selected, setSelected] = useState<Selection>(null);
  const [selectedItem, setSelectedItem] = useState<WorkItemView | null>(null);
  useMobileDetailScroll(section === 'changes' ? selected : selectedItem?.id ?? null);
  const [creating, setCreating] = useState(false);
  const [itemForm, setItemForm] = useState(false);
  const [formEpoch, setFormEpoch] = useState(0);
  const [previewQuery, setPreviewQuery] = useState<string | null>(null);
  const base = schoolPath(membership.schoolId);
  const changesEndpoint = `${base}/relationship-changes`;
  const itemsEndpoint = `${base}/work-items`;
  const changeCursor = changeCursors.at(-1), itemCursor = itemCursors.at(-1);
  const policy = useResource<RelationshipChangePolicyView>(teacher ? `${base}/relationship-change-policy` : null, onUnauthorized);
  const changes = useResource<RelationshipChangeList>(section === 'changes' ? `${changesEndpoint}?limit=20${changeCursor ? `&cursor=${encodeURIComponent(changeCursor)}` : ''}` : null, onUnauthorized);
  const change = useResource<RelationshipChangeView>(section === 'changes' && selected ? `${changesEndpoint}/${encodeURIComponent(selected)}` : null, onUnauthorized);
  const items = useResource<WorkItemList>(section === 'items' ? `${itemsEndpoint}?limit=20${itemCursor ? `&cursor=${encodeURIComponent(itemCursor)}` : ''}` : null, onUnauthorized);
  const preview = useResource<RelationshipChangePreview>(previewQuery ? `${base}/relationship-changes/preview?${previewQuery}` : null, onUnauthorized);
  const classes = useMemo(() => policy.data?.classes ?? [], [policy.data]);
  // 未关闭事项只列 open 的，关闭后从列表消失，但审计历史保留
  const openItems = useMemo(() => (items.data?.items ?? []).filter(item => item.state === 'open'), [items.data]);
  const readError = [changes.error, change.error, items.error, policy.error, preview.error].find(error => error && [403, 404].includes(error.status));
  useEffect(() => {
    if (!readError) return;
    setSelected(null); setSelectedItem(null); setCreating(false); setItemForm(false); setFormEpoch(value => value + 1);
    setPreviewQuery(null); announce(''); onAccessChanged(readError);
  }, [readError, onAccessChanged, announce]);
  function resetDetail() { setSelected(null); setSelectedItem(null); setCreating(false); setItemForm(false); setFormEpoch(value => value + 1); setPreviewQuery(null); announce(''); }
  function changed(message: string) {
    changes.reload(); items.reload(); change.reload(); policy.reload();
    setPreviewQuery(null); setFormEpoch(value => value + 1); announce(message);
  }
  const deniedWrite = action.error && [403, 404].includes(action.error.status);
  if (!teacher) return <section className="panel" aria-label="关系变更工作区"><p className="info-strip" role="note">关系变更与交接由授权教师处理；家长可在“关系与权限”查看当前关联。</p></section>;
  if (deniedWrite && !readError) return <section className="panel" aria-label="关系变更工作区"><p className="info-strip" role="alert">访问权限已变化，列表与表单已清空，请重新加载。</p></section>;
  return <section className="relationship-workspace panel" aria-label="关系变更工作区">
    <div className="info-strip info-strip-stack">
      <p>{relationshipChangePolicy.notice}</p>
      <p>所有时间按学校当地时间（北京时间）。从生效时刻起，旧关系不再授予新访问；未关闭事项在生效时转给已指派的有效临时接管人。</p>
    </div>
    <div className="notice-layout">
      <section className="notice-list" aria-label={section === 'changes' ? '变更清单列表' : '未关闭事项列表'} aria-busy={changes.loading || items.loading}>
        <div className="list-header"><div className="list-header-row"><span className="eyebrow">{section === 'changes' ? '关系变更' : '事项'}</span>{section === 'changes' && teacher && <button type="button" disabled={action.locked || !policy.data} onClick={() => { resetDetail(); setCreating(true); }}>创建变更申请</button>}{section === 'items' && teacher && <button type="button" disabled={action.locked} onClick={() => { resetDetail(); setItemForm(true); }}>登记未关闭事项</button>}</div><small>每页最多 20 条，列表按当前授权范围分页；当前页不代表全部记录。</small></div>
        {(changes.loading || items.loading) && <Loading />}
        {changes.error && <ErrorPanel error={changes.error} retry={changes.reload} />}
        {items.error && <ErrorPanel error={items.error} retry={items.reload} />}
        {section === 'changes' && changes.data && <>
          {!changes.data.items.length && <div className="empty-state compact"><h3>当前页暂无可见变更</h3><p>可以创建转班、代课结束、监护关系变化或离职变更申请。</p></div>}
          <div className="notice-items">{changes.data.items.map(item => <button type="button" key={item.id} className={`notice-item ${selected === item.id ? 'selected' : ''}`} aria-current={selected === item.id ? 'true' : undefined} disabled={action.locked} onClick={() => { setCreating(false); setPreviewQuery(null); setSelected(item.id); }}>
            <span className="item-tags"><span className={`badge ${badgeFor(item)}`}>{statusNames[item.status]}</span><span className="badge">{relationshipChangePolicy.handoverStatusLabels[item.handoverStatus]}</span></span>
            <strong>{typeLabel(item.changeType)}</strong>
            <span>{item.subjectMemberName ?? item.studentName ?? '—'}{item.sourceClassName ? ` · ${item.sourceClassName}` : ''}{item.targetClassName ? ` → ${item.targetClassName}` : ''}</span>
            <small>生效时间 {schoolDateTime(item.effectiveAt)} · 版本 {item.version}</small>
          </button>)}</div>
          <ListPager cursors={changeCursors} nextCursor={changes.data.nextCursor} locked={action.locked} change={value => { setChangeCursors(value); setSelected(null); }} />
        </>}
        {section === 'items' && items.data && <>
          {!openItems.length && <div className="empty-state compact"><h3>当前页暂无未关闭事项</h3><p>已关闭事项不会出现在此列表；不代表其他教师的事项情况。</p></div>}
          <div className="notice-items">{openItems.map(item => <button type="button" key={item.id} className={`notice-item ${selectedItem?.id === item.id ? 'selected' : ''}`}
            aria-current={selectedItem?.id === item.id ? 'true' : undefined} aria-label={`事项：${item.title}`} disabled={action.locked}
            onClick={() => { setItemForm(false); setSelectedItem(item); }}>
            <span className="item-tags"><span className="badge published">未关闭</span><span className="badge">{workItemKindLabels[item.kind]}</span>{item.canManage && <span className="badge">可管理</span>}</span>
            <strong>{item.title}</strong>
            <span>{item.className} · 负责人 {item.ownerName}</span>
            <small>下一步：{item.nextAction}{item.dueAt ? ` · 到期 ${schoolDateTime(item.dueAt)}` : ''} · 版本 {item.version}</small>
            <small>{workItemVisibilityLabels[item.visibility]} · 规则版本 {item.ruleVersion} · 证据引用：{item.evidenceRef ?? '未填写'}</small>
          </button>)}</div>
          <ListPager cursors={itemCursors} nextCursor={items.data.nextCursor} locked={action.locked} change={value => { setItemCursors(value); setSelectedItem(null); }} />
        </>}
      </section>
      <section className="detail-panel" aria-label="关系变更详情工作区">
        {section === 'changes' && !creating && selected && <>
          <div className="detail-toolbar"><span className="eyebrow">变更 · 当前版本</span><button type="button" className="quiet" disabled={action.locked || change.loading} onClick={() => { change.reload(); setPreviewQuery(null); }}>刷新详情</button></div>
          {change.loading && <Loading />}
          {change.error && <ErrorPanel error={change.error} retry={change.reload} />}
          {change.data && <ChangeDetail key={`${change.data.id}:${change.data.version}:${formEpoch}`} view={change.data} members={policy.data?.members ?? []}
            locked={action.locked} submit={(suffix, body, label, message) => action.run<RelationshipChangeView>({
              path: `${changesEndpoint}/${encodeURIComponent(change.data!.id)}/${suffix}`, body, csrf: session.csrfToken, label, onSuccess: () => changed(message),
            })} />}
        </>}
        {section === 'changes' && creating && teacher && policy.data && <ChangeForm key={`create:${formEpoch}`} prefix={prefix} context={context} policy={policy.data}
          locked={action.locked} preview={preview} onPreview={setPreviewQuery} onCancel={() => { setCreating(false); setPreviewQuery(null); }}
          onSubmit={body => action.run<RelationshipChangeView>({ path: changesEndpoint, body, csrf: session.csrfToken, label: '提交变更申请',
            onSuccess: result => { setChangeCursors([]); setSelected(result.id); setCreating(false); changed('已创建变更申请。生效时刻起旧关系不再授予新访问；交接结果以最新状态为准。'); } })} />}
        {section === 'changes' && !creating && !selected && <div className="empty-state detail-empty"><h2>选择变更，核对交接</h2><p>生效前可以撤销或指派临时接管人；生效后由接管人本人确认完成交接。所有提交以当前版本为准。</p></div>}
        {section === 'items' && (itemForm ? <WorkItemForm key={`item:${formEpoch}`} prefix={prefix} context={context} classIds={membership.classIds} locked={action.locked}
          base={base} members={policy.data?.members ?? []} onUnauthorized={onUnauthorized}
          onCancel={() => { setItemForm(false); setSelectedItem(null); }} onSubmit={body => action.run<WorkItemView>({ path: itemsEndpoint, body, csrf: session.csrfToken, label: '登记未关闭事项',
            onSuccess: () => { setItemCursors([]); setItemForm(false); changed('已登记事项。事项始终有负责人，交接由关系变更流程处理。'); } })} />
          : selectedItem ? <WorkItemDetail key={`${selectedItem.id}:${selectedItem.version}`} view={selectedItem} locked={action.locked}
            base={base} members={policy.data?.members ?? []} onUnauthorized={onUnauthorized}
            onBack={() => setSelectedItem(null)}
            onSubmit={body => action.run<WorkItemView>({ path: `${itemsEndpoint}/${encodeURIComponent(selectedItem.id)}/update`, body,
              csrf: session.csrfToken, label: '保存事项修改', onSuccess: result => { setSelectedItem(result); changed('已保存事项修改，版本已更新。'); } })}
            onClose={body => action.run<WorkItemView>({ path: `${itemsEndpoint}/${encodeURIComponent(selectedItem.id)}/close`, body,
              csrf: session.csrfToken, label: '关闭事项', onSuccess: () => { setItemCursors([]); setSelectedItem(null); changed('已关闭事项。已关闭事项从“未关闭事项”列表移除，版本与审计记录保留。'); } })} />
          : <div className="empty-state detail-empty"><h2>事项始终有负责人</h2><p>选择左侧未关闭事项查看详情；负责人或登记人可修改下一步并在核对后关闭。关闭后事项从列表移除，历史版本与审计记录保留。</p></div>)}
      </section>
    </div>
  </section>;
}

function ListPager({ cursors, nextCursor, locked, change }: { cursors: string[]; nextCursor: string | null; locked: boolean; change: (value: string[]) => void }) {
  return <nav className="pagination" aria-label="分页"><button type="button" className="quiet" disabled={locked || !cursors.length} onClick={() => change(cursors.slice(0, -1))}>上一页</button><span>第 {cursors.length + 1} 页</span><button type="button" className="quiet" disabled={locked || !nextCursor} onClick={() => { if (nextCursor) change([...cursors, nextCursor]); }}>下一页</button></nav>;
}

function ChangeDetail({ view, members, locked, submit }: { view: RelationshipChangeView; members: { id: string; displayName: string }[];
  locked: boolean; submit: (suffix: string, body: unknown, label: string, message: string) => void }) {
  const prefix = useId();
  const [memberId, setMemberId] = useState('');
  const [note, setNote] = useState('');
  const [localError, setLocalError] = useState('');
  return <div>
    <div className="heading-actions"><h2>{typeLabel(view.changeType)} · {statusNames[view.status]}</h2>
      {(view.canApply || view.canCancel) && <div className="button-row">
        {view.canApply && <button type="button" disabled={locked} onClick={() => submit('apply', { expectedVersion: view.version }, '生效变更', '已生效变更。旧关系的新授权判定自此拒绝；交接结果以最新状态为准。')}>生效变更</button>}
        {view.canCancel && <button type="button" className="danger-quiet" disabled={locked} onClick={() => submit('cancel', { expectedVersion: view.version }, '撤销变更', '已撤销变更，业务关系未变化。')}>撤销变更</button>}
      </div>}
    </div>
    <dl className="notice-meta">
      <div><dt>状态</dt><dd><span className={`badge ${badgeFor(view)}`}>{statusNames[view.status]}</span></dd></div>
      <div><dt>交接状态</dt><dd><span className="badge">{relationshipChangePolicy.handoverStatusLabels[view.handoverStatus]}</span></dd></div>
      <div><dt>{view.changeType === 'class_transfer' ? '学生' : '变更主体'}</dt><dd>{view.subjectMemberName ?? view.studentName ?? '—'}</dd></div>
      <div><dt>班级</dt><dd>{[view.sourceClassName, view.targetClassName].filter(Boolean).join(' → ') || '—'}</dd></div>
      <div><dt>生效时间</dt><dd>{schoolDateTime(view.effectiveAt)}</dd></div>
      <div><dt>变更依据</dt><dd>{view.basis}</dd></div>
      <div><dt>申请人</dt><dd>{view.createdByName}</dd></div>
      <div><dt>当前版本</dt><dd>{view.version}{view.transferredItems > 0 ? ` · 已交接事项 ${view.transferredItems}` : ''}</dd></div>
      {view.handoverMemberName && <div><dt>临时接管人</dt><dd>{view.handoverMemberName}</dd></div>}
      {view.handoverCompletedAt && <div><dt>交接完成时间</dt><dd>{schoolDateTime(view.handoverCompletedAt)}</dd></div>}
      {view.handoverNote && <div><dt>交接说明</dt><dd>{view.handoverNote}</dd></div>}
    </dl>
    {view.handoverStatus === 'blocked' && <p className="info-strip" role="alert">交接阻塞：名下仍有未关闭事项且没有接管人。事项仍归原负责人；指派接管人后完成交接。</p>}
    {view.canAssignHandover && <form className="confirmation" onSubmit={event => {
      event.preventDefault();
      if (!memberId) { setLocalError('请选择临时接管人，接管人必须是当前有效教师。'); return; }
      setLocalError('');
      submit('handover-assign', { expectedVersion: view.version, memberId }, '指派临时接管人', '已指派临时接管人；生效后未关闭事项将转给接管人。');
    }}>
      <h3>指派临时接管人</h3><p>接管人在生效时接收主体名下{view.changeType === 'substitute_end' ? '该班级' : ''}未关闭事项，并须本人确认完成正式交接；接管人不能是变更主体。</p>
      <fieldset disabled={locked}><label htmlFor={`${prefix}-handover-member`}>临时接管人</label>
        <select id={`${prefix}-handover-member`} required value={memberId} onChange={event => setMemberId(event.target.value)}>
          <option value="">请选择当前有效教师</option>
          {members.map(member => <option key={member.id} value={member.id}>{member.displayName}</option>)}
        </select>
        {localError && <p className="form-error" role="alert">{localError}</p>}
        <div className="button-row"><button type="submit" disabled={locked}>确认指派</button></div>
      </fieldset>
    </form>}
    {view.canCompleteHandover && <form className="confirmation" onSubmit={event => {
      event.preventDefault();
      submit('handover-complete', { expectedVersion: view.version, note: note.trim() }, '确认完成交接', '已记录正式交接完成。新任负责人只按当前职责访问相关事项，不继承历史隐私档案。');
    }}>
      <h3>完成正式交接</h3><p>由接管人本人确认。可填写必要的交接说明；不在此粘贴学生隐私正文。</p>
      <fieldset disabled={locked}><label htmlFor={`${prefix}-handover-note`}>交接说明（可选）</label>
        <textarea id={`${prefix}-handover-note`} rows={2} maxLength={500} value={note} onChange={event => setNote(event.target.value)} placeholder="仅填写交接说明" />
        <div className="button-row"><button type="submit" disabled={locked}>确认完成交接</button></div>
      </fieldset>
    </form>}
    {!view.canApply && !view.canCancel && !view.canAssignHandover && !view.canCompleteHandover && <p className="info-strip">当前状态下没有可执行的操作。</p>}
  </div>;
}

interface FormState {
  changeType: RelationshipChangeType;
  subjectMemberId: string;
  studentId: string;
  sourceClassId: string;
  targetClassId: string;
  effectiveAt: string;
  basis: string;
}

function ChangeForm({ prefix, context, policy, locked, preview, onPreview, onCancel, onSubmit }: {
  prefix: string; context: SchoolContext; policy: RelationshipChangePolicyView; locked: boolean;
  preview: ReturnType<typeof useResource<RelationshipChangePreview>>; onPreview: (query: string | null) => void;
  onCancel: () => void; onSubmit: (body: Record<string, unknown>) => void;
}) {
  const [form, setForm] = useState<FormState>({ changeType: 'teacher_departure', subjectMemberId: '', studentId: '', sourceClassId: '', targetClassId: '', effectiveAt: '', basis: '' });
  const [localError, setLocalError] = useState('');
  const set = (key: keyof FormState) => (event: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => {
    setForm(current => ({ ...current, [key]: event.target.value }));
    onPreview(null);
  };
  const instant = schoolInstant(form.effectiveAt);
  const changeTypeMeta = policy.changeTypes.find(item => item.type === form.changeType);
  const query = useMemo(() => {
    const params = new URLSearchParams({ changeType: form.changeType });
    if (form.subjectMemberId) params.set('subjectMemberId', form.subjectMemberId);
    if (form.studentId) params.set('studentId', form.studentId);
    if (form.sourceClassId) params.set('sourceClassId', form.sourceClassId);
    if (form.targetClassId) params.set('targetClassId', form.targetClassId);
    return params.toString();
  }, [form.changeType, form.subjectMemberId, form.studentId, form.sourceClassId, form.targetClassId]);
  const readyToPreview = !!(instant && form.basis.trim()) && formComplete(form);
  const readyToSubmit = readyToPreview && !!preview.data && preview.data.changeType === form.changeType;
  const body = () => ({
    changeType: form.changeType,
    expectedVersion: preview.data!.targetVersion,
    effectiveAt: instant,
    basis: form.basis.trim(),
    ...(form.subjectMemberId ? { subjectMemberId: form.subjectMemberId } : {}),
    ...(form.studentId ? { studentId: form.studentId } : {}),
    ...(form.sourceClassId ? { sourceClassId: form.sourceClassId } : {}),
    ...(form.targetClassId ? { targetClassId: form.targetClassId } : {}),
  });
  return <div>
    <div className="detail-toolbar"><span className="eyebrow">创建变更申请</span><button type="button" className="quiet" disabled={locked} onClick={onCancel}>返回清单</button></div>
    <form className="notice-form" aria-label="创建关系变更" onSubmit={event => {
      event.preventDefault();
      if (!instant) { setLocalError('请填写学校当地时间（北京时间）内的有效生效时间。'); return; }
      if (!readyToSubmit) { setLocalError('请先查询影响预览，再以预览返回的关系版本提交。'); return; }
      setLocalError('');
      onSubmit(body());
    }}>
      <fieldset disabled={locked}>
        <label htmlFor={`${prefix}-type`}>变更类型</label>
        <select id={`${prefix}-type`} value={form.changeType} onChange={set('changeType')}>
          {policy.changeTypes.map(item => <option key={item.type} value={item.type}>{item.label}</option>)}
        </select>
        <div className="form-grid">
          {(form.changeType === 'substitute_end' || form.changeType === 'teacher_departure') && <div>
            <label htmlFor={`${prefix}-subject`}>变更主体教师</label>
            <select id={`${prefix}-subject`} required value={form.subjectMemberId} onChange={set('subjectMemberId')}>
              <option value="">请选择教师（不能是本人）</option>
              {policy.members.map(member => <option key={member.id} value={member.id}>{member.displayName}</option>)}
            </select>
          </div>}
          {form.changeType === 'guardianship_change' && <div>
            <label htmlFor={`${prefix}-link`}>监护关系</label>
            <select id={`${prefix}-link`} required value={form.subjectMemberId && form.studentId ? `${form.subjectMemberId}|${form.studentId}` : ''} onChange={event => {
              const [guardian, student] = event.target.value.split('|');
              setForm(current => ({ ...current, subjectMemberId: guardian ?? '', studentId: student ?? '' }));
              onPreview(null);
            }}>
              <option value="">请选择当前有效监护关系</option>
              {policy.guardianships.map(link => <option key={`${link.guardianId}|${link.studentId}`} value={`${link.guardianId}|${link.studentId}`}>{link.guardianName} · {link.studentName}</option>)}
            </select>
          </div>}
          {form.changeType === 'class_transfer' && <div>
            <label htmlFor={`${prefix}-student`}>转班学生</label>
            <select id={`${prefix}-student`} required value={form.studentId} onChange={set('studentId')}>
              <option value="">请选择当前授权班级内的学生</option>
              {context.students.map(student => <option key={student.id} value={student.id}>{student.name} · {student.className}</option>)}
            </select>
          </div>}
          {form.changeType === 'substitute_end' && <div>
            <label htmlFor={`${prefix}-source`}>结束代课的班级</label>
            <select id={`${prefix}-source`} required value={form.sourceClassId} onChange={set('sourceClassId')}>
              <option value="">请选择班级</option>
              {policy.classes.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
            </select>
          </div>}
          {form.changeType === 'class_transfer' && <div>
            <label htmlFor={`${prefix}-target`}>转入班级</label>
            <select id={`${prefix}-target`} required value={form.targetClassId} onChange={set('targetClassId')}>
              <option value="">请选择转入班级</option>
              {policy.classes.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
            </select>
          </div>}
          <div>
            <label htmlFor={`${prefix}-effective`}>生效时间（北京时间）</label>
            <input id={`${prefix}-effective`} type="datetime-local" required value={form.effectiveAt} onChange={set('effectiveAt')} />
            <small className="field-help">生效时刻起旧关系不再授予新访问；可先填未来时间，再在到期后生效。</small>
          </div>
        </div>
        <label htmlFor={`${prefix}-basis`}>变更依据</label>
        <textarea id={`${prefix}-basis`} rows={3} maxLength={policy.maxBasisLength} required value={form.basis} onChange={set('basis')} placeholder="仅填写校内已审核的事实依据，不输入真实敏感信息" />
        <small className="field-help">{changeTypeMeta?.label}变更须有合法、可核对的依据；系统会按当前有效关系重新校验，不信任页面提交的身份。</small>
        <div className="button-row">
          <button type="button" className="secondary" disabled={locked || !readyToPreview} onClick={() => { setLocalError(''); onPreview(query); }}>查询影响预览</button>
          <button type="submit" disabled={locked || !readyToSubmit}>提交变更申请</button>
          <button type="button" className="secondary" disabled={locked} onClick={onCancel}>取消</button>
        </div>
        {!readyToPreview && <p className="field-help">填写完整后先查询影响预览；预览返回受影响班级、未关闭事项与参与范围统计，不包含通知或案件正文。</p>}
        {localError && <p className="form-error" role="alert">{localError}</p>}
        {preview.loading && <Loading text="正在计算影响预览…" />}
        {preview.error && <ErrorPanel error={preview.error} retry={() => onPreview(query)} />}
        {preview.data && <div className="relationship-preview" role="region" aria-label="变更影响预览">
          <h3>影响预览（基于关系版本 {preview.data.targetVersion}）</h3>
          <p className="field-help">{preview.data.note}</p>
          <div className="table-scroll" tabIndex={0} role="region" aria-label="受影响班级表，可横向滚动"><table>
            <caption>受影响班级及其当前统计，不含通知正文</caption>
            <thead><tr><th scope="col">班级</th><th scope="col">已发布通知</th><th scope="col">未关闭事项</th></tr></thead>
            <tbody>{preview.data.affectedClasses.map(item => <tr key={item.classId}><th scope="row">{item.className}</th><td>{item.publishedNotices}</td><td>{item.openWorkItems}</td></tr>)}</tbody>
          </table></div>
          <dl className="notice-meta">{preview.data.participationScope.map(item => <div key={item.label}><dt>{item.label}</dt><dd>{item.count}</dd></div>)}</dl>
          {preview.data.subjectOpenWorkItems.length > 0 && <>
            <h4>主体名下未关闭事项（标题）</h4>
            <ul className="relationship-items">{preview.data.subjectOpenWorkItems.map(item => <li key={item.id}>{item.title}{item.dueAt ? ` · 到期 ${schoolDateTime(item.dueAt)}` : ''}</li>)}</ul>
            <p className="field-help">生效时这些事项将转给已指派的有效临时接管人；未指派则显示交接阻塞，不会无主。</p>
          </>}
        </div>}
      </fieldset>
    </form>
  </div>;
}

function WorkItemForm({ prefix, context, classIds, locked, base, members, onUnauthorized, onCancel, onSubmit }: {
  prefix: string; context: SchoolContext; classIds: string[]; locked: boolean; base: string;
  members: { id: string; displayName: string }[]; onUnauthorized: () => void;
  onCancel: () => void; onSubmit: (body: Record<string, unknown>) => void;
}) {
  const [title, setTitle] = useState('');
  const [classId, setClassId] = useState('');
  const [studentId, setStudentId] = useState('');
  const [nextAction, setNextAction] = useState('');
  const [dueAt, setDueAt] = useState('');
  const [kind, setKind] = useState<WorkItemKind>('general');
  const [visibility, setVisibility] = useState<WorkItemVisibility>('class_staff');
  const [ruleVersion, setRuleVersion] = useState(defaultRuleVersion);
  const [evidenceRef, setEvidenceRef] = useState('');
  const [participantIds, setParticipantIds] = useState<string[]>([]);
  const [links, setLinks] = useState<Record<LinkKey, string>>(emptyLinks);
  const [localError, setLocalError] = useState('');
  const classes = context.classes.filter(item => classIds.includes(item.id));
  const students = context.students.filter(item => item.classId === classId);
  const dueInstant = dueAt ? schoolInstant(dueAt) : null;
  const options = useResource<WorkItemLinkOptions>(classId
    ? `${base}/work-item-link-options?classId=${encodeURIComponent(classId)}` : null, onUnauthorized);
  const setLink = (key: LinkKey) => (event: React.ChangeEvent<HTMLSelectElement>) => {
    setLinks(current => ({ ...current, [key]: event.target.value })); setLocalError('');
  };
  return <div>
    <div className="detail-toolbar"><span className="eyebrow">登记未关闭事项</span><button type="button" className="quiet" disabled={locked} onClick={onCancel}>返回列表</button></div>
    <form className="notice-form" aria-label="登记未关闭事项" onSubmit={event => {
      event.preventDefault();
      if (dueAt && !dueInstant) { setLocalError('到期时间必须是学校当地时间（北京时间）内的有效时间。'); return; }
      if (!ruleVersion.trim()) { setLocalError('请填写规则版本，最多 60 个字。'); return; }
      if (participantIds.length > 10) { setLocalError('参与人最多 10 人，请减少后再提交。'); return; }
      setLocalError('');
      onSubmit({ title: title.trim(), classId, nextAction: nextAction.trim(), kind, visibility, ruleVersion: ruleVersion.trim(),
        ...(evidenceRef.trim() ? { evidenceRef: evidenceRef.trim() } : {}),
        ...(dueInstant ? { dueAt: dueInstant } : {}), ...(studentId ? { studentId } : {}),
        ...(participantIds.length ? { participantIds } : {}),
        ...Object.fromEntries(linkFields.filter(field => links[field.key]).map(field => [field.key, links[field.key]])) });
    }}>
      <fieldset disabled={locked}>
        <label htmlFor={`${prefix}-item-class`}>所属班级</label>
        <select id={`${prefix}-item-class`} required value={classId} onChange={event => {
          setClassId(event.target.value); setStudentId(''); setLinks(emptyLinks()); setLocalError('');
        }}>
          <option value="">请选择本人任教班级</option>
          {classes.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
        {!classes.length && <p className="info-strip">当前没有可登记事项的任教班级。</p>}
        <div className="form-grid">
          <div>
            <label htmlFor={`${prefix}-item-kind`}>事项类型</label>
            <select id={`${prefix}-item-kind`} value={kind} onChange={event => setKind(event.target.value as WorkItemKind)}>
              {kindOptions.map(value => <option key={value} value={value}>{workItemKindLabels[value]}</option>)}
            </select>
          </div>
          <div>
            <label htmlFor={`${prefix}-item-visibility`}>可见范围</label>
            <select id={`${prefix}-item-visibility`} value={visibility} onChange={event => setVisibility(event.target.value as WorkItemVisibility)}>
              {visibilityOptions.map(value => <option key={value} value={value}>{workItemVisibilityLabels[value]}</option>)}
            </select>
            <small className="field-help">仅负责人与本登记人可见的事项，本班其他教师看不到。</small>
          </div>
        </div>
        <label htmlFor={`${prefix}-item-title`}>事项标题</label>
        <input id={`${prefix}-item-title`} required maxLength={relationshipChangePolicy.maxTitleLength} value={title} onChange={event => setTitle(event.target.value)} placeholder="填写事项标题" />
        <label htmlFor={`${prefix}-item-action`}>下一步</label>
        <input id={`${prefix}-item-action`} required maxLength={relationshipChangePolicy.maxNextActionLength} value={nextAction} onChange={event => setNextAction(event.target.value)} placeholder="明确谁下一步做什么" />
        <label htmlFor={`${prefix}-item-due`}>到期时间（可选，北京时间）</label>
        <input id={`${prefix}-item-due`} type="datetime-local" value={dueAt} onChange={event => setDueAt(event.target.value)} />
        <label htmlFor={`${prefix}-item-student`}>关联学生（可选）</label>
        <select id={`${prefix}-item-student`} value={studentId} onChange={event => setStudentId(event.target.value)} disabled={!classId}>
          <option value="">不关联具体学生</option>
          {students.map(student => <option key={student.id} value={student.id}>{student.name}</option>)}
        </select>
        <label htmlFor={`${prefix}-item-participants`}>参与人（可选，最多 10 人）</label>
        <select id={`${prefix}-item-participants`} multiple size={Math.min(5, Math.max(2, members.length))} value={participantIds}
          disabled={!members.length} onChange={event => {
            const picked = Array.from(event.target.selectedOptions, option => option.value);
            if (picked.length > 10) { setLocalError('参与人最多 10 人，请减少选择后再保存。'); return; }
            setParticipantIds(picked); setLocalError('');
          }}>
          {members.map(member => <option key={member.id} value={member.id}>{member.displayName}</option>)}
        </select>
        <small className="field-help">按住 Ctrl 或 Command 可多选，已选 {participantIds.length}/10 人。参与人只用于协作记录，不改变事项可见范围。{!members.length ? '暂无可选教师。' : ''}</small>
        <div className="form-grid">
          {linkFields.map(field => {
            const list = optionList(options.data, field.options);
            return <div key={field.key}>
              <label htmlFor={`${prefix}-item-${field.key}`}>{field.label}（可选）</label>
              <select id={`${prefix}-item-${field.key}`} value={links[field.key]} onChange={setLink(field.key)}
                disabled={!classId || !list.length}>
                <option value="">{list.length ? `不关联${field.noun}` : `暂无可关联${field.noun}`}</option>
                {list.map(option => <option key={option.id} value={option.id}>{option.title}</option>)}
              </select>
            </div>;
          })}
        </div>
        {classId && options.loading && <small className="field-help">正在加载可关联内容…</small>}
        {classId && options.error && <small className="field-help">可关联内容暂时无法加载，可先登记事项，稍后在详情中补充关联。</small>}
        <label htmlFor={`${prefix}-item-rule`}>规则版本</label>
        <input id={`${prefix}-item-rule`} required maxLength={60} value={ruleVersion} onChange={event => setRuleVersion(event.target.value)} placeholder="按校内规则填写" />
        <small className="field-help">默认按当前规则版本登记；如本学期按新规则执行，可在此调整，最多 60 个字。</small>
        <label htmlFor={`${prefix}-item-evidence`}>证据引用（可选）</label>
        <input id={`${prefix}-item-evidence`} maxLength={500} value={evidenceRef} onChange={event => setEvidenceRef(event.target.value)} placeholder="填写校内可核对的材料编号或说明，不粘贴正文" />
        {localError && <p className="form-error" role="alert">{localError}</p>}
        <div className="button-row"><button type="submit" disabled={locked || !classId}>登记事项</button><button type="button" className="secondary" disabled={locked} onClick={onCancel}>取消</button></div>
      </fieldset>
    </form>
  </div>;
}

function WorkItemDetail({ view, locked, base, members, onUnauthorized, onBack, onSubmit, onClose }: {
  view: WorkItemView; locked: boolean; base: string; members: { id: string; displayName: string }[];
  onUnauthorized: () => void; onBack: () => void;
  onSubmit: (body: Record<string, unknown>) => void; onClose: (body: Record<string, unknown>) => void;
}) {
  const prefix = useId();
  const initialDue = view.dueAt ? schoolLocalInput(view.dueAt) : '';
  const [title, setTitle] = useState(view.title);
  const [nextAction, setNextAction] = useState(view.nextAction);
  const [dueAt, setDueAt] = useState(initialDue);
  const [kind, setKind] = useState<WorkItemKind>(view.kind);
  const [visibility, setVisibility] = useState<WorkItemVisibility>(view.visibility);
  const [ruleVersion, setRuleVersion] = useState(view.ruleVersion);
  const [evidenceRef, setEvidenceRef] = useState(view.evidenceRef ?? '');
  const [participantIds, setParticipantIds] = useState<string[]>(view.participants.map(participant => participant.memberId));
  const [links, setLinks] = useState<Record<LinkKey, string>>({
    noticeId: view.links.noticeId ?? '', leaveRequestId: view.links.leaveRequestId ?? '',
    appointmentId: view.links.appointmentId ?? '', supportPlanId: view.links.supportPlanId ?? '',
  });
  const [armed, setArmed] = useState(false);
  const [localError, setLocalError] = useState('');
  const editable = view.canManage && view.state === 'open';
  const dueInstant = dueAt ? schoolInstant(dueAt) : null;
  const options = useResource<WorkItemLinkOptions>(
    `${base}/work-item-link-options?classId=${encodeURIComponent(view.classId)}`, onUnauthorized);
  const initialParticipants = view.participants.map(participant => participant.memberId).sort().join(',');
  const participantsDirty = [...participantIds].sort().join(',') !== initialParticipants;
  const linksDirty = linkFields.some(field => links[field.key] !== (view.links[field.key] ?? ''));
  const dirty = title.trim() !== view.title || nextAction.trim() !== view.nextAction || dueAt !== initialDue
    || kind !== view.kind || visibility !== view.visibility || ruleVersion.trim() !== view.ruleVersion
    || evidenceRef.trim() !== (view.evidenceRef ?? '') || participantsDirty || linksDirty;
  const valid = !!title.trim() && !!nextAction.trim() && !!ruleVersion.trim() && (!dueAt || !!dueInstant);
  const setLink = (key: LinkKey) => (event: React.ChangeEvent<HTMLSelectElement>) => {
    setLinks(current => ({ ...current, [key]: event.target.value })); setLocalError('');
  };
  function body(): Record<string, unknown> {
    const payload: Record<string, unknown> = { expectedVersion: view.version };
    if (title.trim() !== view.title) payload.title = title.trim();
    if (nextAction.trim() !== view.nextAction) payload.nextAction = nextAction.trim();
    if (dueAt !== initialDue) payload.dueAt = dueInstant;
    if (kind !== view.kind) payload.kind = kind;
    if (visibility !== view.visibility) payload.visibility = visibility;
    if (ruleVersion.trim() !== view.ruleVersion) payload.ruleVersion = ruleVersion.trim();
    if (evidenceRef.trim() !== (view.evidenceRef ?? '')) payload.evidenceRef = evidenceRef.trim() || null;
    if (participantsDirty) payload.participantIds = participantIds;
    for (const field of linkFields) {
      const next = links[field.key] || null;
      if (next !== view.links[field.key]) payload[field.key] = next;
    }
    return payload;
  }
  return <div>
    <div className="detail-toolbar"><span className="eyebrow">未关闭事项 · 当前版本 {view.version}</span><button type="button" className="quiet" disabled={locked} onClick={onBack}>返回列表</button></div>
    <div className="heading-actions"><h2>{view.title}</h2></div>
    <dl className="notice-meta">
      <div><dt>状态</dt><dd><span className={`badge ${view.state === 'open' ? 'published' : 'withdrawn'}`}>{view.state === 'open' ? '未关闭' : '已关闭'}</span></dd></div>
      <div><dt>班级</dt><dd>{view.className}</dd></div>
      <div><dt>负责人</dt><dd>{view.ownerName}</dd></div>
      <div><dt>下一步</dt><dd>{view.nextAction}</dd></div>
      <div><dt>到期时间</dt><dd>{view.dueAt ? schoolDateTime(view.dueAt) : '未设置'}</dd></div>
      <div><dt>事项类型</dt><dd>{workItemKindLabels[view.kind]}</dd></div>
      <div><dt>可见范围</dt><dd>{workItemVisibilityLabels[view.visibility]}</dd></div>
      <div><dt>规则版本</dt><dd>{view.ruleVersion}</dd></div>
      <div><dt>证据引用</dt><dd>{view.evidenceRef ?? '未填写'}</dd></div>
      <div><dt>参与人</dt><dd>{view.participants.length ? view.participants.map(participant => participant.displayName).join('、') : '暂未添加'}</dd></div>
      {linkFields.map(field => {
        const id = view.links[field.key];
        return <div key={field.key}><dt>{field.label}</dt><dd>{id
          ? <>{optionTitle(options.data, field.options, id) ?? '已关联'}<small> · {shortId(id)}</small></>
          : '未关联'}</dd></div>;
      })}
      <div><dt>版本</dt><dd>{view.version}</dd></div>
      {view.studentName && <div><dt>关联学生</dt><dd>{view.studentName}</dd></div>}
    </dl>
    {!editable && <p className="info-strip" role="note">{view.state === 'open'
      ? '只读：只有事项负责人或登记人，且当前仍是有效教师时，才能修改或关闭该事项。'
      : '该事项已关闭，仅保留查阅；历史版本与审计记录不受影响。'}</p>}
    {editable && <form className="notice-form" aria-label="编辑未关闭事项" onSubmit={event => {
      event.preventDefault();
      if (!title.trim() || !nextAction.trim()) { setLocalError('标题与下一步不能为空。'); return; }
      if (!ruleVersion.trim()) { setLocalError('规则版本不能为空，最多 60 个字。'); return; }
      if (dueAt && !dueInstant) { setLocalError('到期时间必须是学校当地时间（北京时间）内的有效时间。'); return; }
      if (!dirty) { setLocalError('至少修改一项内容后再保存。'); return; }
      setLocalError('');
      onSubmit(body());
    }}>
      <fieldset disabled={locked}>
        <label htmlFor={`${prefix}-edit-title`}>事项标题</label>
        <input id={`${prefix}-edit-title`} required maxLength={relationshipChangePolicy.maxTitleLength} value={title} onChange={event => { setTitle(event.target.value); setLocalError(''); }} />
        <label htmlFor={`${prefix}-edit-action`}>下一步</label>
        <input id={`${prefix}-edit-action`} required maxLength={relationshipChangePolicy.maxNextActionLength} value={nextAction} onChange={event => { setNextAction(event.target.value); setLocalError(''); }} />
        <div className="form-grid">
          <div>
            <label htmlFor={`${prefix}-edit-kind`}>事项类型</label>
            <select id={`${prefix}-edit-kind`} value={kind} onChange={event => { setKind(event.target.value as WorkItemKind); setLocalError(''); }}>
              {kindOptions.map(value => <option key={value} value={value}>{workItemKindLabels[value]}</option>)}
            </select>
          </div>
          <div>
            <label htmlFor={`${prefix}-edit-visibility`}>可见范围</label>
            <select id={`${prefix}-edit-visibility`} value={visibility} onChange={event => { setVisibility(event.target.value as WorkItemVisibility); setLocalError(''); }}>
              {visibilityOptions.map(value => <option key={value} value={value}>{workItemVisibilityLabels[value]}</option>)}
            </select>
            <small className="field-help">改为仅负责人与本登记人可见后，本班其他教师将看不到该事项。</small>
          </div>
        </div>
        <label htmlFor={`${prefix}-edit-rule`}>规则版本</label>
        <input id={`${prefix}-edit-rule`} required maxLength={60} value={ruleVersion} onChange={event => { setRuleVersion(event.target.value); setLocalError(''); }} />
        <label htmlFor={`${prefix}-edit-evidence`}>证据引用（可选，留空保存即清空）</label>
        <input id={`${prefix}-edit-evidence`} maxLength={500} value={evidenceRef} onChange={event => { setEvidenceRef(event.target.value); setLocalError(''); }} placeholder="填写校内可核对的材料编号或说明，不粘贴正文" />
        <label htmlFor={`${prefix}-edit-due`}>到期时间（北京时间，清空即取消到期）</label>
        <input id={`${prefix}-edit-due`} type="datetime-local" value={dueAt} onChange={event => { setDueAt(event.target.value); setLocalError(''); }} />
        <label htmlFor={`${prefix}-edit-participants`}>参与人（可选，最多 10 人）</label>
        <select id={`${prefix}-edit-participants`} multiple size={Math.min(5, Math.max(2, members.length))} value={participantIds}
          disabled={!members.length && !participantIds.length} onChange={event => {
            const picked = Array.from(event.target.selectedOptions, option => option.value);
            if (picked.length > 10) { setLocalError('参与人最多 10 人，请减少选择后再保存。'); return; }
            setParticipantIds(picked); setLocalError('');
          }}>
          {members.map(member => <option key={member.id} value={member.id}>{member.displayName}</option>)}
          {view.participants.filter(participant => !members.some(member => member.id === participant.memberId))
            .map(participant => <option key={participant.memberId} value={participant.memberId}>{participant.displayName}（当前不可选）</option>)}
        </select>
        <small className="field-help">按住 Ctrl 或 Command 可多选，已选 {participantIds.length}/10 人；参与人只用于协作记录，不改变事项可见范围。{!members.length ? '暂无可选教师。' : ''}</small>
        <div className="form-grid">
          {linkFields.map(field => {
            const list = optionList(options.data, field.options);
            const current = links[field.key];
            return <div key={field.key}>
              <label htmlFor={`${prefix}-edit-${field.key}`}>{field.label}（可选，清空即取消关联）</label>
              <select id={`${prefix}-edit-${field.key}`} value={current} onChange={setLink(field.key)}
                disabled={!list.length && !current}>
                <option value="">{list.length ? `不关联${field.noun}` : `暂无可关联${field.noun}`}</option>
                {current && !list.some(option => option.id === current) && <option value={current}>已关联（{shortId(current)}）</option>}
                {list.map(option => <option key={option.id} value={option.id}>{option.title}</option>)}
              </select>
            </div>;
          })}
        </div>
        {options.error && <small className="field-help">关联标题暂时无法加载，原关联保持不变；可先保存其他修改。</small>}
        {localError && <p className="form-error" role="alert">{localError}</p>}
        <div className="button-row"><button type="submit" disabled={locked || !dirty || !valid}>保存更改</button></div>
        <small className="field-help">保存以当前版本 {view.version} 为准；版本冲突时请刷新后重试。</small>
      </fieldset>
    </form>}
    {editable && <form className="confirmation" aria-label="关闭未关闭事项" onSubmit={event => {
      event.preventDefault();
      if (!armed) return;
      onClose({ expectedVersion: view.version });
    }}>
      <h3>关闭事项</h3>
      <p>关闭后该事项从“未关闭事项”列表移除；版本与审计记录保留，负责人不会改变。</p>
      <fieldset disabled={locked}>
        <label htmlFor={`${prefix}-close-armed`}>
          <input id={`${prefix}-close-armed`} type="checkbox" checked={armed} onChange={event => setArmed(event.target.checked)} />
          我已核对事项已办结，确认关闭
        </label>
        <div className="button-row"><button type="submit" className="danger-quiet" disabled={locked || !armed}>关闭事项</button></div>
      </fieldset>
    </form>}
  </div>;
}
