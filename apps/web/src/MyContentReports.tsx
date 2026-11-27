import { useId, useState } from 'react';
import type { ContentReportList, ContentReportStatus, NotificationList } from '../../../packages/contracts/src';
import type { NoticesProps } from './Notices';
import { useResource } from './api';
import { dateTime, ErrorPanel, Loading, schoolPath } from './ui';

const reportStatusNames: Record<ContentReportStatus, string> = {
  pending: '待处理', upheld: '举报成立', dismissed: '已核实驳回', appealed: '已申诉',
};

function statusTone(status: ContentReportStatus): string {
  if (status === 'dismissed') return 'published';
  if (status === 'upheld') return 'withdrawn';
  return 'draft';
}

export function MyContentReports({ session, membership, action, onUnauthorized, announce }: NoticesProps) {
  const appealField = useId();
  const appealTitle = useId();
  const [selectedId, setSelectedId] = useState('');
  const [note, setNote] = useState('');
  const [noteError, setNoteError] = useState('');
  const base = `${schoolPath(membership.schoolId)}/content-reports`;
  const list = useResource<ContentReportList>(`${base}?limit=20`, onUnauthorized);
  // 不再另开接口：标题从监护人自己的通知列表里查，举报成立的通知查不到就如实说明
  const notices = useResource<NotificationList>(`${schoolPath(membership.schoolId)}/notifications?limit=50`, onUnauthorized);
  const noticeOf = (noticeId: string) => notices.data?.items.find(item => item.id === noticeId);
  const selected = list.data?.items.find(item => item.id === selectedId) ?? null;
  function reset() { setSelectedId(''); setNote(''); setNoteError(''); }
  return <section className="panel" aria-label="我的举报">
    <p className="info-strip">这里只显示你本人提交的内容举报，其他监护人的举报不会出现。处理结论与说明以教师书面记录为准；举报成立后原通知会对你隐藏，你仍可在此查看结论并申诉一次。</p>
    {list.loading && <Loading />}
    {list.error && <ErrorPanel error={list.error} retry={list.reload} />}
    {list.data && !!list.data.items.length && <div className="table-scroll" tabIndex={0} role="region" aria-label="我的内容举报列表">
      <table><caption>仅显示本人提交的举报；处理结论与书面说明以服务端记录为准</caption>
        <thead><tr><th scope="col">通知</th><th scope="col">举报理由</th><th scope="col">状态</th><th scope="col">处理人</th><th scope="col">处理说明</th><th scope="col">成立说明</th><th scope="col">申诉说明</th><th scope="col">操作</th></tr></thead>
        <tbody>{list.data.items.map(row => {
          const notice = noticeOf(row.noticeId);
          return <tr key={row.id}>
            <th scope="row">{notice ? <>{notice.title}<small>{notice.className}</small></> : notices.loading ? '正在核对通知标题…' : '原通知当前不可见'}</th>
            <td className="d3-text">{row.reason}</td>
            <td><span className={`badge ${statusTone(row.status)}`}>{reportStatusNames[row.status]}</span><small>提交于 {dateTime(row.createdAt)}</small></td>
            <td>{row.handledByName ?? '待处理'}{row.handledAt && <small>{dateTime(row.handledAt)}</small>}</td>
            <td className="d3-text">{row.handleNote ?? '—'}</td>
            <td className="d3-text">{row.upholdNote ?? '—'}</td>
            <td className="d3-text">{row.appealNote ?? '—'}{row.appealedAt && <small>{dateTime(row.appealedAt)}</small>}</td>
            <td>{row.canAppeal ? <button type="button" className="secondary" disabled={action.locked} onClick={() => { setSelectedId(row.id); setNote(''); setNoteError(''); }}>打开申诉表单</button> : '无可用操作'}</td>
          </tr>;
        })}</tbody>
      </table>
    </div>}
    {list.data && !list.data.items.length && <div className="empty-state compact"><h3>暂无举报记录</h3><p>在通知详情中提交举报后，会在这里显示处理进度与结论。</p></div>}
    {list.data?.nextCursor && <p className="today-footnote">还有更多举报未显示，这里只列出最近 20 条。</p>}
    {selected && selected.canAppeal && <form className="confirmation" aria-labelledby={appealTitle} onSubmit={event => {
      event.preventDefault();
      const text = note.trim();
      if (!text) { setNoteError('请填写申诉理由，不能只含空白。'); return; }
      if (text.length > 500) { setNoteError('申诉理由不能超过 500 字。'); return; }
      setNoteError('');
      action.run<unknown>({
        path: `${base}/${encodeURIComponent(selected.id)}/appeal`,
        body: { expectedVersion: selected.version, note: text },
        csrf: session.csrfToken,
        label: '提交申诉',
        onSuccess: () => { reset(); list.reload(); announce('申诉已提交，正在等待教师复核。复核结论会更新在本页，原通知在复核前仍对你隐藏。'); },
      });
    }}>
      <h3 id={appealTitle}>对“举报成立”提出申诉</h3>
      <p>本次申诉基于举报版本 {selected.version}；提交后由教师复核，结论以书面说明为准。同一举报只能申诉一次。</p>
      <fieldset disabled={action.busy}>
        <label htmlFor={appealField}>申诉理由</label>
        <textarea id={appealField} required rows={3} maxLength={500} value={note} onChange={event => { setNote(event.target.value); setNoteError(''); }} placeholder="填写 1-500 字，说明希望复核的理由；请勿填写真实姓名、联系方式等敏感信息" aria-describedby={`${appealField}-help`} />
        <small id={`${appealField}-help`} className="field-help">{note.trim().length}/500 字。提交后不可自行撤回。</small>
        {noteError && <p role="alert" className="form-error">{noteError}</p>}
        <div className="button-row"><button type="submit" disabled={action.locked}>提交申诉</button><button type="button" className="secondary" onClick={reset}>取消申诉</button></div>
      </fieldset>
    </form>}
  </section>;
}