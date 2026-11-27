import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from 'react';
import type { Membership, NotificationDispatchView, NotificationList, NotificationPreferenceView, NotificationView, SchoolContext, Session } from '../../../packages/contracts/src';
import { simulatedDispatchPolicy } from '../../../packages/contracts/src';
import { asError, isDemoMode, request, useResource } from './api';
import type { Action, RequestError } from './api';
import { dateTime, ErrorPanel, kindNames, Loading, schoolPath, statusNames, useMobileDetailScroll } from './ui';
import { NoticeForm } from './NoticeForm';
import { NoticeDetail } from './NoticeDetail';

export type CollaborationProps = { session: Session; membership: Membership; context: SchoolContext; action: Action };
export type NoticesProps = CollaborationProps & { onUnauthorized: () => void; announce: (message: string) => void };

const reminderDayOptions = [0, 1, 3, 7, 14];
const channelOptions = [
  { value: 'online', label: '在线（站内）' },
  { value: 'phone', label: '电话（模拟）' },
  { value: 'paper', label: '纸面（模拟）' },
] as const;
const dispatchStatusNames: Record<NotificationDispatchView['status'], string> = {
  scheduled: '等待模拟派发', sent: '模拟已释放', suppressed: '按偏好未派发',
};

function ReminderPreferences({ schoolId, csrf, locked, announce, onUnauthorized }: {
  schoolId: string; csrf: string; locked: boolean; announce: (message: string) => void; onUnauthorized: () => void;
}) {
  const prefix = useId();
  const endpoint = `${schoolPath(schoolId)}/notification-preferences`;
  const resource = useResource<NotificationPreferenceView>(endpoint, onUnauthorized);
  const dispatches = useResource<{ items: NotificationDispatchView[] }>(
    `${schoolPath(schoolId)}/notification-dispatches`, onUnauthorized);
  const [form, setForm] = useState<{ reminderDays: string; quietFrom: string; quietTo: string;
    channel: NotificationPreferenceView['channel']; informationEnabled: boolean; receiptEnabled: boolean;
    expectedVersion: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<RequestError | null>(null);
  useEffect(() => {
    if (resource.data) setForm({
      reminderDays: String(resource.data.reminderDays), quietFrom: resource.data.quietFrom,
      quietTo: resource.data.quietTo, channel: resource.data.channel,
      informationEnabled: resource.data.informationEnabled, receiptEnabled: resource.data.receiptEnabled,
      expectedVersion: resource.data.version,
    });
  }, [resource.data]);
  async function save(event: FormEvent) {
    event.preventDefault();
    if (!form || busy) return;
    setBusy(true);
    setError(null);
    try {
      const saved = await request<NotificationPreferenceView>(endpoint, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf, 'Idempotency-Key': crypto.randomUUID() },
        body: JSON.stringify({
          expectedVersion: form.expectedVersion, reminderDays: Number(form.reminderDays),
          quietFrom: form.quietFrom, quietTo: form.quietTo, channel: form.channel,
          informationEnabled: form.informationEnabled, receiptEnabled: form.receiptEnabled,
        }),
      });
      setForm({ reminderDays: String(saved.reminderDays), quietFrom: saved.quietFrom, quietTo: saved.quietTo,
        channel: saved.channel, informationEnabled: saved.informationEnabled,
        receiptEnabled: saved.receiptEnabled, expectedVersion: saved.version });
      announce('提醒偏好已保存：类型与渠道偏好只影响模拟派发队列，不改变查阅、回执或行动义务。');
      resource.reload();
      dispatches.reload();
    } catch (cause) {
      const failure = asError(cause);
      setError(failure);
      if (failure.status === 401) onUnauthorized();
      else if (failure.status === 409) resource.reload();
    } finally {
      setBusy(false);
    }
  }
  return <section className="reminder-preferences" aria-label="提醒偏好">
    <div className="section-heading"><div><span className="eyebrow">站内到期提醒</span><h3>提醒偏好</h3></div></div>
    <p className="info-strip">类型与渠道偏好只影响本地模拟派发队列；合成环境没有真实短信、推送或邮件通道，行动类通知始终保留。静默时段不改变通知查阅、回执或行动义务。</p>
    {resource.loading && <Loading text="正在读取提醒偏好…" />}
    {resource.error && <ErrorPanel error={resource.error} retry={resource.reload} />}
    {form && <form className="notice-form" onSubmit={save}>
      <fieldset disabled={busy || locked}>
        <label htmlFor={`${prefix}-days`}>提醒提前天数</label>
        <select id={`${prefix}-days`} value={form.reminderDays} onChange={event => setForm({ ...form, reminderDays: event.target.value })}>
          {reminderDayOptions.map(days => <option key={days} value={String(days)}>{days === 0 ? '不提醒' : `提前 ${days} 天`}</option>)}
        </select>
        <div className="form-grid">
          <div><label htmlFor={`${prefix}-from`}>静默开始时间</label><input id={`${prefix}-from`} type="time" required value={form.quietFrom} onChange={event => setForm({ ...form, quietFrom: event.target.value })} /></div>
          <div><label htmlFor={`${prefix}-to`}>静默结束时间</label><input id={`${prefix}-to`} type="time" required value={form.quietTo} onChange={event => setForm({ ...form, quietTo: event.target.value })} /></div>
        </div>
        <div className="form-grid">
          <div><label htmlFor={`${prefix}-channel`}>模拟派发渠道</label>
            <select id={`${prefix}-channel`} value={form.channel} onChange={event => setForm({ ...form, channel: event.target.value as NotificationPreferenceView['channel'] })}>
              {channelOptions.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
            </select>
          </div>
          <div>
            <span className="field-label">按通知类型</span>
            <label className="checkbox-line"><input type="checkbox" checked={form.informationEnabled} onChange={event => setForm({ ...form, informationEnabled: event.target.checked })} /> 信息类通知</label>
            <label className="checkbox-line"><input type="checkbox" checked={form.receiptEnabled} onChange={event => setForm({ ...form, receiptEnabled: event.target.checked })} /> 回执类通知</label>
            <small className="field-help">行动类通知没有开关，始终进入模拟派发队列。</small>
          </div>
        </div>
        <small className="field-help">按北京时间；可跨午夜，例如 21:00 至次日 07:00。当前{resource.data?.quietNow ? '处于' : '不在'}静默时段。静默提示不影响通知是否显示，也不减免查阅与回执义务。</small>
        {error && <p className="form-error" role="alert">{error.message}</p>}
        <div className="button-row"><button type="submit" disabled={busy}>{busy ? '正在保存…' : '保存提醒偏好'}</button></div>
      </fieldset>
    </form>}
    <section className="dispatch-queue" aria-labelledby={`${prefix}-dispatch`}>
      <h4 id={`${prefix}-dispatch`}>模拟派发队列</h4>
      <p className="field-help">{simulatedDispatchPolicy.notice}</p>
      {dispatches.loading && <Loading text="正在读取派发队列…" />}
      {dispatches.error && <ErrorPanel error={dispatches.error} retry={dispatches.reload} />}
      {dispatches.data && (dispatches.data.items.length
        ? <ul className="dispatch-items">{dispatches.data.items.map(item => <li key={item.id}>
          <span className="item-tags"><span className="badge">{dispatchStatusNames[item.status]}</span><span>{channelOptions.find(option => option.value === item.channel)?.label ?? item.channel}</span></span>
          <strong>{item.noticeTitle}</strong>
          <small>计划时间 {dateTime(item.scheduledFor)} · {item.reason}{item.processedAt ? ` · 释放于 ${dateTime(item.processedAt)}` : ''}</small>
        </li>)}</ul>
        : <div className="empty-state compact"><h5>队列里还没有派发记录</h5><p>通知发布后，Worker 会按类型与静默时段生成模拟派发；这里不显示任何真实送达结果。</p></div>)}
    </section>
  </section>;
}

