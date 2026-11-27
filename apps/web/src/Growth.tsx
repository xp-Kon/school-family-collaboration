import { useId, useState } from 'react';
import { growthPolicy, type GrowthEntryKind, type GrowthEntryList, type GrowthEntryView } from '../../../packages/contracts/src';
import type { NoticesProps } from './Notices';
import { useResource } from './api';
import { dateTime, schoolPath } from './ui';
import { RichTextEditor, RichTextView } from './RichText';
import { richTextTextLength } from '../../../packages/contracts/src/richTextDocument.js';

const kindLabels: Record<GrowthEntryKind, string> = {
  work: '作品', participation: '参与事实', student_voice: '学生自述', teacher_feedback: '教师反馈', stage_review: '阶段复盘',
};
const teacherKinds: GrowthEntryKind[] = ['work', 'participation', 'student_voice', 'teacher_feedback', 'stage_review'];

function localInput(date: Date) {
  const shifted = new Date(date.getTime() - date.getTimezoneOffset() * 60000);
  return shifted.toISOString().slice(0, 16);
}

function EntryTable({ list }: { list: GrowthEntryList }) {
  return <div className="table-scroll" tabIndex={0} role="region" aria-label="成长记录表，可横向滚动"><table>
    <caption>按追加顺序展示当前授权范围内的记录；只读，不提供修改或删除入口</caption>
    <thead><tr><th scope="col">发生时间</th><th scope="col">学生</th><th scope="col">类型</th><th scope="col">标题与正文</th><th scope="col">学生本人表达说明</th><th scope="col">记录人</th><th scope="col">记录时间</th></tr></thead>
    <tbody>{list.items.map(row => <tr key={row.id} aria-label={`成长记录：${row.title}`}>
      <td>{dateTime(row.occurredAt)}</td>
      <th scope="row">{row.studentName}</th>
      <td>{kindLabels[row.kind]}</td>
      <td><strong>{row.title}</strong><RichTextView text={row.text} className="d3-text" /></td>
      <td>{row.studentVoiceNote ?? '—'}</td>
      <td>{row.recordedByName}</td>
      <td><small>{dateTime(row.createdAt)}</small></td>
    </tr>)}</tbody>
  </table></div>;
}

