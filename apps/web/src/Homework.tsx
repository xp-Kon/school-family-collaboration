import { useId, useState } from 'react';
import type { HomeworkAssignmentList, HomeworkAssignmentView, HomeworkBurdenView, HomeworkFeedbackList, HomeworkGoalList, HomeworkGoalView, HomeworkScoreList, HomeworkScorePreview } from '../../../packages/contracts/src';
import type { NoticesProps } from './Notices';
import { useResource } from './api';
import { schoolPath, versionLabel } from './ui';
import { Modal } from './Modal';
import { RichTextEditor, RichTextView } from './RichText';
import { richTextTextLength } from '../../../packages/contracts/src/richTextDocument.js';

function schoolToday(): string {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
  const part = (type: string) => parts.find(item => item.type === type)?.value ?? '';
  return `${part('year')}-${part('month')}-${part('day')}`;
}
function addDays(date: string, days: number): string {
  const cursor = new Date(`${date}T00:00:00Z`);
  cursor.setUTCDate(cursor.getUTCDate() + days);
  return cursor.toISOString().slice(0, 10);
}
const statusNames: Record<HomeworkAssignmentView['status'], string> = { published: '已发布', withdrawn: '已撤回' };
const goalStatusNames: Record<HomeworkGoalView['status'], string> = { active: '进行中', closed: '已结束' };
const stamp = (value: string) => new Date(value).toLocaleString('zh-CN', { hour12: false });
const assignmentRange = (row: HomeworkAssignmentView) => `${row.dueFrom} 至 ${row.dueTo}`;
const goalRange = (row: HomeworkGoalView) => `${row.startsOn} 至 ${row.endsOn}`;

function BurdenTable({ view, assignments }: { view: HomeworkBurdenView; assignments: HomeworkAssignmentView[] }) {
  const titles = new Map(assignments.map(item => [item.id, item]));
  return <div className="table-scroll" tabIndex={0} role="region" aria-label="班级每日负担表，可横向滚动"><table>
    <caption>所选班级逐日预计完成时长区间；同一数据与同一规则版本得到相同标记</caption>
    <thead><tr><th scope="col">日期</th><th scope="col">预计分钟区间</th><th scope="col">提示</th><th scope="col">来源作业</th></tr></thead>
    <tbody>{view.days.map(day => <tr key={day.date}>
      <th scope="row">{day.date}</th>
      <td>{day.minutesMin}–{day.minutesMax} 分钟</td>
      <td>{day.overThreshold ? <span className="badge withdrawn">冲突日（仅提示）</span> : <span className="badge published">未超阈值</span>}</td>
      <td>{day.sources.length ? <ul className="relationship-items">{day.sources.map(source => {
        const row = titles.get(source.assignmentId);
        return <li key={`${day.date}-${source.assignmentId}-${source.subject}`}>{source.subject}｜{row?.title ?? '班级作业'}{row && <small>（{assignmentRange(row)}）</small>}</li>;
      })}</ul> : '无作业来源'}</td>
    </tr>)}</tbody>
  </table></div>;
}

function ScoreTable({ list }: { list: HomeworkScoreList }) {
  return <div className="table-scroll" tabIndex={0} role="region" aria-label="作业成绩列表，可横向滚动"><table>
    <caption>作业成绩记录；再次导入会更新同一学生的成绩</caption>
    <thead><tr><th scope="col">学生</th><th scope="col">分数</th><th scope="col">评语</th><th scope="col">最近更新</th></tr></thead>
    <tbody>{list.items.map(row => <tr key={row.studentId}>
      <th scope="row">{row.studentName}</th>
      <td>{row.score}</td>
      <td>{row.comment ?? '—'}</td>
      <td>{stamp(row.updatedAt)}</td>
    </tr>)}</tbody>
  </table></div>;
}

