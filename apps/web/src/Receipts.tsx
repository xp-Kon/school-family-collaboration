import { useId, useState } from 'react';
import type { NotificationView, Receipt, ResponseInput, ResponseType } from '../../../packages/contracts/src';
import type { NoticesProps } from './Notices';
import { dateTime, noticePath } from './ui';

type ReceiptProps = NoticesProps & { notice: NotificationView; changed: () => void };
const deliveryNames = { queued: '排队中', accepted: '消息已进入队列', suppressed: '未发送' };
const channelNames = { online: '线上', phone: '电话登记', paper: '纸面登记' };

export function ReceiptTable({ notice }: { notice: NotificationView }) {
  return <section className="workflow-section" aria-labelledby="receipts-title"><span className="eyebrow">内容版本 {notice.contentVersion}</span><h3 id="receipts-title">回应记录，分开看</h3><p>排队或消息进入队列不等于真实送达，也不等于已读。确认收到不代表同意参加。电话与纸面登记不代表线上签收。</p>
    <div className="table-scroll" tabIndex={0} role="region" aria-label="当前内容版本回执表，可横向滚动"><table><caption>{notice.status === 'withdrawn' ? '撤回时保留的回执记录' : '当前内容版本的接收与回应状态'}</caption><thead><tr><th scope="col">学生 / 监护人</th><th scope="col">消息投递状态</th><th scope="col">已读</th><th scope="col">确认收到</th><th scope="col">参加意愿</th><th scope="col">登记渠道</th></tr></thead><tbody>{notice.recipients.map(row => <tr key={`${row.studentId}:${row.guardianId}`}><th scope="row">{row.studentName}<small>{row.guardianName}</small></th><td>{deliveryNames[row.delivery]}</td><td>{row.readAt ? <><span className="state-positive">已读</span><small>{dateTime(row.readAt)}</small></> : '未读'}</td><td>{notice.kind === 'information' ? '不适用' : row.receivedAt ? <><span className="state-positive">已确认收到</span><small>{dateTime(row.receivedAt)}</small></> : '待确认'}</td><td>{notice.kind !== 'action' ? '不适用' : row.participation === 'yes' ? '同意参加' : row.participation === 'no' ? '不参加' : '未表达'}</td><td>{row.channel ? channelNames[row.channel] : '暂无记录'}</td></tr>)}</tbody></table></div>
    {!notice.recipients.length && <p className="empty-state compact">当前没有接收人记录。</p>}
    <small className="field-help">登记渠道以当前记录为准；没有返回时间的状态不会补造。旧版本的回执不作为本版本完成依据。</small>
  </section>;
}

export function GuardianResponses({ notice, session, membership, context, action, changed, announce }: ReceiptProps) {
  const ownRows = notice.recipients.filter(row => row.guardianId === session.user.id && context.students.some(student => student.id === row.studentId));
  function respond(row: Receipt, type: ResponseType, value?: 'yes' | 'no') {
    const input: ResponseInput = { expectedVersion: notice.version, contentVersion: notice.contentVersion, studentId: row.studentId, type, channel: 'online', ...(value ? { value } : {}) };
    const label = type === 'read' ? '标记已读' : type === 'received' ? '确认收到' : value === 'yes' ? '登记同意参加' : '登记不参加';
    action.run<NotificationView>({ path: `${noticePath(membership.schoolId, notice.id)}/responses`, body: input, csrf: session.csrfToken, label, onSuccess: () => { changed(); announce(`${row.studentName}：${label}已记录，仅对应内容版本 ${notice.contentVersion}。`); } });
  }
  return <section className="workflow-section"><span className="eyebrow">由你明确回应</span><h3>每个孩子，分别确认</h3><p>当前为内容版本 {notice.contentVersion}。打开详情不会产生已读记录；旧版回执不视为新版完成。</p>
    {!ownRows.length && <p className="info-strip">当前没有需要你回应的通知。</p>}
    <div className="children-responses">{ownRows.map(row => <section className="child-card" key={`${row.studentId}:${row.guardianId}`} aria-label={`${row.studentName}的当前版本回应`}><h4>{row.studentName}<span>内容版本 {notice.contentVersion}</span></h4>
      <div className="response-row"><div><strong>阅读状态</strong><p>{row.readAt ? `已读 · ${dateTime(row.readAt)}` : '尚未标记已读'}</p></div><button type="button" className="secondary" disabled={action.locked || !!row.readAt} aria-label={`${row.studentName}：标记已读`} onClick={() => respond(row, 'read')}>{row.readAt ? '已标记已读' : '标记已读'}</button></div>
      {notice.kind !== 'information' && <div className="response-row"><div><strong>确认收到</strong><p>{row.receivedAt ? `已确认收到 · ${dateTime(row.receivedAt)}` : '只表示已收到，不代表参加意愿'}</p></div><button type="button" disabled={action.locked || !!row.receivedAt} aria-label={`${row.studentName}：确认收到`} onClick={() => respond(row, 'received')}>{row.receivedAt ? '已确认收到' : '确认收到'}</button></div>}
      {notice.kind === 'action' && <div className="response-row participation"><div><strong>活动参加意愿</strong><p>{row.participation === 'yes' ? '当前版本：同意参加' : row.participation === 'no' ? '当前版本：不参加' : '请独立表达意愿，不会自动勾选同意'}</p></div><div className="button-row"><button type="button" disabled={action.locked || row.participation !== null} aria-label={`${row.studentName}：同意参加`} onClick={() => respond(row, 'participation', 'yes')}>同意参加</button><button type="button" className="secondary" disabled={action.locked || row.participation !== null} aria-label={`${row.studentName}：不参加`} onClick={() => respond(row, 'participation', 'no')}>不参加</button></div>{row.participation !== null && <small>本版本意愿已记录，不能静默覆盖；如需更正，请联系教师核实。</small>}</div>}
      {row.channel && <p className="fine-print">登记渠道：{channelNames[row.channel]}。电话或纸面记录不是线上签收。</p>}
    </section>)}</div>
  </section>;
}

