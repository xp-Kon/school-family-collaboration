import { useId, useState } from 'react';
import type { ExportJobList, ExportJobState, ExportJobView } from '../../../packages/contracts/src';
import type { NoticesProps } from './Notices';
import { useResource } from './api';
import { dateOnly, schoolPath } from './ui';

const kindLabels: Record<string, string> = { class_roster: '班级名册', attendance_summary: '考勤汇总' };
const stateLabels: Record<ExportJobState, string> = { queued: '排队中', ready: '已就绪', delivered: '已交付', failed: '失败' };

// 每次下载都会按当前任课关系重新鉴权，教师的权限被撤销后链接立即失效
export function Exports({ session, membership, context, action, onUnauthorized, announce }: NoticesProps) {
  const prefix = useId();
  const [kind, setKind] = useState<'class_roster' | 'attendance_summary'>('class_roster');
  const [classId, setClassId] = useState('');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const authorizedClasses = context.classes.filter(item => membership.classIds.includes(item.id));
  const list = useResource<ExportJobList>(`${schoolPath(membership.schoolId)}/export-jobs?limit=20`, onUnauthorized);
  const className = (id: string) => context.classes.find(item => item.id === id)?.name ?? '未知班级';
  const submitButton = <button type="submit">提交导出任务</button>;
  const retry = (row: ExportJobView) => action.run<unknown>({ path: `${schoolPath(membership.schoolId)}/export-jobs`, csrf: session.csrfToken, label: '重新提交导出任务',
    body: { kind: row.kind, classId: row.scope.classId, ...(row.scope.dateFrom && row.scope.dateTo ? { dateFrom: row.scope.dateFrom, dateTo: row.scope.dateTo } : {}) },
    onSuccess: () => { list.reload(); announce('已重新提交导出任务；下载仍会重新核对权限。'); } });
  return <section className="panel">
    <p className="info-strip">按类型只导出必要字段：名册仅含学生编号、班级名和姓名；考勤汇总仅含每日分类计数。下载时重新核对任教权限，撤权后立即失效。</p>
    <form onSubmit={event => {
      event.preventDefault();
      action.run<unknown>({ path: `${schoolPath(membership.schoolId)}/export-jobs`, csrf: session.csrfToken, label: '创建导出任务',
        body: { kind, classId, ...(kind === 'attendance_summary' ? { dateFrom, dateTo } : {}) },
        onSuccess: () => { setClassId(''); setDateFrom(''); setDateTo(''); list.reload(); announce('导出任务已创建。下载时会再次核对任教权限，撤权后立即失效。'); } });
    }}><fieldset disabled={action.locked || !authorizedClasses.length}>
      <div className="form-grid">
        <div><label htmlFor={`${prefix}-kind`}>导出类型</label><select id={`${prefix}-kind`} value={kind} onChange={event => setKind(event.target.value as typeof kind)}>
          <option value="class_roster">班级名册</option>
          <option value="attendance_summary">考勤汇总</option>
        </select></div>
        <div>
          <label htmlFor={`${prefix}-class`}>授权班级</label>
          <div className={kind === 'attendance_summary' ? undefined : 'field-with-action'}>
            <select id={`${prefix}-class`} required value={classId} onChange={event => setClassId(event.target.value)}>
              <option value="">请选择班级</option>{authorizedClasses.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
            </select>
            {kind !== 'attendance_summary' && submitButton}
          </div>
        </div>
      </div>
      {kind === 'attendance_summary' && <>
        <div className="form-grid">
          <div><label htmlFor={`${prefix}-from`}>开始日期</label><input id={`${prefix}-from`} type="date" required value={dateFrom} onChange={event => setDateFrom(event.target.value)} /></div>
          <div>
            <label htmlFor={`${prefix}-to`}>结束日期</label>
            <div className="field-with-action">
              <input id={`${prefix}-to`} type="date" required value={dateTo} onChange={event => setDateTo(event.target.value)} />
              {submitButton}
            </div>
          </div>
        </div>
        <small className="field-help">汇总区间最长 62 天；名册导出不含日期区间。</small>
      </>}
    </fieldset></form>
    {!authorizedClasses.length && <p>当前没有可导出的授权班级。</p>}
    <div className="section-heading"><h3>导出任务列表</h3></div>
    {list.data && !!list.data.items.length && <div className="table-scroll" tabIndex={0} role="region" aria-label="信息导出任务列表"><table><caption>仅显示本人创建或本校教师范围内的任务元数据；导出内容不在列表中展示</caption><thead><tr><th scope="col">类型</th><th scope="col">范围</th><th scope="col">状态</th><th scope="col">版本</th><th scope="col">操作</th></tr></thead><tbody>{list.data.items.map(row => <tr key={row.id}>
      <th scope="row">{kindLabels[row.kind]}</th>
      <td>{className(row.scope.classId)}{row.scope.dateFrom && row.scope.dateTo && <small> · {dateOnly(row.scope.dateFrom)} 至 {dateOnly(row.scope.dateTo)}</small>}</td>
      <td><span className={`badge ${row.state === 'ready' || row.state === 'delivered' ? 'published' : row.state === 'failed' ? 'withdrawn' : 'draft'}`}>{stateLabels[row.state]}</span></td>
      <td>{row.version}</td>
      <td><div className="button-row"><a className="secondary" href={`/v1/schools/${encodeURIComponent(membership.schoolId)}/export-jobs/${encodeURIComponent(row.id)}/download`} download aria-label={`下载${kindLabels[row.kind]}导出文件`}>下载 CSV</a>{row.state === 'failed' && <button type="button" className="secondary" disabled={action.locked} onClick={() => retry(row)}>重试</button>}</div></td>
    </tr>)}</tbody></table></div>}
    {list.data && !list.data.items.length && <div className="empty-state compact"><h3>暂无导出任务</h3><p>提交后会在此显示任务状态与下载入口。</p></div>}
    {list.loading && <p>正在加载导出任务…</p>}
    {list.error && <p role="alert">导出任务列表暂时不可用，请刷新重试。</p>}
  </section>;
}
