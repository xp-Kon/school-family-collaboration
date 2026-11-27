import { useId, useState, type FormEvent } from 'react';
import type { ContentProtectionList, ContentProtectionState, ContentProtectionView } from '../../../packages/contracts/src';
import type { NoticesProps } from './Notices';
import { useResource } from './api';
import { ErrorPanel, Loading, schoolPath } from './ui';
import { schoolDateTime } from './schoolTime';

const stateNames: Record<ContentProtectionState, string> = {
  pending: '待复核', overdue: '已逾期', kept: '保留隐藏', restored: '已恢复', locked: '达到上限已锁定',
};
const stateBadge: Record<ContentProtectionState, string> = {
  pending: 'published', overdue: 'withdrawn', kept: 'withdrawn', restored: 'published', locked: 'withdrawn',
};

// 仅教师可见：三次成立后锁定，锁定后不允许恢复；正文不进读模型
export function ContentProtection({ session, membership, action, onUnauthorized, announce }: NoticesProps) {
  const prefix = useId();
  const teacher = membership.capability === 'teacher';
  const base = schoolPath(membership.schoolId);
  const view = useResource<ContentProtectionList>(teacher ? `${base}/content-protection` : null, onUnauthorized);
  const [editing, setEditing] = useState<string | null>(null);
  const [decision, setDecision] = useState<'keep' | 'restore'>('keep');
  const [note, setNote] = useState('');
  const [formError, setFormError] = useState('');

  function openReview(row: ContentProtectionView) {
    setEditing(row.id);
    setDecision('keep');
    setNote('');
    setFormError('');
  }

  function submitReview(event: FormEvent, row: ContentProtectionView) {
    event.preventDefault();
    setFormError('');
    const trimmed = note.trim();
    if (!trimmed) { setFormError('请填写复核说明，不能只含空白。'); return; }
    action.run<ContentProtectionView>({
      path: `${base}/content-protection/${encodeURIComponent(row.id)}/review`, csrf: session.csrfToken,
      label: decision === 'keep' ? '保留隐藏复核' : '恢复可见复核',
      body: { expectedVersion: row.version, decision, note: trimmed },
      onSuccess: () => {
        setEditing(null);
        setNote('');
        view.reload();
        announce(decision === 'keep'
          ? '已登记保留复核：通知继续对监护人隐藏，举报成立记录保留。'
          : '已登记恢复复核：通知恢复监护人可见；举报与成立记录仍然保留。');
      },
    });
  }

  return <section className="panel" aria-label="内容保护与超时复核" aria-busy={view.loading}>
    <p className="info-strip">{view.data?.policy.notice ?? '举报成立会隐藏通知并进入超时复核；复核只记录保留或恢复，不删除任何举报记录。系统不提供转发入口。'}</p>
    <div className="toolbar">
      <span className="muted">{teacher
        ? '只显示本人任教班级或全校管理员可见的保护个案；不展示通知正文。'
        : '本页仅向当前任教教师与学校管理员开放。'}</span>
      <button type="button" className="secondary" disabled={view.loading} onClick={view.reload}>刷新</button>
    </div>
    {view.loading && <Loading text="正在加载内容保护个案…" />}
    {view.error && <ErrorPanel error={view.error} retry={view.reload} />}
    {teacher && view.data && <>
      <div className="section-heading">
        <div>
          <span className="eyebrow">内容保护</span>
          <h3>举报成立后的复核清单</h3>
          <p className="muted">同一通知每成立一次计一次成立；达到 {view.data.policy.strikeLimit} 次后锁定，只能保留记录而不能恢复可见。复核时限 {view.data.policy.reviewHours} 小时，超时由后台标记逾期。</p>
        </div>
        <span className="badge withdrawn">{view.data.items.length} 件</span>
      </div>
      {!view.data.items.length
        ? <div className="empty-state compact">
          <h3>当前没有需要复核的保护个案</h3>
          <p>举报被教师判定成立后会在这里出现；没有记录就是“没有”，不会用推测值补齐。</p>
        </div>
        : <div className="table-scroll" tabIndex={0} role="region" aria-label="内容保护复核表格，可横向滚动">
          <table>
            <caption>按复核截止时间排序；恢复可见会使通知重新出现在监护人列表与详情中</caption>
            <thead><tr>
              <th scope="col">通知标题</th><th scope="col">班级</th><th scope="col">状态</th>
              <th scope="col">成立次数</th><th scope="col">复核截止</th><th scope="col">复核人</th>
              <th scope="col">复核说明</th><th scope="col">版本</th><th scope="col">操作</th>
            </tr></thead>
            <tbody>{view.data.items.map(row => <tr key={row.id} aria-label={`内容保护：${row.noticeTitle}`}>
              <th scope="row">{row.noticeTitle}</th>
              <td>{row.className}</td>
              <td><span className={`badge ${stateBadge[row.state]}`}>{stateNames[row.state]}</span>
                {row.reviewedAt && <small>{schoolDateTime(row.reviewedAt)} 复核</small>}</td>
              <td>{row.strikeCount}{row.state === 'locked' && <small>已达上限，恢复被拒绝</small>}</td>
              <td><small>{row.state === 'pending' || row.state === 'overdue' ? schoolDateTime(row.dueAt) : '复核后不再计时'}</small></td>
              <td>{row.reviewedByName ?? '未复核'}</td>
              <td className="d3-text">{row.note ?? '未填写'}</td>
              <td>第 {row.version} 版</td>
              <td>{row.canReview ? (editing === row.id
                ? <form aria-label={`复核内容保护：${row.noticeTitle}`} onSubmit={event => submitReview(event, row)}>
                  <fieldset disabled={action.locked}>
                    <label htmlFor={`${prefix}-${row.id}-decision`}>复核结论</label>
                    <select id={`${prefix}-${row.id}-decision`} value={decision}
                      onChange={event => setDecision(event.target.value === 'restore' ? 'restore' : 'keep')}>
                      <option value="keep">保留隐藏记录</option>
                      <option value="restore" disabled={row.state === 'locked' || row.strikeCount >= 3}>恢复监护人可见（锁定后不可用）</option>
                    </select>
                    <label htmlFor={`${prefix}-${row.id}-note`}>复核说明（必填，最多 500 字）</label>
                    <textarea id={`${prefix}-${row.id}-note`} rows={2} required maxLength={500} value={note}
                      onChange={event => { setNote(event.target.value); setFormError(''); }}
                      placeholder="只写复核所需的必要说明；说明不会进入审计事件" />
                    {formError && <p className="form-error" role="alert">{formError}</p>}
                    <div className="button-row">
                      <button type="submit">提交复核</button>
                      <button type="button" className="secondary" onClick={() => setEditing(null)}>取消</button>
                    </div>
                  </fieldset>
                </form>
                : <button type="button" className="secondary" disabled={action.locked} onClick={() => openReview(row)}>复核</button>)
                : <span className="muted">无可用操作</span>}</td>
            </tr>)}</tbody>
          </table>
        </div>}
      <p className="fine-print">恢复可见只撤销隐藏，不删除举报、成立记录或复核历史；锁定个案只能保留，需线下按学校制度人工处理。</p>
    </>}
  </section>;
}