import { useId, useState } from 'react';
import type { WorkloadSummary } from '../../../packages/contracts/src';
import { workloadPolicy } from '../../../packages/contracts/src';
import type { NoticesProps } from './Notices';
import { useResource } from './api';
import { dateOnly, ErrorPanel, Loading, schoolPath } from './ui';
import { schoolDateTime } from './schoolTime';

// 只做汇总：计数和作业冲突日，不审批、不调课、不给任何人排名
export function Workload({ membership, onUnauthorized }: NoticesProps) {
  const prefix = useId();
  const [windowDays, setWindowDays] = useState(7);
  const base = schoolPath(membership.schoolId);
  const view = useResource<WorkloadSummary>(`${base}/workload?windowDays=${windowDays}`, onUnauthorized);
  const data = view.data;
  const allClear = !!data && data.openWorkItems.total === 0 && data.pendingLeaveApprovals === 0
    && data.pendingAidReviews === 0 && data.pendingPrivacyReviews === 0 && data.pendingContentReports === 0
    && data.dueNotices === 0 && data.homeworkConflictDays.length === 0;
  return <section className="panel" aria-label="工作积压与作业负担统计区" aria-busy={view.loading}>
    <p className="info-strip">{workloadPolicy.notice}</p>
    <div className="toolbar">
      <span className="muted">{data
        ? `${data.scope === 'school' ? '全校' : '任教班级'}范围 · 统计截至 ${schoolDateTime(data.asOf)}`
        : '只汇总当前授权范围内的事项与作业负担。'}</span>
      <label htmlFor={`${prefix}-window`}>统计窗口
        <select id={`${prefix}-window`} value={windowDays}
          onChange={event => setWindowDays(event.target.value === '14' ? 14 : 7)}>
          <option value="7">未来 7 天</option>
          <option value="14">未来 14 天</option>
        </select>
      </label>
    </div>
    {view.loading && <Loading text="正在汇总当前授权范围内的数据…" />}
    {view.error && <ErrorPanel error={view.error} retry={view.reload} />}
    {data && <>
      <dl className="preview-stats">
        <div><dt>未关闭事项</dt><dd>{data.openWorkItems.total}<small>件</small></dd></div>
        <div><dt>其中已逾期</dt><dd>{data.openWorkItems.overdue}<small>件</small></dd></div>
        <div><dt>未来 {data.windowDays} 天内到期</dt><dd>{data.openWorkItems.dueSoon}<small>件</small></dd></div>
        <div><dt>待审批请假</dt><dd>{data.pendingLeaveApprovals}<small>件</small></dd></div>
        <div><dt>待处理资助</dt><dd>{data.pendingAidReviews}<small>件</small></dd></div>
        <div><dt>待处理隐私申请</dt><dd>{data.pendingPrivacyReviews}<small>件</small></dd></div>
        <div><dt>待处理举报</dt><dd>{data.pendingContentReports}<small>件</small></dd></div>
        <div><dt>即将到期通知</dt><dd>{data.dueNotices}<small>件</small></dd></div>
      </dl>
      {allClear && <div className="empty-state compact">
        <h3>当前授权范围内没有积压或作业负担冲突</h3>
        <p>没有未关闭事项、待处理申请、即将到期通知，也没有超过阈值的冲突日。这里不会把未授权的内容当成 0。</p>
      </div>}
      <section className="workflow-section" aria-labelledby={`${prefix}-homework`}>
        <div className="section-heading">
          <div>
            <span className="eyebrow">作业负担</span>
            <h3 id={`${prefix}-homework`}>超过阈值的班级冲突日</h3>
            <p className="muted">把已发布作业的分钟区间按完成窗口确定性摊到每天；只做提示，不自动调整作业，也不评价个人。</p>
          </div>
          <span className="badge withdrawn">{data.homeworkConflictDays.length} 天</span>
        </div>
        {!data.homeworkConflictDays.length
          ? <div className="empty-state compact">
            <h3>当前授权范围内没有超过阈值的作业负担冲突日</h3>
            <p>只统计已发布且与统计窗口相交的作业。没有记录就是“没有”，不会用推测值补齐。</p>
          </div>
          : <div className="table-scroll" tabIndex={0} role="region" aria-label="作业负担冲突日表格，可横向滚动">
            <table>
              <caption>逐班逐日累计；仅列出分钟下限超过阈值的日子，阈值随每行返回。</caption>
              <thead><tr>
                <th scope="col">班级</th><th scope="col">日期</th><th scope="col">分钟区间</th><th scope="col">提示</th>
              </tr></thead>
              <tbody>{data.homeworkConflictDays.map(day => <tr key={`${day.classId}-${day.date}`}>
                <th scope="row">{day.className}</th>
                <td>{dateOnly(day.date)}<small>{day.date}</small></td>
                <td>{day.minutesMin}–{day.minutesMax} 分钟</td>
                <td>
                  <span className="badge withdrawn">{day.over ? '冲突日（仅提示）' : '未超阈值'}</span>
                  <small>超过阈值 {day.threshold} 分钟（按下限计），请相关教师自行确认，不会自动修改作业。</small>
                </td>
              </tr>)}</tbody>
            </table>
          </div>}
      </section>
      <p className="fine-print">这里只做汇总和提示：不会替你审批、处理或改动作业，也不对任何人排名或评价。未授权的内容不计入统计，也不会显示成 0。</p>
    </>}
  </section>;
}