function ScorePreviewTable({ preview }: { preview: HomeworkScorePreview }) {
  return <div className="table-scroll" tabIndex={0} role="region" aria-label="成绩导入预览表，可横向滚动"><table>
    <caption>本次预览，尚未写入任何成绩</caption>
    <thead><tr><th scope="col">行号</th><th scope="col">学生</th><th scope="col">分数</th><th scope="col">评语</th></tr></thead>
    <tbody>{preview.rows.map(row => <tr key={`${row.line}-${row.studentId}`}>
      <th scope="row">第 {row.line} 行</th>
      <td>{row.studentName}</td>
      <td>{row.score}</td>
      <td>{row.comment ?? '—'}</td>
    </tr>)}</tbody>
  </table></div>;
}

function FeedbackTable({ list, studentName }: { list: HomeworkFeedbackList; studentName: string }) {
  return <div className="table-scroll" tabIndex={0} role="region" aria-label={`${studentName}的私密反馈表，可横向滚动`}><table>
    <caption>仅显示{studentName}的私密反馈；其他学生的内容不会请求或展示</caption>
    <thead><tr><th scope="col">学生</th><th scope="col">反馈内容</th><th scope="col">记录教师</th><th scope="col">版本</th><th scope="col">记录时间</th></tr></thead>
    <tbody>{list.items.map(row => <tr key={row.id}>
      <th scope="row">{row.studentName}</th>
      <td className="d3-text"><RichTextView text={row.text} /></td>
      <td>{row.authorName}</td>
      <td>{row.version}</td>
      <td>{stamp(row.createdAt)}</td>
    </tr>)}</tbody>
  </table></div>;
}

