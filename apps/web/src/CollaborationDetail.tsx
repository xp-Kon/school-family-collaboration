import { useState } from 'react';
import type { AppointmentView, CollaborationAction, CollaborationEntry } from '../../../packages/contracts/src';
import { collaborationPolicy } from '../../../packages/contracts/src';
import { AppealForm, FactForm, outcomeNames, ProposalForm, ResponseForm, ReviewForm } from './CollaborationForms';
import { schoolDateTime } from './schoolTime';

export const appointmentStatusNames: Record<AppointmentView['status'], string> = { confirmed: '已预约 · 协作中', cancelled: '已取消', completed: '已完成复核' };
const nextNames: Record<AppointmentView['nextAction'], string> = { meet_and_record: '按约沟通，追加事实或分歧', confirm_own_action: '行动负责人本人回应提案', review_actions: '主持教师复核事实与行动', adjust_plan: '协商调整，必要时重新提出行动', closed: '已结束；原监护人可提出申诉', cancelled: '已取消，不再写入' };
const entryNames: Record<CollaborationEntry['kind'], string> = { fact: '事实', disagreement: '分歧', review: '复核', appeal: '申诉' };
const actionNames: Record<CollaborationAction['status'], string> = { proposed: '待本人回应（提案，不是承诺）', accepted: '本人已接受（不代表已完成）', declined: '本人已拒绝' };

type DetailProps = {
  appointment: AppointmentView;
  actorId: string;
  locked: boolean;
  update: (suffix: string, body: object, label: string, success: string) => void;
};

