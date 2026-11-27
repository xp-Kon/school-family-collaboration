import { useId, useRef, useState } from 'react';
import type { ImportAnalysis, ImportJobList, ImportJobStatus, ImportJobView } from '../../../packages/contracts/src';
import { importPolicy } from '../../../packages/contracts/src';
import type { NoticesProps } from './Notices';
import { useResource } from './api';
import { dateTime, schoolPath } from './ui';

const jobStatusNames: Record<ImportJobStatus, string> = { applied: '已完成', failed: '失败' };

/** 一行姓名对应一行；中间的空行发一个空格，服务端才能按原下标报成可修复的行错误 */
function buildRows(text: string): { name: string }[] {
  const lines = text.split(/\r?\n/);
  while (lines.length && !lines[lines.length - 1]!.trim()) lines.pop();
  return lines.map(line => ({ name: line.trim() || ' ' }));
}
const snapshotKey = (classId: string, rows: { name: string }[]) => JSON.stringify({ classId, rows });

// 先分析再提交，提交时带同一份预览哈希，服务端才允许落库
export function Imports({ session, membership, context, action, onUnauthorized, announce }: NoticesProps) {
  const prefix = useId();
  const base = `${schoolPath(membership.schoolId)}/import-jobs`;
  const authorizedClasses = context.classes.filter(item => membership.classIds.includes(item.id));
  const [classId, setClassId] = useState('');
  const [text, setText] = useState('');
  const [formError, setFormError] = useState('');
  const [formErrorField, setFormErrorField] = useState<'' | 'class' | 'names'>('');
  const [analysis, setAnalysis] = useState<ImportAnalysis | null>(null);
  const [analyzedKey, setAnalyzedKey] = useState('');
  const [lastJob, setLastJob] = useState<ImportJobView | null>(null);
  const [cursors, setCursors] = useState<string[]>([]);
  const cursor = cursors[cursors.length - 1];
  const list = useResource<ImportJobList>(`${base}?limit=10${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`, onUnauthorized);
  const classRef = useRef<HTMLSelectElement>(null);
  const namesRef = useRef<HTMLTextAreaElement>(null);
  const rows = buildRows(text);
  const stale = !!analysis && analyzedKey !== snapshotKey(classId, rows);
  const conflict = action.error?.status === 409;
  const ordinalBase = cursors.length * 10;
  const className = (id: string) => context.classes.find(item => item.id === id)?.name ?? '未知班级';

  function analyze() {
    if (!classId) { setFormErrorField('class'); setFormError('请先选择任教班级。'); classRef.current?.focus(); return; }
    if (!rows.length) { setFormErrorField('names'); setFormError('请先粘贴学生名单，每行一个姓名。'); namesRef.current?.focus(); return; }
    if (rows.length > importPolicy.maxRows) { setFormErrorField('names'); setFormError(`一次最多 ${importPolicy.maxRows} 行，请分批导入。`); namesRef.current?.focus(); return; }
    if (rows.some(row => row.name.trim().length > importPolicy.maxNameLength)) { setFormErrorField('names'); setFormError(`每个姓名最多 ${importPolicy.maxNameLength} 个字符，请核对后重新粘贴。`); namesRef.current?.focus(); return; }
    setFormError(''); setFormErrorField('');
    setAnalysis(null);
    setAnalyzedKey('');
    const key = snapshotKey(classId, rows);
    action.run<ImportAnalysis>({ path: `${base}/analyze`, csrf: session.csrfToken, label: '分析名单',
      body: { classId, rows },
      onSuccess: response => { setAnalysis(response); setAnalyzedKey(key); } });
  }
  function commit() {
    if (!analysis) return;
    action.run<ImportJobView>({ path: base, csrf: session.csrfToken, label: '确认导入名单',
      body: { classId, rows, previewHash: analysis.previewHash },
      onSuccess: job => {
        setLastJob(job);
        setAnalysis(null);
        setAnalyzedKey('');
        setText('');
        list.reload();
        announce('导入任务已完成，历史记录已刷新；导入的姓名不在任务列表中展示。');
      } });
  }
  function clearDraft() {
    setText('');
    setAnalysis(null);
    setAnalyzedKey('');
    setFormError('');
  }

  return <section className="panel">
    <div className="info-strip info-strip-stack">
      <p>仅导入本班学生姓名，导入前必须分析并核对。</p>
      <p>分两步完成：先分析预检，只显示将创建、同名跳过与错误行，不写入任何数据；确认后才创建学生记录并生成导入任务。同一批次中重复的姓名只保留第一条，其余逐行列出跳过原因。一次最多 {importPolicy.maxRows} 行，每行一个姓名。</p>
    </div>

    <form className="confirmation" onSubmit={event => { event.preventDefault(); analyze(); }}>
      <h3>第一步：选择班级并分析名单</h3>
      <fieldset disabled={action.locked || !authorizedClasses.length}>
        <label htmlFor={`${prefix}-class`}>任教班级</label>
        <select id={`${prefix}-class`} ref={classRef} required value={classId} onChange={event => { setClassId(event.target.value); setAnalysis(null); setAnalyzedKey(''); }} aria-invalid={formErrorField === 'class'} aria-describedby={formErrorField === 'class' ? `${prefix}-error` : undefined}>
          <option value="">请选择任教班级</option>{authorizedClasses.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
        <label htmlFor={`${prefix}-names`}>学生名单</label>
        <textarea id={`${prefix}-names`} ref={namesRef} rows={9} value={text} onChange={event => setText(event.target.value)} placeholder={'每行一个姓名，例如：\n王小明\n李小红'} aria-describedby={`${prefix}-help`} aria-invalid={formErrorField === 'names'} />
        <small id={`${prefix}-help`} className="field-help">每行一个姓名，最多 {importPolicy.maxRows} 行；只填本班学生姓名，分析阶段不会写入数据。</small>
        {formError && <p id={`${prefix}-error`} className="form-error" role="alert">{formError}</p>}
        <div className="button-row">
          <button type="submit">分析名单</button>
          {(text || analysis) && <button type="button" className="secondary" onClick={clearDraft}>清空名单</button>}
        </div>
      </fieldset>
    </form>
    {!authorizedClasses.length && <p>当前没有可导入的任教班级，无法分析名单。</p>}

    {stale && <p className="info-strip">分析后名单或班级有改动，重新分析即可覆盖本次结果；确认导入已暂时不可用。</p>}
    {conflict && <div className="info-strip" role="alert"><strong>内容已变化，请重新分析</strong><p>名单或班级在分析后被改动，本次没有写入任何学生。重新分析即可覆盖本次结果。</p></div>}

    {analysis && <section className="confirmation" aria-label="名单分析结果">
      <h3>第二步：核对分析结果</h3>
      <p>将创建 {analysis.willCreate} 条；同名跳过 {analysis.skipped.length} 条；错误行 {analysis.errors.length} 条。</p>
      {!!analysis.skipped.length && <><h4>同名跳过（{analysis.skipped.length} 条，只保留首次出现）</h4><ul className="privacy-items">{analysis.skipped.map(issue => <li key={issue.index}>第 {issue.index + 1} 行：{issue.reason}</li>)}</ul></>}
      {!!analysis.errors.length && <><h4>错误行（{analysis.errors.length} 条）</h4><ul className="privacy-items">{analysis.errors.map(issue => <li key={issue.index}>第 {issue.index + 1} 行：{issue.reason}</li>)}</ul>
        <p className="info-strip">存在错误行，本次不能导入；请修改名单后重新分析。</p></>}
      {!analysis.errors.length && !analysis.willCreate && <p className="info-strip">没有需要创建的新姓名，无需导入。</p>}
      <div className="button-row">
        <button type="button" disabled={action.locked || stale || analysis.willCreate === 0 || analysis.errors.length > 0} onClick={commit}>确认导入</button>
        <button type="button" className="secondary" disabled={action.locked} onClick={() => { setAnalysis(null); setAnalyzedKey(''); }}>放弃本次分析</button>
      </div>
    </section>}

    <div aria-live="polite">{lastJob && <div className="success-strip"><strong>导入任务已完成（{jobStatusNames[lastJob.status]}）</strong><p>已创建 {lastJob.createdCount} 条学生记录，跳过 {lastJob.skippedCount} 条。</p>
      <p>本次批次已写入导入历史，只保存计数，不保存导入的姓名。</p></div>}</div>

    <div className="section-heading"><h3>导入历史</h3>
      {(list.data?.nextCursor || cursors.length > 0) && <div className="button-row">
        {list.data?.nextCursor && <button type="button" className="secondary" onClick={() => setCursors(values => [...values, list.data!.nextCursor!])}>加载更多（较早记录）</button>}
        {cursors.length > 0 && <button type="button" className="secondary" onClick={() => setCursors([])}>返回第一页</button>}
      </div>}
    </div>
    {list.data && !!list.data.items.length && <div className="table-scroll" tabIndex={0} role="region" aria-label="导入任务列表"><table>
      <caption>仅显示每次导入的计数，不展示导入的姓名；每页最多 10 条</caption>
      <thead><tr><th scope="col">批次</th><th scope="col">班级</th><th scope="col">提交行数</th><th scope="col">创建</th><th scope="col">跳过</th><th scope="col">状态</th></tr></thead>
      <tbody>{list.data.items.map((row, index) => <tr key={row.id}>
        <th scope="row">第 {ordinalBase + index + 1} 批<small>{dateTime(row.createdAt)}</small></th>
        <td>{className(row.classId)}</td>
        <td>{row.rowCount}</td><td>{row.createdCount}</td><td>{row.skippedCount}</td>
        <td><span className={`badge ${row.status === 'applied' ? 'published' : 'withdrawn'}`}>{jobStatusNames[row.status]}</span></td>
      </tr>)}</tbody></table></div>}
    {list.data && !list.data.items.length && <div className="empty-state compact"><h3>暂无导入记录</h3><p>确认导入后会在这里显示任务与创建数量。</p></div>}
    {list.loading && <p className="loading" role="status">正在加载导入记录…</p>}
    {list.error && <p role="alert">导入记录暂时不可用，请刷新重试。</p>}
  </section>;
}