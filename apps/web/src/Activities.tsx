import { useId, useRef, useState } from 'react';
import type { ActivityCancelResult, ActivityKind, ActivityList, ActivitySignupResult, ActivityState, SchoolTeacherRoster } from '../../../packages/contracts/src';
import type { NoticesProps } from './Notices';
import { useResource } from './api';
import { dateTime, ErrorPanel, schoolPath } from './ui';

const kindLabels: Record<ActivityKind, string> = { club: '社团', labor: '劳动', sports: '体育', arts: '美育', study_tour: '研学', after_school: '课后服务' };
const stateNames: Record<ActivityState, string> = { open: '报名中', closed: '已关闭报名', cancelled: '已取消' };
const stateBadge: Record<ActivityState, string> = { open: 'published', closed: 'draft', cancelled: 'withdrawn' };

function localInput(date: Date) {
  const shifted = new Date(date.getTime() - date.getTimezoneOffset() * 60000);
  return shifted.toISOString().slice(0, 16);
}
function signupLabel(state: 'confirmed' | 'waitlisted' | 'cancelled', position: number) {
  return state === 'confirmed' ? '已确认' : state === 'waitlisted' ? `候补第 ${position} 位` : '已取消';
}

export function Activities({ session, membership, context, action, onUnauthorized, announce }: NoticesProps) {
  const prefix = useId();
  const teacher = membership.capability === 'teacher';
  const [classId, setClassId] = useState(context.classes[0]?.id ?? '');
  const [title, setTitle] = useState('');
  const [kind, setKind] = useState<ActivityKind>('after_school');
  const [capacity, setCapacity] = useState('20');
  const [signupFrom, setSignupFrom] = useState(() => localInput(new Date(Date.now() - 60000)));
  const [signupUntil, setSignupUntil] = useState(() => localInput(new Date(Date.now() + 7 * 24 * 3600000)));
  const [description, setDescription] = useState('');
  const [error, setError] = useState('');
  const [errorField, setErrorField] = useState<'' | 'class' | 'title' | 'capacity' | 'until'>('');
  const [choices, setChoices] = useState<Record<string, string>>({});
  const [transferFor, setTransferFor] = useState('');
  const [teacherId, setTeacherId] = useState('');
  const [transferError, setTransferError] = useState('');
  const classRef = useRef<HTMLSelectElement>(null);
  const titleRef = useRef<HTMLInputElement>(null);
  const capacityRef = useRef<HTMLInputElement>(null);
  const untilRef = useRef<HTMLInputElement>(null);
  const teacherRef = useRef<HTMLSelectElement>(null);
  const list = useResource<ActivityList>(`${schoolPath(membership.schoolId)}/activities?limit=50`, onUnauthorized);
  const teachers = useResource<SchoolTeacherRoster>(teacher ? `${schoolPath(membership.schoolId)}/school-teachers` : null, onUnauthorized);
  const studentsOf = (activityClassId: string) => context.students.filter(student => student.classId === activityClassId);
  const done = (message: string) => { announce(message); list.reload(); };

  function create() {
    if (!classId) { setErrorField('class'); setError('请选择活动班级。'); classRef.current?.focus(); return; }
    if (!title.trim()) { setErrorField('title'); setError('请填写活动名称。'); titleRef.current?.focus(); return; }
    const seats = Number(capacity);
    if (!Number.isInteger(seats) || seats < 1 || seats > 50) { setErrorField('capacity'); setError('名额需为 1–50 的整数。'); capacityRef.current?.focus(); return; }
    if (Date.parse(signupUntil) <= Date.parse(signupFrom)) { setErrorField('until'); setError('报名截止必须晚于报名开始。'); untilRef.current?.focus(); return; }
    setError(''); setErrorField('');
    action.run<unknown>({ path: `${schoolPath(membership.schoolId)}/activities`, csrf: session.csrfToken, label: '创建活动',
      body: { classId, title: title.trim(), kind, description: description.trim(), capacity: seats,
        signupFrom: new Date(signupFrom).toISOString(), signupUntil: new Date(signupUntil).toISOString() },
      onSuccess: () => { setTitle(''); setDescription(''); done('活动已创建，报名按先后顺序确认。'); } });
  }

  return <section className="panel">
    <p className="info-strip">社团、劳动、体育、美育、研学与课后服务统一在这里报名；名额满后按先后顺序候补，有人取消即自动递补。</p>
    {teacher && <form className="confirmation" onSubmit={event => { event.preventDefault(); create(); }}>
      <h3>创建活动</h3>
      <fieldset disabled={action.locked}>
        <div className="form-grid">
          <div><label htmlFor={`${prefix}-class`}>活动班级</label><select id={`${prefix}-class`} ref={classRef} required value={classId} onChange={event => setClassId(event.target.value)} aria-invalid={errorField === 'class'}>{context.classes.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></div>
          <div><label htmlFor={`${prefix}-kind`}>活动类型</label><select id={`${prefix}-kind`} value={kind} onChange={event => setKind(event.target.value as ActivityKind)}>{(Object.keys(kindLabels) as ActivityKind[]).map(value => <option key={value} value={value}>{kindLabels[value]}</option>)}</select></div>
        </div>
        <label htmlFor={`${prefix}-title`}>活动名称</label><input id={`${prefix}-title`} ref={titleRef} required maxLength={200} value={title} onChange={event => setTitle(event.target.value)} placeholder="例如：周三课后书法小组" aria-invalid={errorField === 'title'} />
        <label htmlFor={`${prefix}-description`}>活动说明（可选）</label><textarea id={`${prefix}-description`} rows={2} maxLength={2000} value={description} onChange={event => setDescription(event.target.value)} placeholder="填写活动的时间、地点与准备事项" />
        <div className="form-grid form-grid-action-tail">
          <div><label htmlFor={`${prefix}-capacity`}>名额</label><input id={`${prefix}-capacity`} ref={capacityRef} type="number" min={1} max={50} step={1} required value={capacity} onChange={event => setCapacity(event.target.value)} aria-invalid={errorField === 'capacity'} /></div>
          <div><label htmlFor={`${prefix}-from`}>报名开始</label><input id={`${prefix}-from`} type="datetime-local" required value={signupFrom} onChange={event => setSignupFrom(event.target.value)} /></div>
          <div><label htmlFor={`${prefix}-until`}>报名截止</label><input id={`${prefix}-until`} ref={untilRef} type="datetime-local" required value={signupUntil} onChange={event => setSignupUntil(event.target.value)} aria-invalid={errorField === 'until'} /></div>
          <div className="form-action-slot"><button type="submit">创建活动</button></div>
        </div>
        {error && <p role="alert" className="form-error">{error}</p>}
      </fieldset>
    </form>}

    <div className="section-heading"><h3>{teacher ? '本校可见活动' : '孩子的活动'}</h3></div>
    {list.data && !!list.data.items.length && <div className="table-scroll" tabIndex={0} role="region" aria-label="活动与课后服务列表，可横向滚动"><table>
      <caption>仅显示当前授权范围内的活动；名额与候补以最新状态为准</caption>
      <thead><tr><th scope="col">活动</th><th scope="col">班级与负责人</th><th scope="col">报名时间</th><th scope="col">名额</th><th scope="col">报名情况</th><th scope="col">操作</th></tr></thead>
      <tbody>{list.data.items.map(activity => {
        const children = studentsOf(activity.classId);
        const activeSignups = activity.signups.filter(row => row.state !== 'cancelled');
        const signedUp = new Set(activeSignups.map(row => row.studentId));
        const available = children.filter(student => !signedUp.has(student.id));
        const choice = choices[activity.id] ?? '';
        return <tr key={activity.id}>
          <th scope="row">{activity.title}<small>{kindLabels[activity.kind]} · <span className={`badge ${stateBadge[activity.state]}`}>{stateNames[activity.state]}</span></small></th>
          <td>{activity.className}<small>{activity.ownerName}</small></td>
          <td><small>{dateTime(activity.signupFrom)}<br />至 {dateTime(activity.signupUntil)}</small></td>
          <td><strong>{activity.confirmedCount}/{activity.capacity}</strong><small>候补 {activity.waitlistedCount} 人</small></td>
          <td>{activeSignups.length ? <ul className="privacy-items">{activity.signups.map(row => row.state === 'cancelled' ? null : <li key={row.id}>{row.studentName}：{signupLabel(row.state, row.position)}{!teacher && <button type="button" className="danger-quiet" disabled={action.locked} aria-label={`取消报名：${row.studentName}`} onClick={() => action.run<ActivityCancelResult>({ path: `${schoolPath(membership.schoolId)}/activities/${encodeURIComponent(activity.id)}/cancel-signup`, csrf: session.csrfToken, label: '取消报名', body: { expectedVersion: row.version, studentId: row.studentId }, onSuccess: result => done(result.promoted ? '已取消报名，已递补一名候补孩子。' : '已取消报名。') })}>取消报名</button>}</li>)}</ul> : <span>{teacher ? '尚无报名' : '尚未报名'}</span>}
            {activity.signups.some(row => row.state === 'cancelled') && <small>已取消：{activity.signups.filter(row => row.state === 'cancelled').map(row => row.studentName).join('、')}</small>}</td>
          <td>{teacher ? <>{activity.canManage ? <div className="button-row">
            {activity.state === 'open' && <button type="button" className="secondary" disabled={action.locked} onClick={() => action.run<unknown>({ path: `${schoolPath(membership.schoolId)}/activities/${encodeURIComponent(activity.id)}/close`, csrf: session.csrfToken, label: '关闭报名', body: { expectedVersion: activity.version }, onSuccess: () => done('报名已关闭，已有报名保持不变。') })}>关闭报名</button>}
            <button type="button" className="danger-quiet" disabled={action.locked} onClick={() => action.run<unknown>({ path: `${schoolPath(membership.schoolId)}/activities/${encodeURIComponent(activity.id)}/cancel`, csrf: session.csrfToken, label: '取消活动', body: { expectedVersion: activity.version }, onSuccess: () => done('活动已取消，相关报名一并取消并留档。') })}>取消活动</button>
            <button type="button" className="secondary" disabled={action.locked} onClick={() => { setTransferFor(transferFor === activity.id ? '' : activity.id); setTeacherId(''); setTransferError(''); }}>移交负责人</button>
          </div> : <span>{activity.state === 'cancelled' ? '活动已取消' : '由负责人管理'}</span>}
            {transferFor === activity.id && <form className="confirmation" onSubmit={event => {
              event.preventDefault();
              if (!teacherId) { setTransferError('请选择新的负责人。'); teacherRef.current?.focus(); return; }
              setTransferError('');
              action.run<unknown>({ path: `${schoolPath(membership.schoolId)}/activities/${encodeURIComponent(activity.id)}/transfer`, csrf: session.csrfToken, label: '移交负责人', body: { expectedVersion: activity.version, teacherId }, onSuccess: () => { setTransferFor(''); setTeacherId(''); done('活动负责人已移交。'); } });
            }}><h4>移交「{activity.title}」的负责人</h4><p><small>只列出本校在职教师；移交后由新负责人管理报名与关闭。</small></p>
              {teachers.loading && <p className="loading" role="status">正在加载教师名单…</p>}
              {teachers.error && <ErrorPanel error={teachers.error} retry={teachers.reload} />}
              <label htmlFor={`${prefix}-teacher-${activity.id}`}>新负责人</label>
              <select id={`${prefix}-teacher-${activity.id}`} ref={teacherRef} required value={teacherId} onChange={event => setTeacherId(event.target.value)} aria-invalid={!!transferError} disabled={!teachers.data || action.locked}>
                <option value="">请选择教师</option>
                {(teachers.data?.items ?? []).filter(item => item.displayName !== activity.ownerName).map(item => <option key={item.id} value={item.id}>{item.displayName}</option>)}
              </select>
              {transferError && <p role="alert" className="form-error">{transferError}</p>}
              <div className="button-row"><button type="submit" disabled={!teachers.data}>确认移交</button><button type="button" className="secondary" onClick={() => setTransferFor('')}>取消移交</button></div></form>}
          </> : <>
            {activity.state === 'open' ? <>{available.length ? <><label htmlFor={`${prefix}-child-${activity.id}`}>选择孩子</label><select id={`${prefix}-child-${activity.id}`} value={choice} onChange={event => setChoices(values => ({ ...values, [activity.id]: event.target.value }))}><option value="">请选择孩子</option>{available.map(student => <option key={student.id} value={student.id}>{student.name}</option>)}</select><button type="button" disabled={action.locked || !choice} onClick={() => {
              const student = children.find(item => item.id === choice);
              if (!student) return;
              action.run<ActivitySignupResult>({ path: `${schoolPath(membership.schoolId)}/activities/${encodeURIComponent(activity.id)}/signup`, csrf: session.csrfToken, label: '报名', body: { expectedVersion: activity.version, studentId: student.id }, onSuccess: result => { setChoices(values => ({ ...values, [activity.id]: '' })); done(result.signup.state === 'confirmed' ? `${student.name}报名已确认。` : `名额已满，${student.name}已进入候补，当前为候补第 ${result.signup.position} 位。`); } });
            }}>报名</button></> : <span>{activity.signups.length ? '孩子均已报名' : '没有可报名的孩子'}</span>}</> : <span>{stateNames[activity.state]}</span>}
          </>}</td>
        </tr>;
      })}</tbody></table></div>}
    {list.data && !list.data.items.length && <div className="empty-state compact"><h3>暂无可报名活动</h3><p>{teacher ? '创建活动后会显示在这里。' : '老师发布活动后会显示在这里。'}</p></div>}
    {list.loading && <p className="loading" role="status">正在加载活动…</p>}
    {list.error && <ErrorPanel error={list.error} retry={list.reload} />}
  </section>;
}