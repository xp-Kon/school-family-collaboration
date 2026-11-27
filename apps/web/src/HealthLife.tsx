import { useCallback, useEffect, useId, useState } from 'react';
import type { HealthRecordKind, HealthRecordList, HealthRecordStatus, HealthRecordView } from '../../../packages/contracts/src';
import type { NoticesProps } from './Notices';
import { useResource } from './api';
import { Modal } from './Modal';
import { dateTime, schoolPath } from './ui';

const kindLabels: Record<HealthRecordKind, string> = { clinic: '校医事务', accommodation: '合理便利', meal: '餐食需求', transport: '住宿/校车交接' };
const statusNames: Record<HealthRecordStatus, string> = { active: '进行中', closed: '已结束' };
const visibilityNote = '仅记录者、该学生监护人与现任班教师可见，其他教师不可见；不含诊疗原文。';

function detailInput(value: string) {
  const trimmed = value.trim();
  return trimmed ? { detail: trimmed } : {};
}

export function HealthLife({ session, membership, context, action, onUnauthorized, announce }: NoticesProps) {
  const prefix = useId();
  const canRecord = membership.capability === 'teacher' || membership.capability === 'health_worker';
  const base = schoolPath(membership.schoolId);
  const classes = context.classes.filter(item => membership.classIds.includes(item.id));
  const [classId, setClassId] = useState(classes[0]?.id ?? '');
  const [studentId, setStudentId] = useState('');
  const [kind, setKind] = useState<HealthRecordKind>('clinic');
  const [summary, setSummary] = useState('');
  const [detail, setDetail] = useState('');
  const [formError, setFormError] = useState('');
  const [selectedId, setSelectedId] = useState('');
  const [editKind, setEditKind] = useState<HealthRecordKind>('clinic');
  const [editSummary, setEditSummary] = useState('');
  const [editDetail, setEditDetail] = useState('');
  const [editError, setEditError] = useState('');
  const list = useResource<HealthRecordList>(`${base}/health-records?limit=50`, onUnauthorized);
  const selected = useResource<HealthRecordView>(selectedId ? `${base}/health-records/${encodeURIComponent(selectedId)}` : null, onUnauthorized);
  const classStudents = context.students.filter(student => student.classId === classId);
  const closeDetail = useCallback(() => setSelectedId(''), []);

  useEffect(() => {
    const record = selected.data;
    if (!record) return;
    setEditKind(record.kind);
    setEditSummary(record.summary);
    setEditDetail(record.detail ?? '');
    setEditError('');
  }, [selected.data]);

  function chooseClass(next: string) {
    setClassId(next);
    setStudentId('');
    setSelectedId('');
  }
  function create(event: React.FormEvent) {
    event.preventDefault();
    setFormError('');
    if (!studentId) { setFormError('请选择学生。'); return; }
    const trimmedSummary = summary.trim();
    const trimmedDetail = detail.trim();
    if (!trimmedSummary) { setFormError('请填写摘要，最多 500 字。'); return; }
    if (trimmedSummary.length > 500) { setFormError('摘要不能超过 500 字。'); return; }
    if (trimmedDetail.length > 1000) { setFormError('补充说明不能超过 1000 字。'); return; }
    action.run<HealthRecordView>({ path: `${base}/health-records`, csrf: session.csrfToken, label: '创建健康记录',
      body: { studentId, kind, summary: trimmedSummary, ...detailInput(trimmedDetail) },
      onSuccess: () => {
        setSummary('');
        setDetail('');
        list.reload();
        announce(`记录已创建。${visibilityNote}`);
      } });
  }
  function update(event: React.FormEvent) {
    event.preventDefault();
    const record = selected.data;
    if (!record) return;
    setEditError('');
    const trimmedSummary = editSummary.trim();
    const trimmedDetail = editDetail.trim();
    if (!trimmedSummary) { setEditError('请填写摘要，最多 500 字。'); return; }
    if (trimmedSummary.length > 500) { setEditError('摘要不能超过 500 字。'); return; }
    if (trimmedDetail.length > 1000) { setEditError('补充说明不能超过 1000 字。'); return; }
    action.run<HealthRecordView>({ path: `${base}/health-records/${encodeURIComponent(record.id)}/update`,
      csrf: session.csrfToken, label: '更新健康记录',
      body: { expectedVersion: record.version, kind: editKind, summary: trimmedSummary, ...detailInput(trimmedDetail) },
      onSuccess: () => {
        list.reload();
        selected.reload();
        announce('记录已更新，版本号已递增。');
      } });
  }
  function finish(record: HealthRecordView) {
    action.run<HealthRecordView>({ path: `${base}/health-records/${encodeURIComponent(record.id)}/close`,
      csrf: session.csrfToken, label: '结束记录', body: { expectedVersion: record.version },
      onSuccess: () => {
        list.reload();
        selected.reload();
        announce('记录已结束，内容仍按原可见范围保留。');
      } });
  }

  return <section className="panel">
    <p className="info-strip">{visibilityNote}{canRecord
      ? '请只填写与校医事务、合理便利、餐食或住宿交通交接直接相关的内容，不抄录完整病史。'
      : '这里只显示你孩子被记录的交接事项，内容为只读；其他家庭的内容不会显示。'}</p>

    {canRecord && <form className="confirmation" aria-label="创建健康记录" onSubmit={create}>
      <h3>创建记录</h3>
      <fieldset disabled={action.locked}>
        <div className="form-grid form-grid-three">
          <div><label htmlFor={`${prefix}-class`}>任教班级</label><select id={`${prefix}-class`} required value={classId} onChange={event => chooseClass(event.target.value)}><option value="">请选择班级</option>{classes.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></div>
          <div><label htmlFor={`${prefix}-student`}>学生</label><select id={`${prefix}-student`} required value={studentId} onChange={event => setStudentId(event.target.value)}><option value="">请选择学生</option>{classStudents.map(item => <option key={item.id} value={item.id}>{item.name} · {item.className}</option>)}</select></div>
          <div><label htmlFor={`${prefix}-kind`}>记录类型</label><select id={`${prefix}-kind`} value={kind} onChange={event => setKind(event.target.value as HealthRecordKind)}>{(Object.keys(kindLabels) as HealthRecordKind[]).map(value => <option key={value} value={value}>{kindLabels[value]}</option>)}</select></div>
        </div>
        <label htmlFor={`${prefix}-summary`}>摘要（必填，最多 500 字）</label>
        <textarea id={`${prefix}-summary`} rows={2} required maxLength={500} value={summary} onChange={event => setSummary(event.target.value)} placeholder="例如：体育课后需在医务室休息十分钟" />
        <label htmlFor={`${prefix}-detail`}>补充说明（可选，最多 1000 字）</label>
        <textarea id={`${prefix}-detail`} rows={3} maxLength={1000} value={detail} onChange={event => setDetail(event.target.value)} placeholder="只填写交接所需的时间、地点或注意事项，不输入诊疗原文" />
        {formError && <p role="alert" className="form-error">{formError}</p>}
        <div className="button-row"><button type="submit" disabled={!classes.length}>创建记录</button></div>
        {!classes.length && <p>当前没有任教的班级，暂时不能创建记录。</p>}
      </fieldset>
    </form>}

    <div className="section-heading"><div><h3>记录列表</h3><p className="muted">{canRecord ? '包含你记录的与任教班级学生的记录' : '只显示你孩子的记录'} · 共 {list.data?.items.length ?? 0} 条</p></div></div>
    {list.loading && <p className="loading" role="status">正在加载健康与生活记录…</p>}
    {list.error && <p role="alert">记录列表暂时不可用，请刷新后重试。</p>}
    {list.data && !!list.data.items.length && <div className="table-scroll" tabIndex={0} role="region" aria-label="健康与生活记录列表，可横向滚动"><table>
      <caption>{visibilityNote}</caption>
      <thead><tr><th scope="col">摘要</th><th scope="col">学生</th><th scope="col">班级</th><th scope="col">记录者</th><th scope="col">状态</th><th scope="col">版本</th><th scope="col">记录时间</th><th scope="col">操作</th></tr></thead>
      <tbody>{list.data.items.map(record => <tr key={record.id}>
        <th scope="row">{record.summary}<small>{kindLabels[record.kind]}</small></th>
        <td>{record.studentName}</td>
        <td>{record.className}</td>
        <td>{record.ownerName}</td>
        <td><span className={`badge ${record.status === 'active' ? 'published' : 'draft'}`}>{statusNames[record.status]}</span></td>
        <td>第 {record.version} 版</td>
        <td><small>{dateTime(record.createdAt)}</small></td>
        <td><button type="button" className="secondary" onClick={() => setSelectedId(record.id)}>查看详情</button></td>
      </tr>)}</tbody>
    </table></div>}
    {list.data && !list.data.items.length && <div className="empty-state compact"><h3>暂无健康与生活记录</h3><p>{canRecord ? '为任教班级的学生创建记录后会显示在这里。' : '老师记录后会显示在这里。'}</p></div>}

    <Modal open={!!selectedId} title="健康与生活记录详情" onClose={closeDetail} size="large">
      {selected.loading && <p className="loading" role="status">正在加载记录详情…</p>}
      {selected.error && <p role="alert">这条记录暂时不可访问，可能已超出你的可见范围。</p>}
      {selected.data && <>
        <div className="section-heading"><div><span className="eyebrow">记录详情</span><h3>{selected.data.summary}</h3><p className="muted">{kindLabels[selected.data.kind]} · 记录者 {selected.data.ownerName}</p></div><span className={`badge ${selected.data.status === 'active' ? 'published' : 'draft'}`}>{statusNames[selected.data.status]}</span></div>
        <dl className="notice-meta">
          <div><dt>学生</dt><dd>{selected.data.studentName} · {selected.data.className}</dd></div>
          <div><dt>状态</dt><dd>{statusNames[selected.data.status]}</dd></div>
          <div><dt>版本</dt><dd>第 {selected.data.version} 版</dd></div>
          <div><dt>记录时间</dt><dd>{dateTime(selected.data.createdAt)}</dd></div>
        </dl>
        <p className="info-strip">{visibilityNote}</p>
        <h4>补充说明</h4>
        <p className="d3-text">{selected.data.detail ?? '未填写补充说明。'}</p>
        {selected.data.canEdit ? <form aria-label="更新健康记录" onSubmit={update}>
          <h4>更新记录</h4>
          <fieldset disabled={action.locked}>
            <label htmlFor={`${prefix}-edit-kind`}>记录类型</label>
            <select id={`${prefix}-edit-kind`} value={editKind} onChange={event => setEditKind(event.target.value as HealthRecordKind)}>{(Object.keys(kindLabels) as HealthRecordKind[]).map(value => <option key={value} value={value}>{kindLabels[value]}</option>)}</select>
            <label htmlFor={`${prefix}-edit-summary`}>摘要（最多 500 字）</label>
            <textarea id={`${prefix}-edit-summary`} rows={2} required maxLength={500} value={editSummary} onChange={event => setEditSummary(event.target.value)} />
            <label htmlFor={`${prefix}-edit-detail`}>补充说明（最多 1000 字）</label>
            <textarea id={`${prefix}-edit-detail`} rows={3} maxLength={1000} value={editDetail} onChange={event => setEditDetail(event.target.value)} />
            {editError && <p role="alert" className="form-error">{editError}</p>}
            <div className="button-row">
              <button type="submit" disabled={selected.data.status !== 'active'}>保存更新</button>
              {selected.data.status === 'active' && <button type="button" className="danger-quiet" disabled={action.locked} onClick={() => finish(selected.data!)}>结束记录</button>}
            </div>
          </fieldset>
        </form> : <p className="muted">{canRecord ? '只有记录者可以更新或结束记录。' : '你可以查看记录，但不能修改或结束记录。'}</p>}
      </>}
    </Modal>
  </section>;
}