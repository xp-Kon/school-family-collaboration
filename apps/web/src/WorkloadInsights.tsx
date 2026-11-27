import { useId, useState, type FormEvent } from 'react';
import {
  workloadInsightsPolicy, type WorkloadBudgetView, type WorkloadConflictReviewView,
  type WorkloadInsights as WorkloadInsightsView, type WorkloadRuleSandboxResult,
} from '../../../packages/contracts/src/workloadInsights';
import type { NoticesProps } from './Notices';
import { asError, request, useAction, useResource, type RequestError } from './api';
import { ActionFeedback, dateOnly, ErrorPanel, Loading, schoolPath } from './ui';

const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' })
  .format(new Date());

// 预算和沙箱都只是参考，不会拦截作业，也不会从沙箱写回
export function WorkloadInsights({ session, membership, context, action, onUnauthorized, announce }: NoticesProps) {
  const prefix = useId();
  const base = schoolPath(membership.schoolId);
  const teacher = membership.capability === 'teacher';
  const [windowDays, setWindowDays] = useState(7);
  const view = useResource<WorkloadInsightsView>(`${base}/workload-insights?windowDays=${windowDays}`, onUnauthorized);
  const data = view.data;

  const [budgetClass, setBudgetClass] = useState('');
  const [budgetMinutes, setBudgetMinutes] = useState('300');
  const [budgetBusy, setBudgetBusy] = useState(false);
  const [budgetError, setBudgetError] = useState<RequestError | null>(null);
  const [conflictClass, setConflictClass] = useState('');
  const [conflictDate, setConflictDate] = useState(today());
  const [conflictNote, setConflictNote] = useState('');
  const [sandboxThreshold, setSandboxThreshold] = useState('90');
  const [sandboxWindow, setSandboxWindow] = useState(7);
  const [sandbox, setSandbox] = useState<WorkloadRuleSandboxResult | null>(null);
  const openAction = useAction(onUnauthorized);
  const confirmAction = useAction(onUnauthorized);
  const sandboxAction = useAction(onUnauthorized);

  const classes = context.classes;
  const selectedBudget = data?.budgets.find(entry => entry.classId === budgetClass);

  async function saveBudget(event: FormEvent) {
    event.preventDefault();
    if (!budgetClass || budgetBusy) return;
    setBudgetBusy(true);
    setBudgetError(null);
    try {
      const saved = await request<WorkloadBudgetView>(`${base}/workload-budgets/${encodeURIComponent(budgetClass)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': session.csrfToken, 'Idempotency-Key': crypto.randomUUID() },
        body: JSON.stringify({
          expectedVersion: selectedBudget?.version ?? 0,
          weeklyMinutes: Number(budgetMinutes),
        }),
      });
      announce(`已记录班级每周作业参考预算 ${saved.weeklyMinutes} 分钟（第 ${saved.version} 版）。这是协商参考，不会自动限制或调整作业。`);
      view.reload();
    } catch (cause) {
      const failure = asError(cause);
      setBudgetError(failure);
      if (failure.status === 401) onUnauthorized();
      else if (failure.status === 409) view.reload();
    } finally {
      setBudgetBusy(false);
    }
  }

  function openReview(event: FormEvent) {
    event.preventDefault();
    openAction.run<WorkloadConflictReviewView>({
      path: `${base}/workload-conflicts`, csrf: session.csrfToken, label: '登记冲突日复核',
      body: { classId: conflictClass, conflictDate, note: conflictNote.trim() },
      onSuccess: () => {
        setConflictNote('');
        view.reload();
        announce('冲突日复核已登记为待复核；需要另一位任课教师确认后才成为已确认记录，不会修改任何作业。');
      },
    });
  }

  function confirmReview(review: WorkloadConflictReviewView) {
    confirmAction.run<WorkloadConflictReviewView>({
      path: `${base}/workload-conflicts/${encodeURIComponent(review.id)}/confirm`,
      csrf: session.csrfToken, label: '确认冲突日复核',
      body: { expectedVersion: review.version },
      onSuccess: () => {
        view.reload();
        announce('已由第二位任课教师确认该冲突日复核记录；记录只作沟通依据，不会自动调整作业。');
      },
    });
  }

  function runSandbox(event: FormEvent) {
    event.preventDefault();
    sandboxAction.run<WorkloadRuleSandboxResult>({
      path: `${base}/admin/rules/sandbox`, csrf: session.csrfToken, label: '模拟规则',
      body: { thresholdMinutes: Number(sandboxThreshold), windowDays: Number(sandboxWindow) },
      onSuccess: result => {
        setSandbox(result);
        announce('规则模拟完成：结果只用于讨论，不会应用，也不会写入任何数据。');
      },
    });
  }

  const graph = data?.conflictGraph ?? null;
  return <section className="panel" aria-label="作业负担洞察与规则沙箱区" aria-busy={view.loading}>
    <p className="info-strip">{workloadInsightsPolicy.privacyNotice}</p>
    <div className="toolbar">
      <span className="muted">{data
        ? `${data.scope === 'school' ? '全校' : '任教班级'}范围 · 统计窗口 ${data.windowStart} 至 ${data.windowEnd} · 阈值 ${data.thresholdMinutes} 分钟（按下限计）`
        : '只汇总当前授权范围内的班级级数据。'}</span>
      <label htmlFor={`${prefix}-window`}>统计窗口
        <select id={`${prefix}-window`} value={windowDays}
          onChange={event => setWindowDays(Number(event.target.value))}>
          <option value="7">未来 7 天</option>
          <option value="14">未来 14 天</option>
          <option value="30">未来 30 天</option>
        </select>
      </label>
    </div>
    {view.loading && <Loading text="正在汇总班级级作业负担…" />}
    {view.error && <ErrorPanel error={view.error} retry={view.reload} />}
    {data && <>
      <section className="workflow-section" aria-labelledby={`${prefix}-classes`}>
        <div className="section-heading">
          <div>
            <span className="eyebrow">班级级聚合</span>
            <h3 id={`${prefix}-classes`}>作业量与冲突日</h3>
            <p className="muted">按已发布作业的完成窗口确定性摊到每天；只做汇总提示，不评价个人。</p>
          </div>
          <span className="badge withdrawn">{data.classes.length} 个班</span>
        </div>
        {!data.classes.length
          ? <div className="empty-state compact">
            <h3>当前没有达到 5 名在读学生且可见的班级</h3>
            <p>少于 5 名在读学生的班级只计入下方抑制计数，不显示名称或明细。</p>
          </div>
          : <div className="table-scroll" tabIndex={0} role="region" aria-label="班级作业负担聚合表，可横向滚动">
            <table>
              <caption>班级级聚合；平均分钟为窗口内每日下限/上限均值，冲突日为下限超过 {data.thresholdMinutes} 分钟的日子。</caption>
              <thead><tr>
                <th scope="col">班级</th><th scope="col">在读学生</th><th scope="col">作业数</th>
                <th scope="col">科目数</th><th scope="col">日均分钟（下限/上限）</th><th scope="col">冲突日</th>
              </tr></thead>
              <tbody>{data.classes.map(row => <tr key={row.classId}>
                <th scope="row">{row.className}</th>
                <td>{row.studentCount}</td>
                <td>{row.assignmentCount}</td>
                <td>{row.subjectCount}</td>
                <td>{row.minutesMinAvgPerDay} / {row.minutesMaxAvgPerDay}</td>
                <td><span className="badge withdrawn">{row.conflictDayCount} 天</span></td>
              </tr>)}</tbody>
            </table>
          </div>}
        <p className="fine-print">抑制班级：{data.suppressedClassCount} 个（少于 {workloadInsightsPolicy.minCohortSize} 名在读学生，只计数不列名，不输出学生编号或姓名）。{workloadInsightsPolicy.noAutoAdjust}</p>
      </section>

      {graph && graph.edges.length > 0 && <section className="workflow-section conflict-graph" aria-labelledby={`${prefix}-graph`}>
        <div className="section-heading">
          <div>
            <span className="eyebrow">关系图</span>
            <h3 id={`${prefix}-graph`}>班级与冲突日关系图</h3>
            <p className="muted">左侧是班级，右侧是日期；连线表示该班当天按分钟下限超过 {graph.thresholdMinutes} 分钟。图只帮助教师协商，不会自动改动作业或排名。</p>
          </div>
          <span className="badge withdrawn">{graph.edges.length} 条关系</span>
        </div>
        <div className="table-scroll" tabIndex={0} role="region" aria-label="班级与冲突日关系图，可横向滚动">
          <svg viewBox={`0 0 560 ${Math.max(140, Math.max(graph.classes.length, graph.dates.length) * 30 + 40)}`}
            role="img" aria-label={`关系图：${graph.classes.length} 个班级、${graph.dates.length} 个冲突日期、${graph.edges.length} 条连线`}>
            {graph.edges.map((edge, index) => {
              const classRow = Math.max(0, graph.classes.findIndex(item => item.classId === edge.classId));
              const dateRow = Math.max(0, graph.dates.indexOf(edge.date));
              return <line key={`${edge.classId}-${edge.date}-${index}`} x1="150" y1={24 + classRow * 30}
                x2="400" y2={24 + dateRow * 30} strokeWidth={Math.min(4, 1 + Math.floor(edge.minutesMin / 120))} opacity="0.65" />;
            })}
            {graph.classes.map((item, index) => <text key={item.classId} x="8" y={28 + index * 30}>{item.className.slice(0, 12)}</text>)}
            {graph.dates.map((date, index) => <text key={date} x="552" y={28 + index * 30} textAnchor="end">{date.slice(5)}</text>)}
          </svg>
        </div>
        <ul className="graph-edges">
          {graph.edges.slice(0, 10).map(edge => <li key={`${edge.classId}-${edge.date}`}>
            {edge.className} · {dateOnly(edge.date)}：{edge.minutesMin}–{edge.minutesMax} 分钟
          </li>)}
        </ul>
        {graph.truncated && <p className="fine-print">关系较多，图中只显示有界的部分；完整班级聚合见上表。</p>}
      </section>}

      <section className="workflow-section" aria-labelledby={`${prefix}-budget`}>
        <div className="section-heading">
          <div>
            <span className="eyebrow">协商参考</span>
            <h3 id={`${prefix}-budget`}>班级每周作业分钟预算</h3>
            <p className="muted">{workloadInsightsPolicy.budgetNotice}</p>
          </div>
        </div>
        {teacher && <form className="stack-form" onSubmit={saveBudget}>
          <label htmlFor={`${prefix}-budget-class`}>班级
            <select id={`${prefix}-budget-class`} value={budgetClass} required
              onChange={event => { setBudgetClass(event.target.value); setBudgetError(null); }}>
              <option value="">请选择任课班级</option>
              {classes.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
            </select>
          </label>
          <label htmlFor={`${prefix}-budget-minutes`}>每周参考分钟（{workloadInsightsPolicy.budgetMinMinutes}–{workloadInsightsPolicy.budgetMaxMinutes}）
            <input id={`${prefix}-budget-minutes`} type="number" min={workloadInsightsPolicy.budgetMinMinutes}
              max={workloadInsightsPolicy.budgetMaxMinutes} value={budgetMinutes} required
              onChange={event => setBudgetMinutes(event.target.value)} />
          </label>
          <p className="muted">当前版本：{selectedBudget ? `第 ${selectedBudget.version} 版，${selectedBudget.weeklyMinutes} 分钟` : '尚未设置，保存后创建第 1 版'}</p>
          {budgetError && <ErrorPanel error={budgetError} />}
          <button type="submit" disabled={budgetBusy || !budgetClass}>{budgetBusy ? '正在保存…' : '保存参考预算'}</button>
        </form>}
        {data.budgets.length
          ? <div className="table-scroll" tabIndex={0} role="region" aria-label="班级预算表，可横向滚动">
            <table>
              <caption>预算只作教师协商参考，不会作为发布作业的硬性拦截条件。</caption>
              <thead><tr><th scope="col">班级</th><th scope="col">每周分钟</th><th scope="col">版本</th><th scope="col">更新人</th><th scope="col">更新时间</th></tr></thead>
              <tbody>{data.budgets.map(row => <tr key={row.classId}>
                <th scope="row">{row.className}</th>
                <td>{row.weeklyMinutes}</td>
                <td>{row.version}</td>
                <td>{row.updatedByName}</td>
                <td>{dateOnly(row.updatedAt.slice(0, 10))}</td>
              </tr>)}</tbody>
            </table>
          </div>
          : <div className="empty-state compact"><h3>尚未设置参考预算</h3><p>没有预算记录就是“没有”，不会用推测值补齐，也不会自动生成限制。</p></div>}
      </section>

      <section className="workflow-section" aria-labelledby={`${prefix}-reviews`}>
        <div className="section-heading">
          <div>
            <span className="eyebrow">双人复核</span>
            <h3 id={`${prefix}-reviews`}>冲突日复核记录</h3>
            <p className="muted">同一班级同一日期只有一条记录；登记人不能确认自己的记录，必须由另一位任课教师确认。没有删除入口。</p>
          </div>
          <span className="badge withdrawn">{data.reviews.length} 条</span>
        </div>
        {teacher && <form className="stack-form" onSubmit={openReview}>
          <label htmlFor={`${prefix}-conflict-class`}>班级
            <select id={`${prefix}-conflict-class`} value={conflictClass} required
              onChange={event => setConflictClass(event.target.value)}>
              <option value="">请选择任课班级</option>
              {classes.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
            </select>
          </label>
          <label htmlFor={`${prefix}-conflict-date`}>冲突日期
            <input id={`${prefix}-conflict-date`} type="date" value={conflictDate} required
              onChange={event => setConflictDate(event.target.value)} />
          </label>
          <label htmlFor={`${prefix}-conflict-note`}>登记说明（1–500 字）
            <textarea id={`${prefix}-conflict-note`} value={conflictNote} maxLength={500} required
              onChange={event => setConflictNote(event.target.value)} placeholder="仅记录协商所需的最少信息，不写学生个人情况。" />
          </label>
          <button type="submit" disabled={openAction.busy || !conflictClass || !conflictNote.trim()}>
            {openAction.busy ? '正在登记…' : '登记冲突日复核'}
          </button>
          <ActionFeedback action={openAction} refresh={view.reload} />
        </form>}
        {data.reviews.length
          ? <div className="table-scroll" tabIndex={0} role="region" aria-label="冲突日复核表，可横向滚动">
            <table>
              <caption>待复核记录需要另一位任课教师确认；确认只形成沟通依据，不修改作业。</caption>
              <thead><tr><th scope="col">班级</th><th scope="col">日期</th><th scope="col">状态</th><th scope="col">登记人 / 说明</th><th scope="col">确认人</th><th scope="col">操作</th></tr></thead>
              <tbody>{data.reviews.map(row => <tr key={row.id}>
                <th scope="row">{row.className}</th>
                <td>{dateOnly(row.conflictDate)}<small>{row.conflictDate}</small></td>
                <td><span className="badge withdrawn">{row.state === 'confirmed' ? '已确认' : '待复核'}</span></td>
                <td>{row.openedByName}<small>{row.openedNote}</small></td>
                <td>{row.confirmedByName ?? '尚未确认'}</td>
                <td>{row.canConfirm
                  ? <button type="button" className="secondary" disabled={confirmAction.busy}
                    onClick={() => confirmReview(row)}>由我确认（第 {row.version} 版）</button>
                  : <small>{row.state === 'confirmed' ? '已双人确认' : '需另一位任课教师确认'}</small>}</td>
              </tr>)}</tbody>
            </table>
          </div>
          : <div className="empty-state compact"><h3>当前窗口没有冲突日复核记录</h3><p>登记后先显示为待复核，必须由另一位任课教师确认。</p></div>}
        <ActionFeedback action={confirmAction} refresh={view.reload} />
      </section>

      <section className="workflow-section" aria-labelledby={`${prefix}-sandbox`}>
        <div className="section-heading">
          <div>
            <span className="eyebrow">IN-05 规则沙箱</span>
            <h3 id={`${prefix}-sandbox`}>只模拟不应用</h3>
            <p className="muted">{workloadInsightsPolicy.sandboxNotice}</p>
          </div>
          <span className="badge withdrawn">不会应用</span>
        </div>
        {teacher && <form className="stack-form" onSubmit={runSandbox}>
          <label htmlFor={`${prefix}-sandbox-threshold`}>拟议阈值（{workloadInsightsPolicy.sandboxMinThresholdMinutes}–{workloadInsightsPolicy.sandboxMaxThresholdMinutes} 分钟）
            <input id={`${prefix}-sandbox-threshold`} type="number"
              min={workloadInsightsPolicy.sandboxMinThresholdMinutes}
              max={workloadInsightsPolicy.sandboxMaxThresholdMinutes}
              value={sandboxThreshold} required onChange={event => setSandboxThreshold(event.target.value)} />
          </label>
          <label htmlFor={`${prefix}-sandbox-window`}>模拟窗口
            <select id={`${prefix}-sandbox-window`} value={sandboxWindow}
              onChange={event => setSandboxWindow(Number(event.target.value))}>
              <option value="7">未来 7 天</option>
              <option value="14">未来 14 天</option>
              <option value="30">未来 30 天</option>
            </select>
          </label>
          <button type="submit" disabled={sandboxAction.busy}>{sandboxAction.busy ? '正在模拟…' : '运行模拟（不会应用）'}</button>
          <ActionFeedback action={sandboxAction} refresh={() => setSandbox(null)} />
        </form>}
        {sandbox && <div role="status" className="workflow-section">
          <p className="info-strip">{sandbox.notice}</p>
          <dl className="preview-stats">
            <div><dt>模拟受影响班级日</dt><dd>{sandbox.affectedClassDays}<small>个</small></dd></div>
            <div><dt>涉及班级</dt><dd>{sandbox.classesAffected}<small>个</small></dd></div>
            <div><dt>拟议阈值</dt><dd>{sandbox.thresholdMinutes}<small>分钟</small></dd></div>
            <div><dt>模拟标记</dt><dd>{sandbox.simulated ? '仅模拟' : '未知'}<small>未应用</small></dd></div>
          </dl>
          <p className="fine-print">窗口 {sandbox.windowStart} 至 {sandbox.windowEnd}；结果不会写入数据库，也不会生成复核记录或通知。</p>
          {sandbox.sample.length > 0 && <div className="table-scroll" tabIndex={0} role="region" aria-label="模拟结果样例表，可横向滚动">
            <table>
              <caption>仅列出前 10 个受影响班级日作为样例，完整结果不会被保存。</caption>
              <thead><tr><th scope="col">班级</th><th scope="col">日期</th><th scope="col">分钟下限</th><th scope="col">分钟上限</th></tr></thead>
              <tbody>{sandbox.sample.map(row => <tr key={`${row.classId}-${row.date}`}>
                <th scope="row">{row.className}</th><td>{dateOnly(row.date)}<small>{row.date}</small></td>
                <td>{row.minutesMin}</td><td>{row.minutesMax}</td>
              </tr>)}</tbody>
            </table>
          </div>}
        </div>}
      </section>
      <p className="fine-print">统计与沙箱都不会自动调整作业、改派事项或评价个人；预算仅作协商参考。未授权的内容不计入统计，也不会显示成 0。</p>
    </>}
  </section>;
}