export function Growth({ session, membership, context, action, onUnauthorized, announce }: NoticesProps) {
  const teacher = membership.capability === 'teacher';
  const base = schoolPath(membership.schoolId);
  const prefix = useId();
  const [classId, setClassId] = useState('');
  const [studentId, setStudentId] = useState('');
  const [childId, setChildId] = useState('');
  const [kind, setKind] = useState<GrowthEntryKind>('teacher_feedback');
  const [title, setTitle] = useState('');
  const [text, setText] = useState('');
  const [occurredAt, setOccurredAt] = useState(() => localInput(new Date()));
  const [voiceNote, setVoiceNote] = useState('');
  const [formError, setFormError] = useState('');

  const classes = context.classes.filter(item => membership.classIds.includes(item.id));
  const classStudents = context.students.filter(item => item.classId === classId);
  const child = context.students.find(item => item.id === childId) ?? null;
  const selectedStudent = teacher ? classStudents.find(item => item.id === studentId) ?? null : child;
  const activeKind: GrowthEntryKind = teacher ? kind : 'student_voice';
  const className = classes.find(item => item.id === classId)?.name ?? '';
  const list = useResource<GrowthEntryList>(teacher
    ? classId ? `${base}/growth-entries?classId=${encodeURIComponent(classId)}&limit=50` : null
    : childId ? `${base}/growth-entries?studentId=${encodeURIComponent(childId)}&limit=50` : null, onUnauthorized);

  function chooseClass(next: string) {
    setClassId(next);
    setStudentId('');
    setFormError('');
  }
  function chooseChild(next: string) {
    setChildId(next);
    setFormError('');
  }
  function submit(event: React.FormEvent) {
    event.preventDefault();
    setFormError('');
    if (teacher && !classId) { setFormError('请先选择任教班级。'); return; }
    if (!selectedStudent) { setFormError(teacher ? '请选择学生。' : '请选择孩子。'); return; }
    if (!title.trim() || richTextTextLength(text) < 1) { setFormError('请填写记录标题与正文，不能只含空白。'); return; }
    const when = new Date(occurredAt);
    if (!occurredAt || Number.isNaN(when.getTime())) { setFormError('请填写有效的发生时间。'); return; }
    if (activeKind === 'student_voice' && !voiceNote.trim()) { setFormError('学生自述须注明学生本人适龄表达说明，不能留空。'); return; }
    action.run<GrowthEntryView>({
      path: `${base}/growth-entries`, csrf: session.csrfToken,
      label: activeKind === 'student_voice' ? '追加学生自述' : '追加成长记录',
      body: { studentId: selectedStudent.id, kind: activeKind, title: title.trim(), text: text.trim(), occurredAt: when.toISOString(),
        ...(activeKind === 'student_voice' ? { studentVoiceNote: voiceNote.trim() } : {}) },
      onSuccess: () => {
        setTitle('');
        setText('');
        setVoiceNote('');
        list.reload();
        announce(activeKind === 'student_voice'
          ? '学生自述已追加，并已注明学生本人表达。记录只增不改，不形成综合评分或排名。'
          : '成长记录已追加。记录只增不改，不形成综合评分或排名。');
      },
    });
  }

  const titleField = <div><label htmlFor={`${prefix}-title`}>记录标题</label><input id={`${prefix}-title`} required maxLength={growthPolicy.maxTitleLength} value={title} onChange={event => setTitle(event.target.value)} placeholder="例如：春游分工记录" /></div>;

  return <section className="panel" aria-label="成长记录">
    <div className="info-strip info-strip-stack">
      <p>记录只增不改；不形成综合评分或排名。页面不提供修改或删除入口，需要补充时请追加一条新记录并写明发生时间。</p>
      <p>{teacher
        ? '可追加作品、参与事实、学生自述、教师反馈与阶段复盘。学生自述可由教师代录，但必须注明学生本人适龄表达。'
        : '你只能为自己的孩子追加“学生自述”，并必须注明学生本人表达；作品、参与事实、教师反馈与阶段复盘只读。'}</p>
    </div>

    <form className="confirmation" onSubmit={submit}>
      <h3>{activeKind === 'student_voice' ? '追加学生自述' : '追加成长记录'}</h3>
      <fieldset disabled={action.locked}>
        <div className="form-grid">
          {teacher
            ? <>
              <div><label htmlFor={`${prefix}-class`}>任教班级</label><select id={`${prefix}-class`} required value={classId} onChange={event => chooseClass(event.target.value)}><option value="">请选择班级</option>{classes.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></div>
              <div><label htmlFor={`${prefix}-student`}>学生</label><select id={`${prefix}-student`} required value={studentId} onChange={event => { setStudentId(event.target.value); setFormError(''); }}><option value="">请选择学生</option>{classStudents.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></div>
            </>
            : <div><label htmlFor={`${prefix}-child`}>我的孩子</label><select id={`${prefix}-child`} required value={childId} onChange={event => chooseChild(event.target.value)}><option value="">请选择孩子</option>{context.students.map(item => <option key={item.id} value={item.id}>{item.name} · {item.className}</option>)}</select></div>}
          <div><label htmlFor={`${prefix}-kind`}>记录类型</label>{teacher
            ? <select id={`${prefix}-kind`} value={kind} onChange={event => setKind(event.target.value as GrowthEntryKind)}>{teacherKinds.map(value => <option key={value} value={value}>{kindLabels[value]}</option>)}</select>
            : <select id={`${prefix}-kind`} value="student_voice" disabled><option value="student_voice">学生自述</option></select>}</div>
          {teacher && titleField}
        </div>
        {!teacher && titleField}
        <label htmlFor={`${prefix}-text`}>记录正文</label><RichTextEditor id={`${prefix}-text`} label="记录正文" rows={4} required maxLength={growthPolicy.maxTextLength} value={text} onChange={setText} placeholder="只填写可核对的事实，不写评价性标签或综合结论" />
        {activeKind === 'student_voice' && <>
          <label htmlFor={`${prefix}-note`}>学生本人表达说明</label><textarea id={`${prefix}-note`} rows={2} required maxLength={growthPolicy.maxStudentVoiceNoteLength} value={voiceNote} onChange={event => setVoiceNote(event.target.value)} placeholder="例如：学生本人说……此处为适龄表达的转述说明" />
          <small className="field-help">学生自述须注明学生本人适龄表达；教师代录时同样填写。</small>
        </>}
        {formError && <p className="form-error" role="alert">{formError}</p>}
        <div className="form-grid form-grid-action-tail">
          <div><label htmlFor={`${prefix}-when`}>发生时间</label><input id={`${prefix}-when`} type="datetime-local" required value={occurredAt} onChange={event => setOccurredAt(event.target.value)} /></div>
          <div className="form-action-slot"><button type="submit" disabled={!selectedStudent}>{activeKind === 'student_voice' ? '追加学生自述' : '追加记录'}</button></div>
        </div>
        {teacher && !classes.length && <p>当前没有可录入成长记录的任教班级。</p>}
        {!teacher && !context.students.length && <p>当前没有有效关联的孩子。</p>}
      </fieldset>
    </form>

    {teacher && classId && <div className="workflow-section">
      <div className="section-heading"><div><h3>班级成长记录</h3><p className="muted">{className} · 按追加顺序展示，只读</p></div><span className="badge">共 {list.data?.items.length ?? 0} 条</span></div>
      {list.loading && <p>正在加载成长记录…</p>}
      {list.error && <p role="alert">成长记录暂时不可用，请刷新后重试。</p>}
      {list.data && !!list.data.items.length && <EntryTable list={list.data} />}
      {list.data && !list.data.items.length && <div className="empty-state compact"><h3>暂无成长记录</h3><p>追加后会按顺序显示在这里。</p></div>}
    </div>}

    {!teacher && child && <div className="workflow-section">
      <div className="section-heading"><div><h3>{child.name} 的成长记录</h3><p className="muted">教师记录只读；你追加的学生自述同样只增不改</p></div><span className="badge">共 {list.data?.items.length ?? 0} 条</span></div>
      {list.loading && <p>正在加载成长记录…</p>}
      {list.error && <p role="alert">成长记录暂时不可用，请刷新后重试。</p>}
      {list.data && !!list.data.items.length && <EntryTable list={list.data} />}
      {list.data && !list.data.items.length && <div className="empty-state compact"><h3>暂无成长记录</h3><p>老师记录或你追加学生自述后会显示在这里。</p></div>}
    </div>}

    {!classId && !childId && <div className="empty-state compact"><h3>{teacher ? '请选择任教班级' : '请选择孩子'}</h3><p>{teacher ? '选择后显示班级成长记录，并可为该学生追加记录。' : '选择后只显示这个孩子的成长记录，并可追加学生自述。'}</p></div>}
  </section>;
}