export function OfflineReceipt({ notice, session, membership, action, changed, announce, onCancel }: ReceiptProps & { onCancel: () => void }) {
  const prefix = useId();
  const [recipientKey, setRecipientKey] = useState('');
  const [channel, setChannel] = useState<'phone' | 'paper'>('phone');
  const [type, setType] = useState<ResponseType>(notice.kind === 'information' ? 'read' : 'received');
  const [value, setValue] = useState<'yes' | 'no' | ''>('');
  const selected = notice.recipients.find(row => `${row.studentId}:${row.guardianId}` === recipientKey);
  return <form className="confirmation" onSubmit={event => {
    event.preventDefault();
    if (!selected || (type === 'participation' && !value)) return;
    const body: ResponseInput = { expectedVersion: notice.version, contentVersion: notice.contentVersion, studentId: selected.studentId, guardianId: selected.guardianId, channel, type, ...(type === 'participation' && value ? { value } : {}) };
    action.run<NotificationView>({ path: `${noticePath(membership.schoolId, notice.id)}/responses`, body, csrf: session.csrfToken, label: '登记线下回执', onSuccess: () => { changed(); announce('电话或纸面回执已登记，不代表线上签收。'); } });
  }}><h3>登记电话或纸面回执</h3><p>仅登记已实际核实的回应；每次明确指定学生、监护人、渠道与回应类型。不会批量代签或伪造线上回执。</p><fieldset disabled={action.locked}>
    <label htmlFor={`${prefix}-recipient`}>接收人（学生 / 监护人）</label><select id={`${prefix}-recipient`} required value={recipientKey} onChange={event => setRecipientKey(event.target.value)}><option value="">请选择具体接收人</option>{notice.recipients.map(row => <option key={`${row.studentId}:${row.guardianId}`} value={`${row.studentId}:${row.guardianId}`}>{row.studentName} / {row.guardianName}</option>)}</select>
    <div className="form-grid"><div><label htmlFor={`${prefix}-channel`}>登记渠道</label><select id={`${prefix}-channel`} value={channel} onChange={event => setChannel(event.target.value as 'phone' | 'paper')}><option value="phone">电话</option><option value="paper">纸面</option></select></div><div><label htmlFor={`${prefix}-type`}>回应类型</label><select id={`${prefix}-type`} value={type} onChange={event => { setType(event.target.value as ResponseType); setValue(''); }}><option value="read">已读</option>{notice.kind !== 'information' && <option value="received">确认收到</option>}{notice.kind === 'action' && <option value="participation">参加意愿</option>}</select></div></div>
    {type === 'participation' && <><label htmlFor={`${prefix}-value`}>参加意愿</label><select id={`${prefix}-value`} required value={value} onChange={event => setValue(event.target.value as 'yes' | 'no' | '')}><option value="">请按已核实的意愿选择</option><option value="yes">同意参加</option><option value="no">不参加</option></select></>}
    <label className="check-label"><input type="checkbox" required />我已核实所选监护人对该学生、本内容版本的实际回应。</label><div className="button-row"><button type="submit">保存线下回执</button><button type="button" className="secondary" onClick={onCancel}>取消登记</button></div>
  </fieldset></form>;
}