export function CollaborationDetail({ appointment, actorId, locked, update }: DetailProps) {
  const [mode, setMode] = useState<'view' | 'fact' | 'proposal' | 'review' | 'appeal' | 'cancel'>('view');
  const [responding, setResponding] = useState<string | null>(null);
  const host = appointment.hostId === actorId;
  const guardian = appointment.guardianId === actorId;
  const participant = host || guardian;
  const canWrite = participant && appointment.canWrite && appointment.status === 'confirmed';
  const canCancel = participant && appointment.canCancel && appointment.status === 'confirmed';
  const canAppeal = guardian && appointment.canAppeal && appointment.status === 'completed';
  const entriesFull = appointment.entries.length >= collaborationPolicy.maxEntries;
  const actionsFull = appointment.actions.length >= collaborationPolicy.maxActions;
  const replaced = new Set(appointment.actions.map(item => item.supersedesId).filter(Boolean));
  const currentActions = appointment.actions.filter(item => !replaced.has(item.id));
  const hasFact = appointment.entries.some(item => item.kind === 'fact');
  const hasActions = currentActions.length > 0;
  const allResponded = hasActions && currentActions.every(item => item.status !== 'proposed');
  const completeHistory = !appointment.historyTruncated;
  const canReview = canWrite && host && appointment.canReview && hasFact && allResponded && !entriesFull && completeHistory;
  const personName = (id: string) => id === appointment.hostId ? `${appointment.hostName}（主持教师）` : id === appointment.guardianId ? `${appointment.guardianName}（原监护人）` : '未识别的参与人';
  const finishForm = () => { setMode('view'); setResponding(null); };
  if (!participant) return <p className="info-strip" role="alert">当前身份不是本次预约的主持教师或原监护人，无权查看或操作。请刷新授权数据。</p>;
  return <>
    <article className="notice-content">
      <div className="heading-actions"><h2>{appointment.studentName}的预约沟通</h2>
        {canCancel && <button type="button" className="danger-quiet" disabled={locked} onClick={() => { setMode('cancel'); setResponding(null); }}>取消本次预约</button>}
      </div>
      <dl className="notice-meta">
        <div><dt>当前状态</dt><dd>{appointmentStatusNames[appointment.status]}</dd></div>
        <div><dt>班级</dt><dd>{appointment.className}</dd></div>
        <div><dt>主持教师</dt><dd>{appointment.hostName}</dd></div>
        <div><dt>原监护人</dt><dd>{appointment.guardianName}</dd></div>
        <div><dt>沟通时段</dt><dd>{schoolDateTime(appointment.startsAt)} 至 {schoolDateTime(appointment.endsAt)}</dd></div>
        <div><dt>沟通方式</dt><dd>{appointment.channel === 'in_person' ? '当面' : '电话'}</dd></div>
        <div><dt>当前版本</dt><dd>{appointment.version}</dd></div>
        <div><dt>下一步</dt><dd>{nextNames[appointment.nextAction]}</dd></div>
        <div><dt>复核负责人</dt><dd>{appointment.hostName}；每项行动另由指定负责人本人回应。</dd></div>
      </dl>
      <h3>沟通主题</h3><p className="collaboration-text">{appointment.topic}</p>
      <p className="info-strip">{collaborationPolicy.notice}</p>
      {appointment.status === 'cancelled' && <p className="info-strip" role="status">本次预约已取消，全部写入入口已关闭，历史仅供查看。</p>}
      {appointment.status === 'completed' && <p className="info-strip">本次复核已完成，不再追加记录、提案、回应或取消。{canAppeal ? '仅原监护人可以明确申诉重开。' : '当前身份不能申诉重开。'}</p>}
      {appointment.status === 'confirmed' && !canWrite && <p className="info-strip" role="alert">当前身份没有写入权限，只能查看。</p>}
      {appointment.historyTruncated && <p className="info-strip" role="alert">历史记录不完整，本页不是全部记录。为避免误判替代关系，已停用提案、行动回应和复核，请重新加载核实。</p>}
    </article>
    {entriesFull && <p className="form-error" role="alert">已达 50 条沟通记录上限，不能再追加事实、分歧、复核或申诉；原记录保留，不自动覆盖或拆分预约。</p>}
    {actionsFull && <p className="form-error" role="alert">已达 50 项行动上限，不能新增或替代提案；已有行动仍可由负责人回应，旧记录不会被删除。</p>}
    <section className="workflow-section" aria-label="预约后续操作">
      <div className="section-heading"><h3>本次预约的后续操作</h3>
        {mode === 'view' && (canWrite || canAppeal) && <div className="button-row">
          {canWrite && <><button type="button" disabled={locked || entriesFull} onClick={() => { setMode('fact'); setResponding(null); }}>追加事实或分歧</button><button type="button" className="secondary" disabled={locked || actionsFull || !completeHistory} onClick={() => { setMode('proposal'); setResponding(null); }}>提出行动建议</button></>}
          {canWrite && host && <button type="button" className="secondary" disabled={locked || !canReview} onClick={() => { setMode('review'); setResponding(null); }}>主持教师复核</button>}
          {canAppeal && <button type="button" disabled={locked || entriesFull} onClick={() => setMode('appeal')}>对复核提出申诉</button>}
        </div>}
      </div>
      <p>这里的行动只属于本次预约，不是独立的学生支持计划；系统没有真实提醒。</p>
      {canWrite && host && !canReview && <p className="field-help">暂不能复核：{!hasFact ? '须先有事实记录。' : ''}{!hasActions ? '须先有行动提案。' : !allResponded ? '当前未被替代的行动须全部由各负责人本人接受或拒绝。' : ''}{entriesFull ? '沟通记录已满。' : ''}{!completeHistory ? '须先核实完整历史。' : ''}{hasFact && allResponded && !entriesFull && completeHistory && !appointment.canReview ? '当前没有复核权限。' : ''}</p>}
      {mode === 'fact' && canWrite && !entriesFull && <FactForm locked={locked} onCancel={finishForm} onSubmit={body => update('entries', body, '保存沟通记录', '已追加沟通记录，原事实与分歧保留。')} />}
      {mode === 'proposal' && canWrite && !actionsFull && completeHistory && <ProposalForm appointment={appointment} locked={locked} onCancel={finishForm} onSubmit={body => update('actions', body, '保存行动提案', '行动提案已保存，尚不是承诺。须由负责人本人明确接受或拒绝；被替代的旧记录保留且不能再确认。')} />}
      {mode === 'review' && canReview && <ReviewForm locked={locked} onCancel={finishForm} onSubmit={body => update('review', body, '保存复核结论', body.outcome === 'adjust' ? '复核已保存为调整行动，预约仍在协作中；没有自动提出或接受新行动。' : '复核结论已保存，本次预约已完成。原监护人可明确申诉重开。')} />}
      {mode === 'appeal' && canAppeal && !entriesFull && <AppealForm locked={locked} onCancel={finishForm} onSubmit={body => update('appeal', body, '提交申诉', '申诉已保存，本次预约已重开；原复核和行动历史保留。')} />}
      {mode === 'cancel' && canCancel && <form className="confirmation" aria-label="取消本次预约" onSubmit={event => { event.preventDefault(); if (!locked) update('cancel', {}, '取消本次预约', '已取消本次预约，历史记录保留，不再允许写入。'); }}><h3>确认取消本次预约</h3><p>仅取消本次沟通，已有事实、分歧与行动保留，不表示真实通知已送达。</p><fieldset disabled={locked}><label className="check-label"><input type="checkbox" required />我已核对本次预约，确认取消并停止后续写入。</label><div className="button-row"><button type="submit" className="danger-quiet">确认取消预约</button><button type="button" className="secondary" onClick={finishForm}>保留预约</button></div></fieldset></form>}
    </section>
    <section className="workflow-section" aria-label="行动与本人回应">
      <h3>行动与本人回应</h3><p>待回应不等于已接受，本人接受也不等于已完成；被替代的记录保留原回应，但不能再确认。</p>
      {!appointment.actions.length && <p>尚无行动提案。</p>}
      <ol className="collaboration-history">{appointment.actions.slice(0, collaborationPolicy.maxActions).map(item => {
        const superseded = replaced.has(item.id);
        const canRespond = canWrite && completeHistory && !superseded && item.status === 'proposed' && item.ownerId === actorId;
        return <li key={item.id} className="collaboration-action" aria-label={`行动：${item.description}`}>
          <h4 className="collaboration-text">{item.description}</h4>
          <p><span className="badge">{superseded ? '已被新提案替代 · 不可再确认' : '当前行动'}</span></p>
          <dl className="notice-meta">
            <div><dt>回应状态</dt><dd>{actionNames[item.status]}</dd></div><div><dt>行动负责人</dt><dd>{personName(item.ownerId)}</dd></div>
            <div><dt>截止时间</dt><dd>{schoolDateTime(item.dueAt)}</dd></div><div><dt>成功标准</dt><dd className="collaboration-text">{item.successCriterion}</dd></div>
            <div><dt>提案人</dt><dd>{personName(item.proposedBy)}</dd></div><div><dt>提案时间</dt><dd>{schoolDateTime(item.createdAt)}</dd></div>
            {item.supersedesId && <div><dt>替代旧行动</dt><dd className="collaboration-text">{appointment.actions.find(old => old.id === item.supersedesId)?.description ?? '旧行动未包含在当前历史中'}</dd></div>}
            {item.status !== 'proposed' && <><div><dt>{item.status === 'declined' ? '拒绝说明' : '回应说明'}</dt><dd className="collaboration-text">{item.responseNote || '未填写说明'}</dd></div><div><dt>回应时间</dt><dd>{schoolDateTime(item.respondedAt)}</dd></div></>}
          </dl>
          {canRespond && (responding === item.id ? <ResponseForm locked={locked} onCancel={() => setResponding(null)} onSubmit={body => update(`actions/${encodeURIComponent(item.id)}/respond`, body, '保存本人行动回应', body.decision === 'accept' ? '已保存本人接受行动的明确回应，不代表行动已完成。' : '已保存本人拒绝行动及拒绝说明，不会记为接受。')} /> : <button type="button" className="secondary" aria-label={`本人回应行动：${item.description}`} disabled={locked} onClick={() => { setMode('view'); setResponding(item.id); }}>本人回应行动</button>)}
          {!superseded && item.status === 'proposed' && item.ownerId !== actorId && <p className="field-help">等待 {personName(item.ownerId)} 本人回应；你不能代为接受或拒绝。</p>}
        </li>;
      })}</ol>
    </section>
    <section className="workflow-section" aria-label="沟通与复核历史">
      <h3>沟通与复核历史</h3><p>事实、分歧、复核与申诉分别保留；发生时间与记录时间分开显示，提交时会校验版本。</p>
      {!appointment.entries.length && <p>尚无沟通记录。</p>}
      <ol className="collaboration-history">{appointment.entries.slice(0, collaborationPolicy.maxEntries).map(entry => <li key={entry.id}>
        <h4>{entryNames[entry.kind]} · 版本 {entry.version}{entry.outcome ? ` · ${outcomeNames[entry.outcome]}` : ''}</h4>
        <p className="collaboration-text">{entry.text}</p>
        <dl className="notice-meta"><div><dt>记录人</dt><dd>{personName(entry.authorId)}</dd></div><div><dt>记录时间</dt><dd>{schoolDateTime(entry.createdAt)}</dd></div>{entry.source !== null && <div><dt>事实来源</dt><dd className="collaboration-text">{entry.source}</dd></div>}{entry.occurredAt !== null && <div><dt>发生时间</dt><dd>{schoolDateTime(entry.occurredAt)}</dd></div>}</dl>
      </li>)}</ol>
    </section>
  </>;
}