export function Notices(props: NoticesProps) {
  const { membership, context, session, action, onUnauthorized, announce } = props;
  const [cursors, setCursors] = useState<string[]>([]);
  const [filter, setFilter] = useState('all');
  const [selected, setSelected] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [accessError, setAccessError] = useState<RequestError | null>(null);
  const [streamState, setStreamState] = useState<'connecting' | 'live' | 'retrying'>('connecting');
  const [detailRevision, setDetailRevision] = useState(0);
  const [staleDetailId, setStaleDetailId] = useState<string | null>(null);
  const selectedRef = useRef<string | null>(null);
  useEffect(() => { selectedRef.current = selected; }, [selected]);
  useEffect(() => { setStaleDetailId(null); }, [selected]);
  useMobileDetailScroll(selected ?? (creating ? 'creating' : null));
  const endpoint = `${schoolPath(membership.schoolId)}/notifications`;
  const cursor = cursors.at(-1);
  const list = useResource<NotificationList>(`${endpoint}?limit=20${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`, onUnauthorized);
  const teacher = membership.capability === 'teacher';
  useEffect(() => {
    if (isDemoMode()) { setStreamState('live'); return; }
    const source = new EventSource(`/v1${schoolPath(membership.schoolId)}/notification-events`);
    let pending: number | null = null;
    source.onopen = () => setStreamState('live');
    source.onerror = () => setStreamState('retrying');
    source.onmessage = event => {
      let data: { notificationId?: unknown } | null = null;
      try { data = JSON.parse(event.data) as { notificationId?: unknown }; } catch { return; }
      if (!data || typeof data.notificationId !== 'string') return;
      const notificationId = data.notificationId;
      if (pending !== null) window.clearTimeout(pending);
      pending = window.setTimeout(() => {
        list.reload();
        if (selectedRef.current === notificationId) setStaleDetailId(notificationId);
      }, 400);
    };
    return () => {
      source.close();
      if (pending !== null) window.clearTimeout(pending);
    };
  }, [membership.schoolId, list.reload]);
  const authorizedClasses = context.classes.filter(item => membership.classIds.includes(item.id));
  const items = list.data?.items.filter(item => filter === 'all' || item.status === filter) ?? [];
  const clearInvisible = useCallback((error: RequestError) => { setAccessError(error); setSelected(null); list.reload(); }, [list.reload]);
  return <section className="panel" aria-label="通知协作区">
    {accessError && <ErrorPanel error={accessError} />}
    {membership.capability === 'guardian' && <ReminderPreferences schoolId={membership.schoolId} csrf={session.csrfToken} locked={action.locked} announce={announce} onUnauthorized={onUnauthorized} />}
    <div className="notice-layout">
      <section className="notice-list" aria-label="已授权通知列表" aria-busy={list.loading}>
        <div className="list-header"><div className="list-header-row"><span className="eyebrow">{teacher ? '授权班级通知' : '我关联孩子的通知'}</span>{teacher && <button type="button" disabled={action.locked || !authorizedClasses.length} onClick={() => { setCreating(true); setSelected(null); announce(''); }}>新建草稿</button>}</div><p className="field-help" role="status" aria-live="polite">实时失效提示：{streamState === 'live' ? '已连接，列表会自动刷新；详情在确认后刷新' : streamState === 'retrying' ? '暂时断线，正在重连' : '正在连接'}。这里只同步元数据变化，不显示正文。</p>{teacher && <><label htmlFor="notice-status">状态筛选</label><select id="notice-status" value={filter} disabled={action.locked} onChange={event => { setFilter(event.target.value); setSelected(null); }}><option value="all">全部状态</option><option value="draft">草稿</option><option value="published">已发布</option><option value="withdrawn">已撤回</option></select><small>筛选仅针对当前页，不代表全部通知。</small></>}</div>
        {list.loading && <Loading />}
        {list.error && <ErrorPanel error={list.error} retry={list.reload} />}
        {list.data && <>
          {!items.length && <div className="empty-state compact"><h3>当前页暂无{filter === 'all' ? '' : '匹配的'}通知</h3><p>{teacher ? '可以新建草稿，或切换状态和分页。' : '只显示你仍可查看的已发布通知。'}</p></div>}
          <div className="notice-items">{items.map(item => <button type="button" className={`notice-item ${selected === item.id ? 'selected' : ''}`} key={item.id} aria-label={`打开通知：${item.title}`} aria-current={selected === item.id ? 'true' : undefined} aria-describedby={`notice-item-info-${item.id}`} disabled={action.locked} onClick={() => { setSelected(item.id); setCreating(false); announce(''); }}>
            <span id={`notice-item-info-${item.id}`} style={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden', clip: 'rect(0 0 0 0)' }}>状态：{statusNames[item.status]}；班级：{item.className}；内容版本：{item.contentVersion}；更新于 {dateTime(item.updatedAt)}</span>
            <span className="item-tags"><span className={`badge ${item.status}`}>{statusNames[item.status]}</span><span>{kindNames[item.kind]}</span>{teacher && item.hidden && <span className="badge withdrawn">已屏蔽（对家长不可见）</span>}</span><strong>{item.title}</strong><span>{item.className} · 内容版本 {item.contentVersion}</span><small>更新于 {dateTime(item.updatedAt)}</small>
          </button>)}</div>
          <div className="pagination"><button type="button" className="quiet" disabled={!cursors.length || action.locked} onClick={() => { setCursors(value => value.slice(0, -1)); setSelected(null); }}>上一页</button><span>第 {cursors.length + 1} 页</span><button type="button" className="quiet" disabled={!list.data.nextCursor || action.locked} onClick={() => { if (list.data?.nextCursor) setCursors(value => [...value, list.data!.nextCursor!]); setSelected(null); }}>下一页</button></div>
        </>}
      </section>
      <section className="detail-panel" aria-label="通知工作区">
        {selected !== null && staleDetailId === selected && <p className="info-strip" role="status">这条通知刚有新的元数据变化。为避免打断正在填写的操作，详情不会自动重载。<button type="button" className="quiet" onClick={() => { setStaleDetailId(null); setDetailRevision(value => value + 1); }}>刷新详情</button></p>}
        {creating && teacher ? <NoticeForm classes={authorizedClasses} busy={action.locked} onCancel={() => setCreating(false)} onSubmit={input => {
          action.run<NotificationView>({ path: endpoint, body: input, csrf: session.csrfToken, label: '保存草稿', onSuccess: result => { setCreating(false); setSelected(result.id); setFilter('all'); setCursors([]); list.reload(); announce('草稿已保存。请预览实际接收范围，再确认发布。'); } });
        }} /> : selected !== null ? <NoticeDetail key={`${selected}:${detailRevision}`} {...props} id={selected} onChanged={list.reload} onInvisible={clearInvisible} /> : <div className="empty-state detail-empty"><span className="empty-symbol" aria-hidden="true">文</span><span className="eyebrow">通知详情</span><h2>选择一条通知</h2><p>{teacher ? '发布前可预览接收范围；已读不等于回执或确认。' : '查看后可标记已读、确认收到或表达参加意愿；已读不等于回执或确认，每个孩子分别回应。'}</p></div>}
      </section>
    </div>
  </section>;
}
