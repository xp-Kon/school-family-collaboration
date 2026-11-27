import { useEffect } from 'react';
import type { NoticeKind, NotificationView } from '../../../packages/contracts/src';
import type { Action, RequestError } from './api';

export const kindNames: Record<NoticeKind, string> = { information: '仅知悉', receipt: '需回执', action: '需行动' };
export const statusNames: Record<NotificationView['status'], string> = { draft: '草稿', published: '已发布', withdrawn: '已撤回' };
export const dateTime = (value: string | null) => value ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : '未设置';
// 只给日期时手动拼 +08:00，否则差一天
export const dateOnly = (value: string | null) => value
  ? new Date(`${value.slice(0, 10)}T00:00:00+08:00`).toLocaleDateString('zh-CN', { timeZone: 'Asia/Shanghai' })
  : '未设置';
export const schoolPath = (id: string) => `/schools/${encodeURIComponent(id)}`;
export const noticePath = (schoolId: string, id: string) => `${schoolPath(schoolId)}/notifications/${encodeURIComponent(id)}`;
export const versionLabel = (version: string) => {
  const match = /^synthetic-.+-v(\d+)$/.exec(version);
  return match ? `第 ${match[1]} 版` : version;
};

// 手机上点列表项后把详情滚进视野
export function useMobileDetailScroll(selection: string | null | undefined) {
  useEffect(() => {
    if (!selection || !window.matchMedia('(max-width: 760px)').matches) return;
    let cancelled = false;
    let attempts = 0;
    const align = () => {
      if (cancelled) return;
      const panel = document.querySelector<HTMLElement>('.detail-panel');
      if (!panel) return;
      const topbar = document.querySelector<HTMLElement>('.topbar');
      const reserved = (topbar?.offsetHeight ?? 0) + 10;
      if (panel.getBoundingClientRect().top <= reserved + 6) return;
      const target = window.scrollY + panel.getBoundingClientRect().top - reserved;
      if (target > window.scrollY + 1) window.scrollTo(0, target);
      if (attempts++ < 45) window.requestAnimationFrame(align);
    };
    const frame = window.requestAnimationFrame(() => window.requestAnimationFrame(align));
    return () => { cancelled = true; window.cancelAnimationFrame(frame); };
  }, [selection]);
}

// 状态码翻成人话
export function ErrorPanel({ error, retry }: { error: RequestError; retry?: () => void }) {
  const title = error.status === 0 ? '网络连接中断' : error.status === 401 ? '会话已失效，请重新登录' : error.status === 403 ? '权限不足或安全校验未通过' : error.status === 404 ? '内容不可访问或不存在' : error.status === 409 ? '版本或请求发生冲突' : error.status === 400 ? '请检查填写内容' : '服务暂时未能完成请求';
  return <div className="error-panel" role="alert">
    <strong>{title}</strong><p>{error.message}</p>
    {error.status === 404 && <p>不会显示不可访问对象的名称、数量或详情。</p>}
    {error.status === 409 && <p>请重新加载最新内容，再由本人重新确认。不会自动重新提交、批准、撤回或更正，也不会自动重提回执或参加意愿。</p>}
    {error.requestId && <small>请求编号：{error.requestId}</small>}
    {retry && <button type="button" className="secondary" onClick={retry}>重新加载</button>}
  </div>;
}

// 网络断或 5xx 属于结果不明，不给放弃按钮
export function ActionFeedback({ action, refresh, allowDiscard = true }: { action: Action; refresh?: () => void; allowDiscard?: boolean }) {
  const uncertain = !!action.error && (action.error.status === 0 || action.error.status >= 500);
  return <div aria-live="polite" className="action-feedback">
    {action.busy && <p className="info-strip" role="status">正在{action.label}，请勿重复提交…</p>}
    {action.error && <>
      <ErrorPanel error={action.error} />
      {action.locked && <div className="button-row retry-row">
        {action.error.status !== 409 && <button type="button" onClick={action.retry}>以原请求重试</button>}
        {allowDiscard && !uncertain && <button type="button" className="secondary" onClick={() => { action.discard(); refresh?.(); }}>{action.error.status === 409 ? '清除冲突，重新加载' : '放弃重试并重新加载'}</button>}
        <small>重试会沿用原请求和原始正文，不会新建申请。{uncertain ? '结果未确认：请恢复连接后使用原请求重试，不要重新申请、批准或更正。' : allowDiscard ? '放弃不会撤销可能已完成的写入。' : '需先安全退出后才能重新登录；若发生冲突，请刷新页面重新确认会话。'}</small>
      </div>}
    </>}
  </div>;
}

export function StageNote({ collapsible = false }: { collapsible?: boolean }) {
  const content = <>
    <strong>只把已实现的事，交到你手中。</strong>
    <p>服务范围：家长邀请与关系核验、班级通知与回执、请假审批与到离校记录、按约沟通与行动跟进、关系变更与交接、学生支持计划、保密求助、信息权利申请处理、内容举报、信息导出与制度问答。各项规则以学校正式发布为准；“已发送”只代表系统内部流转，不代表真实送达。</p>
    <p>邀请争议的人工处理、真实短信或电话通知尚未包含，请以学校正式通知为准。</p>
  </>;
  if (collapsible) return <details className="stage-note"><summary>使用边界与服务范围</summary>{content}</details>;
  return <aside className="stage-note"><span className="eyebrow">使用边界</span>{content}</aside>;
}

export function Loading({ text = '正在加载…' }: { text?: string }) {
  return <p className="loading" role="status">{text}</p>;
}
