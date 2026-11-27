import { useId } from 'react';
import type { Membership, MyTodaySectionKey, MyTodayView } from '../../../packages/contracts/src';
import { useResource } from './api';
import { dateTime, ErrorPanel, Loading } from './ui';

// 服务端没确认的板块显示“暂不可用”，不要用 0 冒充
export type MyTodayTarget = 'notices' | 'leaveAttendance' | 'collaboration' | 'privacyRights' | 'contentReports' | 'myReports' | 'exports' | 'privacy' | 'aid';

const tabNames: Record<MyTodayTarget, string> = {
  notices: '通知协作',
  leaveAttendance: '请假与考勤',
  collaboration: '预约与行动',
  privacyRights: '信息权利处理',
  contentReports: '内容举报处理',
  myReports: '我的举报',
  exports: '信息导出',
  privacy: '隐私申请',
  aid: '资助申请',
};

const sectionTargets: Record<MyTodaySectionKey, MyTodayTarget | null> = {
  leave_approvals: 'leaveAttendance',
  my_open_items: 'collaboration',
  upcoming_slots: 'collaboration',
  privacy_requests: 'privacyRights',
  content_reports: 'contentReports',
  aid_applications: 'aid',
  receipt_notices: 'notices',
  upcoming_appointments: 'collaboration',
  my_applications: null,
  leave_drafts: 'leaveAttendance',
  due_reminders: 'notices',
};

const statusLabels: Record<string, string> = {
  pending: '待处理',
  open: '未关闭',
  published: '已发布',
  received: '已受理',
  in_review: '处理中',
  needs_verification: '待核实',
  pending_receipt: '待回执',
  confirmed: '已确认',
  draft: '草稿',
  submitted: '已提交',
  reviewing: '审核中',
  needs_supplement: '需补充',
  approved: '已通过',
  declined: '未通过',
  appealed: '已申诉',
  upheld: '举报成立',
  dismissed: '已核实驳回',
};

const settledStatuses = new Set(['published', 'confirmed', 'dismissed', 'fulfilled', 'upheld']);

function targetOf(section: MyTodaySectionKey, kind: string, capability: Membership['capability']): MyTodayTarget | null {
  if (section === 'my_applications') {
    if (kind === 'privacy_request') return capability === 'teacher' ? 'privacyRights' : 'privacy';
    if (kind === 'aid_application') return 'aid';
    if (kind === 'content_report') return capability === 'teacher' ? 'contentReports' : 'myReports';
    return null;
  }
  return sectionTargets[section];
}

const MAX_ITEMS = 5;

export function MyToday({ membership, onUnauthorized, onNavigate }: {
  membership: Membership;
  onUnauthorized: () => void;
  onNavigate: (tab: MyTodayTarget) => void;
}) {
  const base = useId();
  const view = useResource<MyTodayView>(`/my-today?schoolId=${encodeURIComponent(membership.schoolId)}`, onUnauthorized);
  if (view.loading) return <Loading text="正在汇总今天的事项…" />;
  if (view.error) return <ErrorPanel error={view.error} retry={view.reload} />;
  if (!view.data) return null;
  return <div className="today-board panel">
    <p className="info-strip">这里只做汇总，不会替你提交、批准或修改任何内容。每个分区只显示你当前有权查看的事项，最多 5 条；暂时无法确认的分区会标明“暂不可用”。</p>
    <div className="today-grid">
      {view.data.sections.map(section => {
        const headingId = `${base}-${section.key}`;
        const items = section.items.slice(0, MAX_ITEMS);
        const truncated = section.truncated || section.items.length > MAX_ITEMS;
        const footerTarget = section.unavailable ? null : sectionTargets[section.key];
        return <section key={section.key} className="panel today-card" role="region" aria-labelledby={headingId}>
          <div className="today-card-head">
            <h3 id={headingId}>{section.label}</h3>
            {(truncated || footerTarget) && <div className="today-card-side">
              {truncated && <span className="badge draft">仅显示前 5 条</span>}
              {footerTarget && <button type="button" className="quiet today-open" onClick={() => onNavigate(footerTarget)}>前往「{tabNames[footerTarget]}」</button>}
            </div>}
          </div>
          {section.unavailable && <div className="today-placeholder">
            <strong>暂不可用</strong>
            <p>这里的内容暂时无法确认，可能是授权刚刚变化。请稍后点“刷新授权数据”再看，不会用 0 代替。</p>
          </div>}
          {!section.unavailable && !items.length && <div className="today-placeholder">
            <strong>暂无</strong>
            <p>现在没有需要你处理的事项。</p>
          </div>}
          {!section.unavailable && !!items.length && <ul className="today-items">{items.map(item => {
            const target = targetOf(section.key, item.kind, membership.capability);
            const status = statusLabels[item.status] ?? '进行中';
            const tone = settledStatuses.has(item.status) ? 'published' : 'draft';
            const meta = <>
              {item.dueAt && <span>截止 {dateTime(item.dueAt)}</span>}
              <span className={`badge ${tone}`}>{status}</span>
            </>;
            return <li key={`${item.kind}-${item.id}-${item.title}`}>
              {target ? <button type="button" className="today-item" onClick={() => onNavigate(target)}>
                <span className="today-item-title">{item.title}</span>
                <span className="today-item-meta">{meta}</span>
              </button> : <div className="today-item static">
                <span className="today-item-title">{item.title}</span>
                <span className="today-item-meta">{meta}</span>
              </div>}
            </li>;
          })}</ul>}
          {truncated && <p className="today-footnote">还有更多，这里只显示最前面的 5 条。</p>}
        </section>;
      })}
    </div>
  </div>;
}