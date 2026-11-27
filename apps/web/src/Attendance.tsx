import { useCallback, useEffect, useId, useState } from 'react';
import type { AttendanceEventInput, AttendanceFollowupCloseInput, AttendanceList, AttendanceRevision, AttendanceSummary, AttendanceView } from '../../../packages/contracts/src';
import { useResource } from './api';
import type { RequestError } from './api';
import type { NoticesProps } from './Notices';
import { ErrorPanel, Loading, schoolPath } from './ui';
import { schoolDate, schoolDateTime, validSchoolDate } from './schoolTime';
import { attendanceNames, CorrectionForm, ObservationForm, slotNames } from './AttendanceForms';
import { AttendancePrintSummary } from './PrintViews';

const dateOnly = (value: string) => new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', dateStyle: 'long' }).format(new Date(`${value}T00:00:00+08:00`));

export function Attendance(props: NoticesProps & { onAccessChanged: () => void }) {
  const { membership, context, session, action, onUnauthorized, onAccessChanged, announce } = props;
  const teacher = membership.capability === 'teacher';
  const classes = context.classes.filter(item => teacher ? membership.classIds.includes(item.id) : context.students.some(student => student.classId === item.id));
  const prefix = useId();
  const [classId, setClassId] = useState(classes[0]?.id ?? '');
  const [date, setDate] = useState(() => schoolDate());
  const [cursors, setCursors] = useState<string[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [accessError, setAccessError] = useState<RequestError | null>(null);
  const endpoint = `${schoolPath(membership.schoolId)}/attendance`;
  const cursor = cursors.at(-1);
  const validFilter = !!classId && classes.some(item => item.id === classId) && validSchoolDate(date);
  const query = `classId=${encodeURIComponent(classId)}&date=${encodeURIComponent(date)}`;
  const list = useResource<AttendanceList>(validFilter ? `${endpoint}?limit=20&${query}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}` : null, onUnauthorized);
  const summary = useResource<AttendanceSummary>(teacher && validFilter ? `${schoolPath(membership.schoolId)}/attendance-summary?${query}` : null, onUnauthorized);
  const clearInvisible = useCallback((error: RequestError) => { setAccessError(error); setSelected(null); setCreating(false); list.reload(); summary.reload(); }, [list.reload, summary.reload]);
  const students = context.students.filter(student => student.classId === classId);
  const activeClass = classes.find(item => item.id === classId);
  const offlineHintId = `${prefix}-offline-hint`;
  function resetSelection() { setSelected(null); setCreating(false); setCursors([]); setAccessError(null); announce(''); }
  function changed() { list.reload(); summary.reload(); }
  const scopeError = [list.error, summary.error].find(error => error && [403, 404].includes(error.status));
  useEffect(() => { if (scopeError) onAccessChanged(); }, [scopeError, onAccessChanged]);
  if (scopeError) return <ErrorPanel error={scopeError} />;
  return <>
    <fieldset className="panel d3-filters no-print" disabled={action.locked} aria-label="考勤筛选">
      <div className="form-grid"><div><label htmlFor={`${prefix}-class`}>考勤班级</label><select id={`${prefix}-class`} required value={classId} onChange={event => { setClassId(event.target.value); resetSelection(); }}><option value="">请选择授权班级</option>{classes.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></div><div><label htmlFor={`${prefix}-date`}>考勤日期</label><input id={`${prefix}-date`} type="date" required value={date} onChange={event => { setDate(event.target.value); resetSelection(); }} /></div></div>
      <small className="field-help">按北京时间日期筛选；列表不是全校人数统计。</small>
      {!validFilter && <p className="info-strip">请选择已授权班级及有效的考勤日期。</p>}
    </fieldset>
    {teacher && validFilter && <section className="panel d3-summary no-print" aria-label="班级考勤汇总" aria-busy={summary.loading}>
      {summary.loading && <Loading text="正在读取考勤汇总…" />}{summary.error && <ErrorPanel error={summary.error} retry={summary.reload} />}
      {summary.data && <><dl className="d3-counts">{Object.entries(attendanceNames).map(([kind, name]) => <div key={kind}><dt>{name}</dt><dd>{summary.data!.counts[kind as keyof AttendanceSummary['counts']]}</dd></div>)}<div><dt>待核实</dt><dd>{summary.data.pending}</dd></div><div><dt>当前记录合计</dt><dd>{summary.data.total}</dd></div></dl><p className="field-help">统计于 {schoolDateTime(summary.data.calculatedAt)} 生成；按当前记录（学生/日期/时段）计数，不是唯一学生人数；请假批准不计为到校。</p></>}
      <div className="button-row summary-actions"><button type="button" onClick={() => window.print()} aria-describedby={offlineHintId} title="无需联网，可直接打印">打印当前汇总</button><small>无需联网，可直接打印。</small></div>
    </section>}
    {validFilter && <section className="print-only" aria-label="打印用考勤汇总">
      <AttendancePrintSummary schoolName={membership.schoolName} classLabel={activeClass?.name ?? '未选择班级'} attendanceDate={date} summary={teacher ? summary.data : null} records={list.data?.items ?? []} />
    </section>}
    {accessError && <ErrorPanel error={accessError} />}
    <div className="info-strip print-hint no-print" id={offlineHintId}>
      <p>网络不稳定时可使用电话或纸面登记，由教师代录；打印汇总可作为线下核对单。</p>
      {!teacher && <div className="button-row"><button type="button" onClick={() => window.print()}>打印当前清单（无需联网）</button></div>}
    </div>
    <div className="notice-layout no-print">
      <section className="notice-list" aria-label="已授权考勤列表" aria-busy={list.loading}>
        <div className="list-header"><div className="list-header-row"><span className="eyebrow">{teacher ? '本班实际观察' : '关联孩子 · 只读'}</span>{teacher && <button type="button" disabled={action.locked || !validFilter || !students.length} onClick={() => { setCreating(true); setSelected(null); announce(''); }}>记录实际考勤</button>}</div><small>每页最多 20 条；同一学生/日期/时段只有一条当前记录。</small></div>
        {list.loading && <Loading />}{list.error && <ErrorPanel error={list.error} retry={list.reload} />}
        {list.data && <>
          {!list.data.items.length && <div className="empty-state compact"><h3>当前页暂无考勤记录</h3><p>没有记录不等于已到校或缺勤，不自动推断。</p></div>}
          <div className="notice-items">{list.data.items.map(item => <button type="button" key={item.id} data-testid={`attendance-open-${item.id}`} className={`notice-item ${selected === item.id ? 'selected' : ''}`} aria-label={`打开${item.studentName}的考勤，${item.attendanceDate} ${slotNames[item.slot]}`} aria-pressed={selected === item.id} disabled={action.locked} onClick={() => { setSelected(item.id); setCreating(false); announce(''); }}>
            <span className="item-tags"><span className={`badge ${item.verification}`}>{item.verification === 'pending' ? '待核实' : '已核实'}</span><span>{attendanceNames[item.kind]}</span></span><strong>{item.studentName} · {item.className}</strong><span>{dateOnly(item.attendanceDate)} · {slotNames[item.slot]}</span><small>当前版本 {item.version} · {schoolDateTime(item.occurredAt)}</small>
          </button>)}</div>
          <div className="pagination"><button type="button" className="quiet" disabled={!cursors.length || action.locked} onClick={() => { setCursors(value => value.slice(0, -1)); setSelected(null); setCreating(false); }}>上一页</button><span>第 {cursors.length + 1} 页</span><button type="button" className="quiet" disabled={!list.data.nextCursor || action.locked} onClick={() => { if (list.data?.nextCursor) setCursors(value => [...value, list.data!.nextCursor!]); setSelected(null); setCreating(false); }}>下一页</button></div>
        </>}
      </section>
      <section className="detail-panel" aria-label="考勤详情工作区">
        {creating && teacher && validFilter ? <ObservationForm students={students} date={date} locked={action.locked} onCancel={() => setCreating(false)} onSubmit={input => action.run<AttendanceView>({ path: endpoint, body: input, csrf: session.csrfToken, label: '保存考勤记录', onSuccess: result => { setCreating(false); setSelected(result.id); setCursors([]); changed(); announce('已保存独立考勤观察。核实状态以当前记录为准，不自动发送联系草稿。'); } })} /> : selected && list.data ? <AttendanceDetail key={selected} {...props} id={selected} onChanged={changed} onInvisible={clearInvisible} /> : <div className="empty-state detail-empty"><h2>选择一条考勤记录</h2><p>缺勤、迟到或缺少记录会先标记待核实；请假批准不代表实际到校或离校。</p></div>}
      </section>
    </div>
  </>;
}

function AttendanceDetail(props: NoticesProps & { id: string; onChanged: () => void; onInvisible: (error: RequestError) => void }) {
  const detail = useResource<AttendanceView>(`${schoolPath(props.membership.schoolId)}/attendance/${encodeURIComponent(props.id)}`, props.onUnauthorized);
  useEffect(() => { if (detail.error && [403, 404].includes(detail.error.status)) props.onInvisible(detail.error); }, [detail.error, props.onInvisible]);
  return <>
    <div className="detail-toolbar"><span className="eyebrow">考勤记录 · 当前版本</span><button type="button" className="quiet" disabled={props.action.locked || detail.loading} onClick={detail.reload}>刷新详情</button></div>
    {detail.loading && <Loading />}{detail.error && <ErrorPanel error={detail.error} retry={detail.reload} />}
    {detail.data && <AttendanceContent key={`${detail.data.id}:${detail.data.version}`} {...props} record={detail.data} changed={() => { detail.reload(); props.onChanged(); }} />}
  </>;
}

function AttendanceContent({ record, changed, ...props }: NoticesProps & { record: AttendanceView; changed: () => void }) {
  const { membership, session, action, announce, context } = props;
  const teacher = membership.capability === 'teacher' && membership.classIds.includes(record.classId);
  const [mode, setMode] = useState<'view' | 'event' | 'correction'>('view');
  const path = `${schoolPath(membership.schoolId)}/attendance/${encodeURIComponent(record.id)}`;
  return <>
    <article className="notice-content"><h2>{record.studentName}的考勤记录</h2>
      <dl className="notice-meta"><div><dt>班级</dt><dd>{record.className}</dd></div><div><dt>学校日期</dt><dd>{dateOnly(record.attendanceDate)} · {slotNames[record.slot]} · 学校当地时间（北京时间）</dd></div><div><dt>实际情况</dt><dd>{attendanceNames[record.kind]}</dd></div><div><dt>核实状态</dt><dd>{record.verification === 'pending' ? '待核实' : '已核实'}</dd></div><div><dt>当前版本</dt><dd>{record.version}</dd></div><div><dt>发生时间</dt><dd>{schoolDateTime(record.occurredAt)}</dd></div><div><dt>记录时间</dt><dd>{schoolDateTime(record.recordedAt)}</dd></div><div><dt>记录来源</dt><dd className="d3-text">{record.source}</dd></div><div><dt>观察说明</dt><dd className="d3-text">{record.note}</dd></div></dl>
      {record.kind === 'missing_record' && <p className="info-strip">“缺少记录”只表示信息缺口，核实后也不等于已到校。</p>}
      <p className="info-strip">{record.matchedLeaveId ? `参考到已批准的请假记录；不代表实际到离校。` : '没有匹配的已批准请假；不据此推断实际到离校。'}</p>
    </article>
    <section className="workflow-section" aria-label="考勤核实工作项"><h3>核实负责人和下一步</h3>
      {record.workItem ? <dl className="notice-meta"><div><dt>工作项</dt><dd>{record.workItem.status === 'resolved' ? '已完成' : '待处理'} · 版本 {record.workItem.version}</dd></div><div><dt>负责人</dt><dd>{record.workItem.ownerName}</dd></div><div><dt>下一步</dt><dd className="d3-text">{record.workItem.nextAction}</dd></div></dl> : <p>{record.verification === 'pending' ? '当前待核实，暂无负责人和下一步，请刷新或联系授权教师核实。' : '当前没有核实工作项。'}</p>}
      <h3>中性联系草稿</h3>
      {record.followup ? <><p>{record.followup.status === 'invalidated' ? '旧联系草稿已失效，不能沿用旧结论。' : record.followup.status === 'closed' ? '联系草稿已关闭：仅记录已完成线下联系，系统未发送任何消息。' : '联系草稿尚未发布或发送。'} 对应考勤版本 {record.followup.attendanceVersion} · 草稿版本 {record.followup.version}</p>{record.followup.status === 'draft' && <p className="info-strip">仅用于请相关人员协助核实上述时段的实际情况，不作纪律标签。这是中性联系用途说明，不是已送达的消息。</p>}{teacher && record.followup.status === 'draft' && <div className="button-row"><button type="button" disabled={action.locked} onClick={() => { const body: AttendanceFollowupCloseInput = { expectedVersion: record.followup!.version }; action.run<AttendanceView>({ path: `${path}/followup-close`, body, csrf: session.csrfToken, label: '记录线下联系并关闭草稿', onSuccess: () => { changed(); announce('已记录线下联系并关闭该中性联系草稿；系统未发送任何消息。'); } }); }}>记录已联系并关闭草稿</button></div>}</> : <p>当前没有联系草稿；不会自动创建或发送通知。</p>}
    </section>
    {teacher && <section className="workflow-section" aria-label="考勤后续操作">
      {mode === 'view' && <div className="section-heading"><h3>追加观察或核实更正</h3><div className="button-row"><button type="button" className="secondary" disabled={action.locked} onClick={() => setMode('event')}>补充到离校事件</button><button type="button" disabled={action.locked} onClick={() => setMode('correction')}>核实并更正</button></div></div>}
      {mode === 'event' && <ObservationForm record={record} students={context.students} date={record.attendanceDate} locked={action.locked} onCancel={() => setMode('view')} onSubmit={input => {
        const body: AttendanceEventInput = { expectedVersion: record.version, kind: input.kind, occurredAt: input.occurredAt, source: input.source, note: input.note };
        action.run<AttendanceView>({ path: `${path}/events`, body, csrf: session.csrfToken, label: '保存补充事件', onSuccess: () => { setMode('view'); changed(); announce('补充事件已保存，原始历史保留。当前核实状态与汇总已请求刷新。'); } });
      }} />}
      {mode === 'correction' && <CorrectionForm record={record} locked={action.locked} onCancel={() => setMode('view')} onSubmit={body => action.run<AttendanceView>({ path: `${schoolPath(membership.schoolId)}/attendance-corrections`, body, csrf: session.csrfToken, label: '确认更正', onSuccess: () => { setMode('view'); changed(); announce('核实更正已保存。已请求刷新当前记录、工作项、联系草稿及本班本日实时汇总；原始历史保留。'); } })} />}
    </section>}
    <AttendanceHistory record={record} />
  </>;
}

function AttendanceHistory({ record }: { record: AttendanceView }) {
  const actionNames: Record<AttendanceRevision['action'], string> = { record: '首次观察', event: '补充事件', correction: '核实更正' };
  return <section className="workflow-section" aria-label="考勤历史"><h3>考勤历史</h3><p>历史修订不可覆盖，最多显示最近 50 条；发生时间、记录时间和更正依据分别保留。</p>
    {(record.historyTruncated || record.history.length > 50) && <p className="info-strip">仅显示最近 50 条历史，本页不是完整记录。</p>}
    {!record.history.length && <p>暂无历史记录。</p>}
    <ol className="d3-history">{record.history.slice(0, 50).map(revision => <li key={revision.id}>
      <h4>版本 {revision.version} · {actionNames[revision.action]} · {attendanceNames[revision.kind]}</h4>
      <dl className="notice-meta"><div><dt>发生时间</dt><dd>{schoolDateTime(revision.occurredAt)}</dd></div><div><dt>记录时间</dt><dd>{schoolDateTime(revision.recordedAt)}</dd></div><div><dt>记录人</dt><dd>{revision.recordedBy}</dd></div><div><dt>记录来源</dt><dd className="d3-text">{revision.source}</dd></div><div><dt>观察说明</dt><dd className="d3-text">{revision.note}</dd></div>{revision.reason !== null && <div><dt>更正理由</dt><dd className="d3-text">{revision.reason}</dd></div>}{revision.evidence !== null && <div><dt>核实依据</dt><dd className="d3-text">{revision.evidence}</dd></div>}</dl>
    </li>)}</ol>
  </section>;
}