export function Homework({ session, membership, context, action, onUnauthorized, announce }: NoticesProps) {
  const teacher = membership.capability === 'teacher';
  const base = schoolPath(membership.schoolId);
  const prefix = useId();
  const today = schoolToday();
  const [classId, setClassId] = useState('');
  const [childId, setChildId] = useState('');
  const [subject, setSubject] = useState('');
  const [title, setTitle] = useState('');
  const [dueFrom, setDueFrom] = useState(today);
  const [dueTo, setDueTo] = useState(addDays(today, 6));
  const [minutesMin, setMinutesMin] = useState('30');
  const [minutesMax, setMinutesMax] = useState('45');
  const [formError, setFormError] = useState('');
  const [burdenFrom, setBurdenFrom] = useState(today);
  const [burdenTo, setBurdenTo] = useState(addDays(today, 13));
  const [feedbackId, setFeedbackId] = useState('');
  const [feedbackStudent, setFeedbackStudent] = useState('');
  const [feedbackText, setFeedbackText] = useState('');
  const [goalSubject, setGoalSubject] = useState('');
  const [goalTitle, setGoalTitle] = useState('');
  const [goalDescription, setGoalDescription] = useState('');
  const [goalStartsOn, setGoalStartsOn] = useState(today);
  const [goalEndsOn, setGoalEndsOn] = useState(addDays(today, 30));
  const [goalError, setGoalError] = useState('');
  const [scoresId, setScoresId] = useState('');
  const [scoreText, setScoreText] = useState('');
  const [scorePreview, setScorePreview] = useState<HomeworkScorePreview | null>(null);
  const [scoreError, setScoreError] = useState('');
  const [scoreRequested, setScoreRequested] = useState(false);

  const children = context.students;
  const classes = teacher
    ? context.classes.filter(item => membership.classIds.includes(item.id))
    : [...new Map(children.map(item => [item.classId, { id: item.classId, name: item.className }])).values()];
  const child = children.find(item => item.id === childId) ?? null;
  const selectedClass = teacher ? classId : child?.classId ?? '';
  const list = useResource<HomeworkAssignmentList>(selectedClass
    ? `${base}/homework-assignments?classId=${encodeURIComponent(selectedClass)}` : null, onUnauthorized);
  const goals = useResource<HomeworkGoalList>(selectedClass
    ? `${base}/homework-goals?classId=${encodeURIComponent(selectedClass)}` : null, onUnauthorized);
  const burden = useResource<HomeworkBurdenView>(selectedClass && burdenFrom && burdenTo
    ? `${base}/homework-burden?classId=${encodeURIComponent(selectedClass)}&dateFrom=${encodeURIComponent(burdenFrom)}&dateTo=${encodeURIComponent(burdenTo)}`
    : null, onUnauthorized);
  const assignment = list.data?.items.find(item => item.id === feedbackId) ?? null;
  const feedbackStudentId = teacher ? feedbackStudent : child?.id ?? '';
  const feedbackStudentName = assignment
    ? teacher
      ? context.students.find(item => item.id === feedbackStudent)?.name ?? ''
      : child?.name ?? ''
    : '';
  const feedback = useResource<HomeworkFeedbackList>(assignment && feedbackStudentId
    ? `${base}/homework-assignments/${encodeURIComponent(assignment.id)}/feedback?studentId=${encodeURIComponent(feedbackStudentId)}`
    : null, onUnauthorized);
  const scoreAssignment = list.data?.items.find(item => item.id === scoresId) ?? null;
  const scoreList = useResource<HomeworkScoreList>(scoresId
    ? `${base}/homework-assignments/${encodeURIComponent(scoresId)}/scores${!teacher && child ? `?studentId=${encodeURIComponent(child.id)}` : ''}` : null, onUnauthorized);
  const scoreActionError = scoreRequested ? action.error : null;
  const classStudents = assignment ? context.students.filter(item => item.classId === assignment.classId) : [];
  const className = classes.find(item => item.id === selectedClass)?.name ?? (teacher ? '' : child?.className ?? '');

  function chooseClass(next: string) {
    setClassId(next);
    setFeedbackId('');
    setFeedbackStudent('');
    setFeedbackText('');
    closeScores();
  }
  function chooseChild(next: string) {
    setChildId(next);
    setFeedbackId('');
    setFeedbackText('');
    closeScores();
  }
  function openScores(row: HomeworkAssignmentView) {
    setScoresId(row.id);
    setScoreText('');
    setScorePreview(null);
    setScoreError('');
    setScoreRequested(false);
    scoreList.reload();
  }
  function closeScores() {
    setScoresId('');
    setScoreText('');
    setScorePreview(null);
    setScoreError('');
    setScoreRequested(false);
  }
  function previewScores(event: React.FormEvent) {
    event.preventDefault();
    setScoreError('');
    setScorePreview(null);
    if (!scoreAssignment) return;
    const lineCount = scoreText.split(/\r?\n/).filter(line => line.trim() !== '').length;
    if (!lineCount) { setScoreError('请先填写成绩，每行一位学生。'); return; }
    if (lineCount > 200) { setScoreError('一次最多 200 行，请分批录入。'); return; }
    setScoreRequested(true);
    action.run<HomeworkScorePreview>({ path: `${base}/homework-assignments/${encodeURIComponent(scoreAssignment.id)}/scores/preview`,
      csrf: session.csrfToken, label: '预览成绩', body: { text: scoreText },
      onSuccess: data => {
        setScorePreview(data);
        setScoreRequested(false);
        announce(data.ready
          ? `预览完成，共 ${data.rows.length} 条成绩待确认，确认后才会写入。`
          : '预览发现需要修改的行，本次还没有写入成绩。');
      } });
  }
  function importScores() {
    if (!scoreAssignment || !scorePreview || !scorePreview.ready) return;
    setScoreError('');
    setScoreRequested(true);
    action.run<{ imported: number }>({ path: `${base}/homework-assignments/${encodeURIComponent(scoreAssignment.id)}/scores/import`,
      csrf: session.csrfToken, label: '确认导入成绩', body: { text: scoreText, hash: scorePreview.hash },
      onSuccess: data => {
        setScoreText('');
        setScorePreview(null);
        setScoreRequested(false);
        scoreList.reload();
        announce(`成绩已导入，共 ${data.imported} 条。本班教师和对应监护人可以查看。`);
      } });
  }
  function create(event: React.FormEvent) {
    event.preventDefault();
    setFormError('');
    if (!classId) { setFormError('请先选择任教班级。'); return; }
    if (!subject.trim() || !title.trim()) { setFormError('请填写科目与作业标题。'); return; }
    if (dueTo <= dueFrom) { setFormError('完成窗口必须至少跨越一天。'); return; }
    const min = Number(minutesMin);
    const max = Number(minutesMax);
    if (!Number.isInteger(min) || !Number.isInteger(max) || min < 5 || max > 600 || max < min) {
      setFormError('预计时长需为 5 至 600 之间的整数分钟，且上限不小于下限。');
      return;
    }
    action.run<HomeworkAssignmentView>({ path: `${base}/homework-assignments`, csrf: session.csrfToken, label: '布置作业',
      body: { classId, subject: subject.trim(), title: title.trim(), dueFrom, dueTo, minutesMin: min, minutesMax: max },
      onSuccess: () => {
        setTitle('');
        list.reload();
        burden.reload();
        announce('作业已布置。负担视图会按同一规则重新计算，冲突日只作提示。');
      } });
  }
  function withdraw(row: HomeworkAssignmentView) {
    action.run<HomeworkAssignmentView>({ path: `${base}/homework-assignments/${encodeURIComponent(row.id)}/withdraw`,
      csrf: session.csrfToken, label: '撤回作业', body: { expectedVersion: row.version },
      onSuccess: () => {
        list.reload();
        burden.reload();
        if (feedbackId === row.id) feedback.reload();
        announce('作业已撤回。撤回后不再计入每日负担。');
      } });
  }
  function saveFeedback(event: React.FormEvent) {
    event.preventDefault();
    if (!assignment || !feedbackStudentId) return;
    if (richTextTextLength(feedbackText) < 1) { announce('请填写私密反馈内容，不能只含空白。'); return; }
    action.run<unknown>({ path: `${base}/homework-assignments/${encodeURIComponent(assignment.id)}/feedback`,
      csrf: session.csrfToken, label: '保存私密反馈', body: { studentId: feedbackStudentId, text: feedbackText.trim() },
      onSuccess: () => {
        setFeedbackText('');
        feedback.reload();
        announce('私密反馈已保存，仅该学生的监护人与本班教师可见。');
      } });
  }
  function createGoal(event: React.FormEvent) {
    event.preventDefault();
    setGoalError('');
    if (!classId) { setGoalError('请先选择任教班级。'); return; }
    if (!goalSubject.trim() || !goalTitle.trim()) { setGoalError('请填写目标科目与目标标题。'); return; }
    if (!goalStartsOn || !goalEndsOn) { setGoalError('请填写目标的开始与结束日期。'); return; }
    if (goalEndsOn < goalStartsOn) { setGoalError('结束日期不得早于开始日期。'); return; }
    const span = (Date.parse(`${goalEndsOn}T00:00:00Z`) - Date.parse(`${goalStartsOn}T00:00:00Z`)) / 86_400_000;
    if (span > 180) { setGoalError('阶段目标跨度不得超过 180 天。'); return; }
    const description = goalDescription.trim();
    action.run<HomeworkGoalView>({ path: `${base}/homework-goals`, csrf: session.csrfToken, label: '创建阶段目标',
      body: { classId, subject: goalSubject.trim(), title: goalTitle.trim(), ...(description ? { description } : {}),
        startsOn: goalStartsOn, endsOn: goalEndsOn },
      onSuccess: () => {
        setGoalTitle('');
        setGoalDescription('');
        goals.reload();
        announce('阶段目标已创建，已加入当前班级的目标列表。');
      } });
  }
  function closeGoal(row: HomeworkGoalView) {
    action.run<HomeworkGoalView>({ path: `${base}/homework-goals/${encodeURIComponent(row.id)}/close`,
      csrf: session.csrfToken, label: '结束阶段目标', body: { expectedVersion: row.version },
      onSuccess: () => {
        goals.reload();
        announce('阶段目标已结束。历史记录保留，只更新目标状态。');
      } });
  }

  return <section className="panel">
    <p className="info-strip">{teacher
      ? '按任教班级布置作业、记录阶段目标并查看每日负担。阶段目标只记录目标与状态，不计算完成度或评分。负担超过参考阈值时只标记“冲突日”提示，不会自动修改、合并或撤回作业；私密反馈仅该学生的监护人与本班教师可见。'
      : '只显示你孩子的作业、阶段目标与私密反馈。阶段目标为只读记录；负担视图为只读提示，系统不会自动更改老师布置的作业。'} 日期按学校时区。</p>

    {teacher && <form onSubmit={create}><fieldset disabled={action.locked}>
      <div className="form-grid">
        <div><label htmlFor={`${prefix}-class`}>任教班级</label><select id={`${prefix}-class`} required value={classId} onChange={event => chooseClass(event.target.value)}><option value="">请选择班级</option>{classes.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></div>
        <div><label htmlFor={`${prefix}-subject`}>科目</label><input id={`${prefix}-subject`} required maxLength={60} value={subject} onChange={event => setSubject(event.target.value)} placeholder="例如：数学" /></div>
      </div>
      <label htmlFor={`${prefix}-title`}>作业标题</label><input id={`${prefix}-title`} required maxLength={160} value={title} onChange={event => setTitle(event.target.value)} placeholder="只填写作业名称" />
      <div className="form-grid">
        <div><label htmlFor={`${prefix}-from`}>完成窗口开始</label><input id={`${prefix}-from`} type="date" required value={dueFrom} onChange={event => setDueFrom(event.target.value)} /></div>
        <div><label htmlFor={`${prefix}-to`}>完成窗口结束</label><input id={`${prefix}-to`} type="date" required value={dueTo} onChange={event => setDueTo(event.target.value)} /><small className="field-help">完成窗口至少跨越一天。</small></div>
        <div><label htmlFor={`${prefix}-min`}>预计时长下限（分钟）</label><input id={`${prefix}-min`} type="number" min={5} max={600} step={1} required value={minutesMin} onChange={event => setMinutesMin(event.target.value)} /></div>
        <div>
          <label htmlFor={`${prefix}-max`}>预计时长上限（分钟）</label>
          <div className="field-with-action">
            <input id={`${prefix}-max`} type="number" min={5} max={600} step={1} required value={minutesMax} onChange={event => setMinutesMax(event.target.value)} />
            <button type="submit" disabled={!classes.length}>布置作业</button>
          </div>
        </div>
      </div>
      {formError && <p className="form-error" role="alert">{formError}</p>}
      {!classes.length && <p>当前没有可布置作业的任教班级。</p>}
    </fieldset></form>}

    {!teacher && <div><label htmlFor={`${prefix}-child`}>我的孩子</label><select id={`${prefix}-child`} required value={childId} onChange={event => chooseChild(event.target.value)}><option value="">请选择孩子</option>{children.map(item => <option key={item.id} value={item.id}>{item.name} · {item.className}</option>)}</select>
      {!children.length && <p>当前没有有效关联的孩子。</p>}
    </div>}

    {selectedClass && <>
      <div className="workflow-section"><div className="section-heading"><div><h3>作业列表</h3><p className="muted">{className} · {teacher ? '可撤回本人布置且未撤回的作业' : '只读'}</p></div><span className="badge">共 {list.data?.items.length ?? 0} 项</span></div>
        {list.loading && <p>正在加载作业…</p>}
        {list.error && <p role="alert">作业列表暂时不可用，请刷新后重试。</p>}
        {list.data && !!list.data.items.length && <div className="table-scroll" tabIndex={0} role="region" aria-label="班级作业列表，可横向滚动"><table>
          <caption>{className} 的作业；日期均为学校当地时间</caption>
          <thead><tr><th scope="col">作业</th><th scope="col">班级</th><th scope="col">完成窗口</th><th scope="col">预计时长</th><th scope="col">状态</th><th scope="col">版本</th><th scope="col">布置教师</th><th scope="col">操作</th></tr></thead>
          <tbody>{list.data.items.map(row => <tr key={row.id} aria-label={`作业：${row.title}`}>
            <th scope="row">{row.title}<small>{row.subject}</small></th>
            <td>{row.className}</td>
            <td>{assignmentRange(row)}</td>
            <td>{row.minutesMin}–{row.minutesMax} 分钟</td>
            <td><span className={`badge ${row.status === 'published' ? 'published' : 'withdrawn'}`}>{statusNames[row.status]}</span></td>
            <td>{row.version}</td>
            <td>{row.ownerName}</td>
            <td><div className="button-row">
              <button type="button" className="secondary" aria-pressed={feedbackId === row.id} onClick={() => { setFeedbackId(row.id); setFeedbackStudent(''); setFeedbackText(''); }}>私密反馈</button>
              <button type="button" className="secondary" aria-pressed={scoresId === row.id} onClick={() => openScores(row)}>成绩</button>
              {teacher && row.canWithdraw && <button type="button" className="danger-quiet" disabled={action.locked} aria-label={`撤回作业：${row.title}`} onClick={() => withdraw(row)}>撤回</button>}
            </div></td>
          </tr>)}</tbody>
        </table></div>}
        {list.data && !list.data.items.length && <div className="empty-state compact"><h3>暂无作业</h3><p>老师布置后会在这里显示。</p></div>}
      </div>

      <div className="workflow-section"><div className="section-heading"><div><h3>阶段目标</h3><p className="muted">{className} · {teacher ? '可创建并结束本人记录的目标' : '只读'}</p></div><span className="badge">共 {goals.data?.items.length ?? 0} 项</span></div>
        {teacher && <form onSubmit={createGoal}><fieldset disabled={action.locked}>
          <div className="form-grid">
            <div><label htmlFor={`${prefix}-goal-subject`}>目标科目</label><input id={`${prefix}-goal-subject`} required maxLength={60} value={goalSubject} onChange={event => setGoalSubject(event.target.value)} placeholder="例如：数学" /></div>
            <div><label htmlFor={`${prefix}-goal-title`}>目标标题</label><input id={`${prefix}-goal-title`} required maxLength={160} value={goalTitle} onChange={event => setGoalTitle(event.target.value)} placeholder="用一句话记录本阶段的目标" /></div>
          </div>
          <label htmlFor={`${prefix}-goal-description`}>目标说明（可选）</label><textarea id={`${prefix}-goal-description`} rows={2} maxLength={2000} value={goalDescription} onChange={event => setGoalDescription(event.target.value)} placeholder="补充范围或方式，请勿填写真实姓名、联系方式等敏感信息" />
          <div className="form-grid">
            <div><label htmlFor={`${prefix}-goal-starts`}>开始日期</label><input id={`${prefix}-goal-starts`} type="date" required value={goalStartsOn} onChange={event => setGoalStartsOn(event.target.value)} /></div>
            <div><label htmlFor={`${prefix}-goal-ends`}>结束日期</label><input id={`${prefix}-goal-ends`} type="date" required value={goalEndsOn} onChange={event => setGoalEndsOn(event.target.value)} /><small className="field-help">结束日期不得早于开始日期，跨度最长 180 天。</small></div>
          </div>
          {goalError && <p className="form-error" role="alert">{goalError}</p>}
          <div className="button-row"><button type="submit">创建阶段目标</button></div>
        </fieldset></form>}
        {goals.loading && <p>正在加载阶段目标…</p>}
        {goals.error && <p role="alert">阶段目标暂时不可用，请刷新后重试。</p>}
        {goals.data && !!goals.data.items.length && <div className="table-scroll" tabIndex={0} role="region" aria-label="班级阶段目标列表，可横向滚动"><table>
          <caption>{className} 的阶段目标；日期均为学校当地时间</caption>
          <thead><tr><th scope="col">科目</th><th scope="col">目标</th><th scope="col">时间范围</th><th scope="col">状态</th><th scope="col">记录人</th>{teacher && <th scope="col">操作</th>}</tr></thead>
          <tbody>{goals.data.items.map(row => <tr key={row.id} aria-label={`阶段目标：${row.title}`}>
            <th scope="row">{row.subject}</th>
            <td>{row.title}{row.description && <small>{row.description}</small>}</td>
            <td>{goalRange(row)}</td>
            <td><span className={`badge ${row.status === 'active' ? 'published' : 'withdrawn'}`}>{goalStatusNames[row.status]}</span></td>
            <td>{row.ownerName}</td>
            {teacher && <td><div className="button-row">
              {row.canClose && <button type="button" className="danger-quiet" disabled={action.locked} aria-label={`结束阶段目标：${row.title}`} onClick={() => closeGoal(row)}>结束目标</button>}
            </div></td>}
          </tr>)}</tbody>
        </table></div>}
        {goals.data && !goals.data.items.length && <div className="empty-state compact"><h3>暂无阶段目标</h3><p>{teacher ? '创建后会在这里显示，监护人也可以看到。' : '老师记录后会在这里显示。'}</p></div>}
      </div>

      <div className="workflow-section"><div className="section-heading"><div><h3>班级每日负担</h3><p className="muted">只读提示，不会自动改动作业</p></div></div>
        <div className="form-grid d3-filters">
          <div><label htmlFor={`${prefix}-burden-from`}>统计开始日期</label><input id={`${prefix}-burden-from`} type="date" required value={burdenFrom} onChange={event => setBurdenFrom(event.target.value)} /></div>
          <div><label htmlFor={`${prefix}-burden-to`}>统计结束日期</label><input id={`${prefix}-burden-to`} type="date" required value={burdenTo} onChange={event => setBurdenTo(event.target.value)} /><small className="field-help">一次最多查看 63 天。</small></div>
        </div>
        {burden.loading && <p>正在计算每日负担…</p>}
        {burden.error && <p role="alert">负担视图暂时不可用，请刷新后重试。</p>}
        {burden.data && <>
          <dl className="notice-meta"><div><dt>负担规则版本</dt><dd>{versionLabel(burden.data.policyVersion)}</dd></div><div><dt>参考阈值</dt><dd>每日 {burden.data.thresholdMinutes} 分钟</dd></div><div><dt>统计范围</dt><dd>{burden.data.dateFrom} 至 {burden.data.dateTo}</dd></div></dl>
          <p className="info-strip">某天各科预计时长合计超过参考阈值时，仅标记“冲突日”提示，需要老师自行判断并确认；系统不会自动修改、合并或撤回任何作业。</p>
          <BurdenTable view={burden.data} assignments={list.data?.items ?? []} />
        </>}
      </div>
    </>}
    {!selectedClass && <div className="empty-state compact"><h3>{teacher ? '请选择任教班级' : '请选择孩子'}</h3><p>{teacher ? '选择后显示作业列表、阶段目标与每日负担。' : '选择后只显示这个孩子的作业、阶段目标与私密反馈。'}</p></div>}

    <Modal open={!!assignment} title={assignment ? `私密反馈 · ${assignment.title}` : '私密反馈'}
      onClose={() => { setFeedbackId(''); setFeedbackStudent(''); setFeedbackText(''); }} size="large">
      {assignment && <div className="workflow-section">
        <p className="info-strip">私密反馈仅该学生的监护人与本班教师可见。其他家长和学生看不到这些内容，也不会被请求。</p>
        {teacher && <div><label htmlFor={`${prefix}-student`}>选择学生</label><select id={`${prefix}-student`} required value={feedbackStudent} onChange={event => { setFeedbackStudent(event.target.value); setFeedbackText(''); }}><option value="">请选择学生</option>{classStudents.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></div>}
        {!teacher && <p>正在查看 {child?.name} 的私密反馈。</p>}
        {feedbackStudentId
          ? <>
            {feedback.loading && <p>正在加载私密反馈…</p>}
            {feedback.error && <p role="alert">私密反馈暂时不可用，请刷新后重试。</p>}
            {feedback.data && !!feedback.data.items.length && <FeedbackTable list={feedback.data} studentName={feedbackStudentName} />}
            {feedback.data && !feedback.data.items.length && <div className="empty-state compact"><h3>暂无私密反馈</h3><p>还没有针对这位学生的书面反馈。</p></div>}
            {teacher && <form onSubmit={saveFeedback}><fieldset disabled={action.locked}>
              <label htmlFor={`${prefix}-feedback`}>私密反馈内容</label><RichTextEditor id={`${prefix}-feedback`} label="私密反馈内容" rows={4} required maxLength={2000} value={feedbackText} onChange={setFeedbackText} placeholder="只填写学习反馈，请勿填写真实姓名、联系方式等敏感信息" />
              <button type="submit">保存私密反馈</button>
            </fieldset></form>}
          </>
          : <p>请选择学生后查看或填写私密反馈。</p>}
      </div>}
    </Modal>

    <Modal open={!!scoreAssignment} title={scoreAssignment ? `作业成绩 · ${scoreAssignment.title}` : '作业成绩'}
      onClose={closeScores} size="large">
      {scoreAssignment && <div className="workflow-section">
        <p className="info-strip">{teacher
          ? '先预览核对，再确认导入；只对已发布作业导入成绩。同一位学生再次导入会更新原有成绩。'
          : '仅本人孩子成绩。其他学生的成绩不会显示，也不会被请求。'}</p>
        <div className="section-heading"><div><h3>已有成绩</h3><p className="muted">{scoreAssignment.className} · {scoreAssignment.title}</p></div><span className="badge">共 {scoreList.data?.items.length ?? 0} 条</span></div>
        {scoreList.loading && <p>正在加载成绩…</p>}
        {scoreList.error && <p role="alert">成绩暂时不可用，请刷新后重试。</p>}
        {scoreList.data && !!scoreList.data.items.length && <ScoreTable list={scoreList.data} />}
        {scoreList.data && !scoreList.data.items.length && <div className="empty-state compact"><h3>暂无成绩</h3><p>{teacher ? '预览并确认导入后，成绩会显示在这里。' : '老师录入成绩后会显示在这里。'}</p></div>}
        {teacher && scoreAssignment.status !== 'published' && <p className="info-strip">作业已撤回，不能再导入成绩；已有成绩仍可查看。</p>}
        {teacher && scoreAssignment.status === 'published' && <form onSubmit={previewScores}><fieldset disabled={action.locked}>
          <label htmlFor={`${prefix}-score-text`}>成绩文本</label>
          <textarea id={`${prefix}-score-text`} rows={6} maxLength={20000} value={scoreText}
            onChange={event => { setScoreText(event.target.value); setScorePreview(null); setScoreError(''); setScoreRequested(false); }}
            placeholder={'每行一位学生，例如：\n王小明,95,完成认真\n李小红,88'} />
          <small className="field-help">每行“学生姓名,分数”，评语可选，放在分数后面；一次最多 200 行。</small>
          {scoreError && <p className="form-error" role="alert">{scoreError}</p>}
          {scoreActionError && <p className="form-error" role="alert">{scoreActionError.message}</p>}
          <div className="button-row"><button type="submit">预览成绩</button></div>
        </fieldset></form>}
        {teacher && scorePreview && <>
          {!!scorePreview.errors.length && <div className="workflow-section" role="alert">
            <h4>需要修改的行（{scorePreview.errors.length} 条）</h4>
            <ul className="privacy-items">{scorePreview.errors.map((issue, index) => <li key={`${issue.line}-${index}`}>第 {issue.line} 行：{issue.message}</li>)}</ul>
            <p>存在错误行，本次不能导入；修改后请重新预览。</p>
          </div>}
          {!!scorePreview.rows.length && <ScorePreviewTable preview={scorePreview} />}
          {!scorePreview.rows.length && !scorePreview.errors.length && <p className="info-strip">没有可导入的成绩行。</p>}
          <div className="button-row"><button type="button" disabled={!scorePreview.ready || action.locked} onClick={importScores}>确认导入</button></div>
          <small className="field-help">确认后才会写入成绩；预览不会保存任何内容。</small>
        </>}
      </div>}
    </Modal>
  </section>;
}
