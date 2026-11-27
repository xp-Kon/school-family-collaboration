import { useEffect, useState } from 'react';
import type { ProtectedCaseList, ProtectedCaseView, ProtectedPolicy, ProtectedQueue, ProtectedSession } from '../../../packages/contracts/src/protected';
import { useProtectedAction, useProtectedResource } from './protectedApi';
import type { AccessFailure } from './protectedApi';
import { caseStatusNames, PolicyNotice, ProtectedError, ProtectedFeedback, protectedCasePath, protectedSchoolPath, staffingNames } from './protectedUi';
import { ProtectedCreateForm } from './ProtectedForms';
import { ProtectedCase } from './ProtectedCase';
import { dateTime, Loading, useMobileDetailScroll } from './ui';

type Props = { session: ProtectedSession; onAccessFailure: AccessFailure; onRefresh: () => void; onLock: (locked: boolean) => void; onConceal: (concealed: boolean) => void };

export function ProtectedWorkspace({ session, onAccessFailure, onRefresh, onLock, onConceal }: Props) {
  const base = protectedSchoolPath(session.schoolId);
  const [cursors, setCursors] = useState<string[]>([]);
  const [queueCursors, setQueueCursors] = useState<string[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  useMobileDetailScroll(selected ?? (creating ? 'creating' : null));
  const [detailGeneration, setDetailGeneration] = useState(0);
  const [message, setMessage] = useState('');
  const action = useProtectedAction(onAccessFailure, session, selected ? protectedCasePath(session.schoolId, selected) : undefined);
  const policy = useProtectedResource<ProtectedPolicy>(`${base}/policy`, action.accessFailure);
  const cursor = cursors.at(-1);
  const queueCursor = queueCursors.at(-1);
  const list = useProtectedResource<ProtectedCaseList>(`${base}/cases?limit=20${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`, action.accessFailure);
  const student = session.actor.role === 'student';
  const queue = useProtectedResource<ProtectedQueue>(!student && session.canReceive ? `${base}/intake-queue?limit=20${queueCursor ? `&cursor=${encodeURIComponent(queueCursor)}` : ''}` : null, action.accessFailure);
  useEffect(() => { onLock(action.locked); return () => onLock(false); }, [action.locked, onLock]);
  useEffect(() => { onConceal(action.sessionBlocked); return () => onConceal(false); }, [action.sessionBlocked, onConceal]);
  function changed(result?: ProtectedCaseView) {
    setCreating(false);
    setSelected(result?.id ?? null);
    setDetailGeneration(value => value + 1);
    setCursors([]);
    setQueueCursors([]);
    list.reload();
    queue.reload();
    setMessage(result ? `已确认本次操作。求助版本 ${result.version}，状态：${caseStatusNames[result.status]}。正在重新读取当前授权详情。` : '已确认交接，旧求助与身份查看结果已清空；请以当前授权列表为准。');
  }
  return <section aria-label="保密求助工作区">
    {action.sessionBlocked && <section className="panel" aria-label="登录状态复核">
      <p>复核完成前已隐藏求助内容、表单和结果。原请求仍保留，不会自动重新提交。</p>
      {action.reviewError ? <><ProtectedError error={action.reviewError} /><button type="button" className="secondary" onClick={() => { void action.recheckSession(); }}>重试会话复核</button></> : <Loading text="正在复核当前登录状态…" />}
    </section>}
    {/* 同一会话内保持表单和回调挂载，失败由父组件决定卸载 */}
    <div hidden={action.sessionBlocked}>
    <div className="toolbar protected-toolbar"><div><h2>{student ? '我的保密求助' : '当前授权求助'}</h2><p>仅读取当前学校和求助授权；页面按钮不能替代系统授权检查。</p></div>
      <div className="button-row"><button type="button" className="secondary" disabled={action.locked} onClick={onRefresh}>刷新授权数据</button>
        {student && <button type="button" disabled={action.locked || !policy.data} onClick={() => { setCreating(true); setSelected(null); setMessage(''); }}>提交保密求助</button>}
      </div>
    </div>
    <ProtectedFeedback action={action} refresh={onRefresh} />
    {message && <p role="status" className="success-strip">{message}</p>}
    {policy.loading && <Loading text="正在读取求助告知与当前校人员…" />}
    {policy.error && <ProtectedError error={policy.error} retry={action.locked ? undefined : onRefresh} />}
    {policy.data && <PolicyNotice />}
    {!student && session.canReceive && <section className="panel protected-queue" aria-label="待接收元数据队列">
      <h2>待接收队列</h2><p>这里只显示元数据，不提供陈述或身份。明确接收后由系统授予有期限的求助权限；非全天值守，待接收不代表已处理。</p>
      {queue.loading && <Loading />}{queue.error && <ProtectedError error={queue.error} retry={action.locked ? undefined : onRefresh} />}
      {queue.data && <>
        {!queue.data.items.length && <p>当前授权队列暂无可接收项。这不表示所有求助都已被处理。</p>}
        <ul className="protected-list">{queue.data.items.map(item => <li key={`${item.id}:${item.version}`}>
          <h3>待接收求助</h3><p>版本 {item.version} · {staffingNames[item.staffing]} · 提交于 {dateTime(item.submittedAt)}</p>
          <form onSubmit={event => {
            event.preventDefault();
            action.run<ProtectedCaseView>({ path: `${protectedCasePath(session.schoolId, item.id)}/claim`, body: { expectedVersion: item.version }, csrf: session.csrfToken, label: '明确接收', onSuccess: changed });
          }}><fieldset disabled={action.locked}>
            <label className="check-label"><input type="checkbox" required />我已核对本项求助的版本与状态，明确接收并承担后续人工跟进，不表示已完成处理。</label>
            <button type="submit" data-testid={`protected-case-claim-${item.id}`}>明确接收</button>
          </fieldset></form>
        </li>)}</ul>
        <div className="pagination"><button type="button" className="quiet" disabled={!queueCursors.length || action.locked} onClick={() => { setQueueCursors(value => value.slice(0, -1)); setSelected(null); }}>上一页待接收</button><span>第 {queueCursors.length + 1} 页</span><button type="button" className="quiet" disabled={!queue.data.nextCursor || action.locked} onClick={() => { if (queue.data?.nextCursor) setQueueCursors(value => [...value, queue.data!.nextCursor!]); setSelected(null); }}>下一页待接收</button></div>
      </>}
    </section>}
    <div className="notice-layout">
      <section className="notice-list" aria-label={student ? '本人求助列表' : '已授权求助列表'}>
        <div className="list-header"><span className="eyebrow">{student ? '仅本人提交' : '仅当前有效求助授权'}</span><small>每页最多 20 项。列表不预览正文；打开时重新读取当前求助访问权限。</small></div>
        {list.loading && <Loading />}{list.error && <ProtectedError error={list.error} retry={action.locked ? undefined : onRefresh} />}
        {list.data && <>
          {!list.data.items.length && <p className="empty-state">当前页无可见求助。未获求助授权的人员不可查看正文。</p>}
          <div className="notice-items">{list.data.items.map(item => <button type="button" key={item.id} data-testid={`protected-case-open-${item.id}`} className={`notice-item ${selected === item.id ? 'selected' : ''}`} aria-pressed={selected === item.id} disabled={action.locked} onClick={() => { setSelected(item.id); setDetailGeneration(value => value + 1); setCreating(false); setMessage(''); }}>
            <span className="badge">{caseStatusNames[item.status]}</span><strong>{student ? '我的求助' : '保密求助'}</strong><span>{staffingNames[item.staffing]}</span><small>{dateTime(item.submittedAt)} · 版本 {item.version}</small>
          </button>)}</div>
          <div className="pagination"><button type="button" className="quiet" disabled={!cursors.length || action.locked} onClick={() => { setCursors(value => value.slice(0, -1)); setSelected(null); setCreating(false); }}>上一页</button><span>第 {cursors.length + 1} 页</span><button type="button" className="quiet" disabled={!list.data.nextCursor || action.locked} onClick={() => { if (list.data?.nextCursor) setCursors(value => [...value, list.data!.nextCursor!]); setSelected(null); setCreating(false); }}>下一页</button></div>
        </>}
      </section>
      <section className="detail-panel" aria-label="求助详情">
        {creating && student && policy.data ? <ProtectedCreateForm policy={policy.data} action={action} session={session} onCreated={changed} onCancel={() => setCreating(false)} /> : selected && policy.data ? <ProtectedCase key={`${selected}:${detailGeneration}`} id={selected} session={session} policy={policy.data} action={action} onAccessFailure={action.accessFailure} onRefresh={onRefresh} onChanged={changed} /> : <div className="empty-state detail-empty"><h2>选择一项当前授权求助</h2><p>{student ? '你只能查看自己的陈述、补充陈述、给你的回应与申诉。' : '待接收队列不提供正文。请先明确接收，或由有权人员授予求助访问权限。'}</p></div>}
      </section>
    </div>
    </div>
  </section>;
}
