import { useCallback, useEffect, useId, useMemo, useState } from 'react';
import type { AppointmentList, AppointmentSlotList, AppointmentSlotView, AppointmentView } from '../../../packages/contracts/src';
import { collaborationPolicy } from '../../../packages/contracts/src';
import { RequestError, useResource } from './api';
import type { NoticesProps } from './Notices';
import { ErrorPanel, Loading, schoolPath, useMobileDetailScroll } from './ui';
import { schoolDateTime } from './schoolTime';
import { BookingForm, CancelSlotForm, SlotForm } from './CollaborationForms';
import { appointmentStatusNames, CollaborationDetail } from './CollaborationDetail';

type Props = NoticesProps & { onAccessChanged: (error: RequestError) => void; section: 'slots' | 'appointments'; onSectionChange: (section: 'slots' | 'appointments') => void };
type Selection = { kind: 'slot' | 'appointment'; id: string } | null;

export function Collaboration({ section, onSectionChange, session, membership, context, action, onUnauthorized, onAccessChanged, announce }: Props) {
  const prefix = useId();
  const teacher = membership.capability === 'teacher';
  const [studentId, setStudentId] = useState('');
  const [slotCursors, setSlotCursors] = useState<string[]>([]);
  const [appointmentCursors, setAppointmentCursors] = useState<string[]>([]);
  const [selected, setSelected] = useState<Selection>(null);
  const [creating, setCreating] = useState(false);
  useMobileDetailScroll(selected?.id ?? (creating ? 'creating' : null));
  const [formEpoch, setFormEpoch] = useState(0);
  const base = schoolPath(membership.schoolId);
  const slotEndpoint = `${base}/appointment-slots`;
  const appointmentEndpoint = `${base}/appointments`;
  const student = context.students.find(item => item.id === studentId);
  const classes = context.classes.filter(item => membership.classIds.includes(item.id));
  const slotCursor = slotCursors.at(-1), appointmentCursor = appointmentCursors.at(-1);
  const slots = useResource<AppointmentSlotList>(section === 'slots' && (teacher || student) ? `${slotEndpoint}?limit=20${slotCursor ? `&cursor=${encodeURIComponent(slotCursor)}` : ''}` : null, onUnauthorized);
  const appointments = useResource<AppointmentList>(section === 'appointments' ? `${appointmentEndpoint}?limit=20${appointmentCursor ? `&cursor=${encodeURIComponent(appointmentCursor)}` : ''}` : null, onUnauthorized);
  const slot = useResource<AppointmentSlotView>(selected?.kind === 'slot' && section === 'slots' ? `${slotEndpoint}/${encodeURIComponent(selected.id)}` : null, onUnauthorized);
  const appointment = useResource<AppointmentView>(selected?.kind === 'appointment' && section === 'appointments' ? `${appointmentEndpoint}/${encodeURIComponent(selected.id)}` : null, onUnauthorized);
  const identityError = useMemo(() => {
    if (appointment.data && ![appointment.data.hostId, appointment.data.guardianId].includes(session.user.id)) return new RequestError(403, '当前身份不是本次预约的参与人，已停止显示详情。');
    if (slot.data && (teacher ? slot.data.hostId !== session.user.id : !student || slot.data.classId !== student.classId)) return new RequestError(403, '当前身份或所选孩子无权访问这个时段，已停止显示详情。');
    return null;
  }, [appointment.data, slot.data, session.user.id, teacher, student]);
  const readError = slots.error || appointments.error || slot.error || appointment.error || identityError;
  const scopeError = [slots.error, appointments.error, slot.error, appointment.error, identityError].find(error => error && (error.status === 403 || error.status === 404));
  useEffect(() => {
    if (!scopeError) return;
    setSelected(null); setCreating(false); setFormEpoch(value => value + 1); announce(''); onAccessChanged(scopeError);
  }, [scopeError, onAccessChanged, announce]);
  const reloadReads = useCallback(() => {
    slots.reload(); appointments.reload(); slot.reload(); appointment.reload();
    setCreating(false); setFormEpoch(value => value + 1); announce('');
  }, [slots.reload, appointments.reload, slot.reload, appointment.reload, announce]);
  useEffect(() => {
    const resume = () => { if (document.visibilityState === 'visible') reloadReads(); };
    window.addEventListener('focus', resume);
    document.addEventListener('visibilitychange', resume);
    return () => { window.removeEventListener('focus', resume); document.removeEventListener('visibilitychange', resume); };
  }, [reloadReads]);
  function resetSelection() { setSelected(null); setCreating(false); setFormEpoch(value => value + 1); announce(''); }
  function changed(message: string) { reloadReads(); announce(message); }
  const visibleSlots = slots.data?.items.filter(item => teacher ? item.hostId === session.user.id : item.status === 'open' && item.classId === student?.classId) ?? [];
  const visibleAppointments = appointments.data?.items.filter(item => teacher ? item.hostId === session.user.id : item.guardianId === session.user.id) ?? [];
  const listReady = section === 'slots' ? !!slots.data : !!appointments.data;
  const deniedWrite = action.error && [403, 404].includes(action.error.status);
  if (scopeError || deniedWrite) return <p className="info-strip" role="alert">访问权限已变化，预约列表、详情和表单已清空。请重新加载；原待处理请求不会自动重发。</p>;
  return <section className="collaboration-workspace panel" aria-label="预约与行动工作区">
    <div className="info-strip info-strip-stack">
      <p>{collaborationPolicy.notice}</p>
      <p>所有时间按北京时间。健康、侵害或举报内容请使用页面上方的“进入保密求助”，不要写在一般沟通中。</p>
    </div>
    {section === 'slots' && !teacher && <fieldset className="panel collaboration-filters" disabled={action.locked}><label htmlFor={`${prefix}-student`}>预约孩子</label><select id={`${prefix}-student`} value={studentId} onChange={event => { setStudentId(event.target.value); setSlotCursors([]); resetSelection(); }}><option value="">请选择当前关联孩子</option>{context.students.map(item => <option key={item.id} value={item.id}>{item.name} · {item.className}</option>)}</select>{!context.students.length && <p className="info-strip">暂无当前关联孩子，不能预约；不会显示其他家庭的数据。</p>}</fieldset>}
    {teacher && !classes.length && section === 'slots' && <p className="info-strip">当前没有可创建时段的授权班级，不能创建预约时段。</p>}
    <div className="notice-layout">
      <section className="notice-list" aria-label={section === 'slots' ? '预约时段列表' : '本人预约列表'} aria-busy={slots.loading || appointments.loading}>
        <div className="list-header"><div className="list-header-row"><span className="eyebrow">{section === 'slots' ? '预约时段' : '本次预约的一般沟通与行动'}</span>{section === 'slots' && teacher && <button type="button" disabled={action.locked || !classes.length || !slots.data} onClick={() => { resetSelection(); setCreating(true); }}>创建预约时段</button>}</div><small>每页最多 20 条；当前页不代表全部记录。</small></div>
        {(slots.loading || appointments.loading) && <Loading />}
        {slots.error && <ErrorPanel error={slots.error} retry={reloadReads} />}{appointments.error && <ErrorPanel error={appointments.error} retry={reloadReads} />}
        {section === 'slots' && !teacher && !student && <div className="empty-state compact"><h3>请先选择预约孩子</h3><p>不自动选择孩子或代为预约。</p></div>}
        {section === 'slots' && slots.data && <>
          {!visibleSlots.length && <div className="empty-state compact"><h3>当前页暂无{teacher ? '本人主持的' : '可预约的'}时段</h3><p>{teacher ? '可以为已授权班级创建时段。' : '可切换分页或稍后刷新。'}</p></div>}
          <div className="notice-items">{visibleSlots.map(item => <button type="button" key={item.id} className={`notice-item ${selected?.id === item.id ? 'selected' : ''}`} aria-label={`打开预约时段：${item.hostName}，${schoolDateTime(item.startsAt)}`} aria-pressed={selected?.id === item.id} disabled={action.locked} onClick={() => { resetSelection(); setSelected({ kind: 'slot', id: item.id }); }}>
            <span className="item-tags"><span className="badge">{item.status === 'open' ? '开放时段' : '已取消时段'}</span></span><strong>{item.hostName} · {item.className}</strong><span>{schoolDateTime(item.startsAt)} 至 {schoolDateTime(item.endsAt)}</span>{teacher && <small>设置容量 {item.capacity} · 时段版本 {item.version}</small>}
          </button>)}</div>
          <Pagination name="预约时段" cursors={slotCursors} nextCursor={slots.data.nextCursor} locked={action.locked} change={value => { setSlotCursors(value); resetSelection(); }} />
        </>}
        {section === 'appointments' && appointments.data && <>
          {!visibleAppointments.length && <div className="empty-state compact"><h3>当前页暂无本人参与的预约</h3><p>不代表其他家庭的预约，也不自动生成行动。</p></div>}
          <div className="notice-items">{visibleAppointments.map(item => <button type="button" key={item.id} className={`notice-item ${selected?.id === item.id ? 'selected' : ''}`} aria-label={`打开预约：${item.studentName}，${item.topic}`} aria-pressed={selected?.id === item.id} disabled={action.locked} onClick={() => { resetSelection(); setSelected({ kind: 'appointment', id: item.id }); }}>
            <span className="item-tags"><span className="badge">{appointmentStatusNames[item.status]}</span></span><strong>{item.studentName} · {item.topic}</strong><span>{item.hostName} · {item.className}</span><small>{schoolDateTime(item.startsAt)} · 预约版本 {item.version}</small>
          </button>)}</div>
          <Pagination name="本人预约" cursors={appointmentCursors} nextCursor={appointments.data.nextCursor} locked={action.locked} change={value => { setAppointmentCursors(value); resetSelection(); }} />
        </>}
      </section>
      <section className="detail-panel" aria-label="预约详情工作区">
        {listReady && !readError ? <>
          {creating && teacher && <SlotForm key={`create:${formEpoch}`} classes={classes} locked={action.locked} onCancel={() => setCreating(false)} onSubmit={body => action.run<AppointmentSlotView>({ path: slotEndpoint, body, csrf: session.csrfToken, label: '创建预约时段', onSuccess: result => { setSlotCursors([]); setSelected({ kind: 'slot', id: result.id }); changed('已创建预约时段，没有代监护人预约。'); } })} />}
          {!creating && selected?.kind === 'slot' && <>
            <div className="detail-toolbar"><span className="eyebrow">时段 · 当前版本</span><button type="button" className="quiet" disabled={action.locked || slot.loading} onClick={reloadReads}>刷新详情</button></div>
            {slot.loading && <Loading />}
            {slot.data && <div key={`${slot.data.id}:${slot.data.version}:${formEpoch}`}><h2>{slot.data.hostName}的预约时段</h2><dl className="notice-meta"><div><dt>班级</dt><dd>{slot.data.className}</dd></div><div><dt>时段状态</dt><dd>{slot.data.status === 'open' ? '开放时段' : '已取消时段'}</dd></div><div><dt>学校时间</dt><dd>{schoolDateTime(slot.data.startsAt)} 至 {schoolDateTime(slot.data.endsAt)}</dd></div>{teacher && <><div><dt>设置容量</dt><dd>{slot.data.capacity}</dd></div><div><dt>时段版本</dt><dd>{slot.data.version}</dd></div></>}</dl>
              {teacher && slot.data.status === 'open' && slot.data.canCancel && <CancelSlotForm slot={slot.data} locked={action.locked} onSubmit={() => { if (!slot.data) return; action.run<AppointmentSlotView>({ path: `${slotEndpoint}/${encodeURIComponent(slot.data.id)}/cancel`, body: { expectedVersion: slot.data.version }, csrf: session.csrfToken, label: '取消预约时段', onSuccess: () => changed('已取消时段及其仍在协作中的预约；已完成预约和历史记录保留。') }); }} />}
              {teacher && slot.data.status === 'open' && !slot.data.canCancel && <p className="info-strip">当前无权取消此时段，不会代为操作。</p>}
              {!teacher && student && slot.data.status === 'open' && <BookingForm slot={slot.data} student={student} locked={action.locked} onCancel={resetSelection} onSubmit={body => action.run<AppointmentView>({ path: appointmentEndpoint, body, csrf: session.csrfToken, label: '确认预约', onSuccess: result => { onSectionChange('appointments'); setAppointmentCursors([]); setSelected({ kind: 'appointment', id: result.id }); changed('已确认本次预约。尚未提出或接受任何行动；没有真实提醒。'); } })} />}
              {slot.data.status === 'cancelled' && <p className="info-strip">时段已取消，不能预约或重复取消；已完成的预约仍保留。</p>}
            </div>}
          </>}
          {!creating && selected?.kind === 'appointment' && <>
            <div className="detail-toolbar"><span className="eyebrow">预约 · 当前版本</span><button type="button" className="quiet" disabled={action.locked || appointment.loading} onClick={reloadReads}>刷新详情</button></div>
            {appointment.loading && <Loading />}
            {appointment.data && <CollaborationDetail key={`${appointment.data.id}:${appointment.data.version}:${formEpoch}`} appointment={appointment.data} actorId={session.user.id} locked={action.locked} update={(suffix, body, label, success) => {
              const current = appointment.data;
              if (!current || current.status === 'cancelled' || (current.status === 'completed' && (suffix !== 'appeal' || current.guardianId !== session.user.id))) return;
              action.run<AppointmentView>({ path: `${appointmentEndpoint}/${encodeURIComponent(current.id)}/${suffix}`, body: { ...body, expectedVersion: current.version }, csrf: session.csrfToken, label, onSuccess: () => changed(success) });
            }} />}
          </>}
          {!creating && !selected && <div className="empty-state detail-empty"><h2>{section === 'slots' ? '选择时段查看详情' : '选择预约查看详情'}</h2><p>查看不会预约或接受行动；提案须由负责人本人回应，未确认的行动不是承诺。</p></div>}
        </> : <>
          {slot.error && <ErrorPanel error={slot.error} retry={reloadReads} />}{appointment.error && <ErrorPanel error={appointment.error} retry={reloadReads} />}
          <div className="empty-state detail-empty"><h2>{readError ? '未能确认当前访问数据' : '正在加载列表'}</h2><p>不会显示缓存详情，也不会沿用旧表单。{action.locked ? '请使用上方的原请求重试。' : '请重新加载后再选择。'}</p></div>
        </>}
      </section>
    </div>
  </section>;
}

function Pagination({ name, cursors, nextCursor, locked, change }: { name: string; cursors: string[]; nextCursor: string | null; locked: boolean; change: (value: string[]) => void }) {
  return <nav className="pagination" aria-label={`${name}分页`}><button type="button" className="quiet" disabled={locked || !cursors.length} onClick={() => change(cursors.slice(0, -1))}>上一页</button><span>第 {cursors.length + 1} 页</span><button type="button" className="quiet" disabled={locked || !nextCursor} onClick={() => { if (nextCursor) change([...cursors, nextCursor]); }}>下一页</button></nav>;
}
