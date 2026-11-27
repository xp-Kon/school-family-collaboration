import { useId, useState } from 'react';
import type { AppointmentInput, AppointmentSlotInput, AppointmentSlotView, AppointmentView, CollaborationActionInput, CollaborationFactInput, CollaborationResponseInput, CollaborationReviewInput, SchoolContext } from '../../../packages/contracts/src';
import { collaborationPolicy } from '../../../packages/contracts/src';
import { schoolDateTime, schoolInstant } from './schoolTime';

type FormProps<T> = { locked: boolean; onSubmit: (input: T) => void; onCancel: () => void };

export function SlotForm({ classes, locked, onSubmit, onCancel }: FormProps<AppointmentSlotInput> & { classes: SchoolContext['classes'] }) {
  const prefix = useId();
  const [input, setInput] = useState({ classId: '', startsAt: '', endsAt: '', capacity: '1' });
  const [error, setError] = useState('');
  return <form className="notice-form" aria-label="创建预约时段" onSubmit={event => {
    event.preventDefault();
    if (locked) return;
    const startsAt = schoolInstant(input.startsAt), endsAt = schoolInstant(input.endsAt), capacity = Number(input.capacity);
    if (!startsAt || !endsAt || Date.parse(endsAt) <= Date.parse(startsAt) || Date.parse(endsAt) - Date.parse(startsAt) > collaborationPolicy.maxSlotHours * 3600000) { setError('请填写有效的学校时间：结束须晚于开始，每个时段最长 4 小时。'); return; }
    if (!classes.some(item => item.id === input.classId) || !Number.isInteger(capacity) || capacity < 1 || capacity > collaborationPolicy.maxCapacity) { setError('请选择已授权班级，容量须为 1–10 的整数。'); return; }
    setError(''); onSubmit({ ...input, startsAt, endsAt, capacity });
  }}>
    <h2>创建预约时段</h2><p className="info-strip">按学校时区填写。创建时段不等于替家庭预约。</p>
    <fieldset disabled={locked}>
      <label htmlFor={`${prefix}-class`}>预约班级</label><select id={`${prefix}-class`} required value={input.classId} onChange={event => setInput({ ...input, classId: event.target.value })}><option value="">请选择授权班级</option>{classes.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select>
      <div className="form-grid form-grid-three"><div><label htmlFor={`${prefix}-start`}>时段开始时间</label><input id={`${prefix}-start`} type="datetime-local" required value={input.startsAt} onChange={event => setInput({ ...input, startsAt: event.target.value })} /></div><div><label htmlFor={`${prefix}-end`}>时段结束时间</label><input id={`${prefix}-end`} type="datetime-local" required value={input.endsAt} onChange={event => setInput({ ...input, endsAt: event.target.value })} /></div><div><label htmlFor={`${prefix}-capacity`}>预约容量（1–10）</label><input id={`${prefix}-capacity`} type="number" min={1} max={collaborationPolicy.maxCapacity} step={1} required value={input.capacity} onChange={event => setInput({ ...input, capacity: event.target.value })} /></div></div>
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="button-row"><button type="submit">创建预约时段</button><button type="button" className="secondary" onClick={onCancel}>取消创建</button></div>
    </fieldset>
  </form>;
}

export function BookingForm({ slot, student, locked, onSubmit, onCancel }: FormProps<AppointmentInput> & { slot: AppointmentSlotView; student: SchoolContext['students'][number] }) {
  const prefix = useId();
  const [topic, setTopic] = useState('');
  const [channel, setChannel] = useState<AppointmentInput['channel'] | ''>('');
  const [error, setError] = useState('');
  return <form className="notice-form" aria-label="预约沟通" onSubmit={event => {
    event.preventDefault();
    if (locked || !channel) return;
    if (!topic.trim()) { setError('请填写一般沟通主题，不能只含空白；健康、侵害或举报请使用独立保密求助入口。'); return; }
    setError(''); onSubmit({ slotId: slot.id, expectedVersion: slot.version, studentId: student.id, topic: topic.trim(), channel });
  }}>
    <h3>预约沟通</h3><p>预约孩子：{student.name} · {student.className}</p><p className="field-help">预约不代表同意任何家庭行动；是否仍可预约以时段状态为准，不显示其他预约者或人数。</p>
    <fieldset disabled={locked}>
      <label htmlFor={`${prefix}-topic`}>沟通主题</label><textarea id={`${prefix}-topic`} rows={3} required maxLength={collaborationPolicy.maxTopicLength} value={topic} onChange={event => setTopic(event.target.value)} />
      <label htmlFor={`${prefix}-channel`}>沟通方式</label><select id={`${prefix}-channel`} required value={channel} onChange={event => setChannel(event.target.value as AppointmentInput['channel'] | '')}><option value="">请选择沟通方式</option><option value="in_person">当面</option><option value="phone">电话</option></select>
      <label className="check-label"><input type="checkbox" required />我已核对孩子、教师与时段，确认预约本次一般沟通。</label>
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="button-row"><button type="submit">确认预约</button><button type="button" className="secondary" onClick={onCancel}>返回时段列表</button></div>
    </fieldset>
  </form>;
}

export function FactForm({ locked, onSubmit, onCancel }: FormProps<Omit<CollaborationFactInput, 'expectedVersion'>>) {
  const prefix = useId();
  const [kind, setKind] = useState<'fact' | 'disagreement'>('fact');
  const [text, setText] = useState('');
  const [source, setSource] = useState('');
  const [occurredAt, setOccurredAt] = useState('');
  const [error, setError] = useState('');
  return <form className="notice-form" aria-label="追加沟通记录" onSubmit={event => {
    event.preventDefault();
    if (locked) return;
    if (!text.trim()) { setError('记录内容不能只含空白。'); return; }
    const instant = schoolInstant(occurredAt);
    if (kind === 'fact' && (!source.trim() || !instant)) { setError('事实须注明来源及有效的发生时间（北京时间）。'); return; }
    setError(''); onSubmit({ kind, text: text.trim(), ...(kind === 'fact' ? { source: source.trim(), occurredAt: instant! } : {}) });
  }}><h3>追加沟通记录</h3><p className="field-help">只追加，不覆盖历史。区分可核实事实与不同意见，不填写健康、侵害或举报材料。</p><fieldset disabled={locked}>
    <label htmlFor={`${prefix}-kind`}>记录类型</label><select id={`${prefix}-kind`} value={kind} onChange={event => setKind(event.target.value as typeof kind)}><option value="fact">事实</option><option value="disagreement">分歧</option></select>
    <label htmlFor={`${prefix}-text`}>记录内容</label><textarea id={`${prefix}-text`} rows={4} required maxLength={collaborationPolicy.maxTextLength} value={text} onChange={event => setText(event.target.value)} />
    {kind === 'fact' && <><label htmlFor={`${prefix}-source`}>事实来源</label><input id={`${prefix}-source`} required maxLength={500} value={source} onChange={event => setSource(event.target.value)} /><label htmlFor={`${prefix}-occurred`}>事实发生时间（学校时区）</label><input id={`${prefix}-occurred`} type="datetime-local" required value={occurredAt} onChange={event => setOccurredAt(event.target.value)} /></>}
    {error && <p className="form-error" role="alert">{error}</p>}<div className="button-row"><button type="submit">保存沟通记录</button><button type="button" className="secondary" onClick={onCancel}>取消追加</button></div>
  </fieldset></form>;
}

export function ProposalForm({ appointment, locked, onSubmit, onCancel }: FormProps<Omit<CollaborationActionInput, 'expectedVersion'>> & { appointment: AppointmentView }) {
  const prefix = useId();
  const [input, setInput] = useState({ description: '', ownerId: '', dueAt: '', successCriterion: '', supersedesId: '' });
  const [error, setError] = useState('');
  const replaced = new Set(appointment.actions.map(item => item.supersedesId).filter(Boolean));
  const current = appointment.actions.filter(item => !replaced.has(item.id));
  return <form className="notice-form" aria-label="提出行动建议" onSubmit={event => {
    event.preventDefault();
    if (locked) return;
    const dueAt = schoolInstant(input.dueAt);
    if (!dueAt || !input.description.trim() || !input.successCriterion.trim() || ![appointment.hostId, appointment.guardianId].includes(input.ownerId)) { setError('请填写目标、有效的截止时间、成功标准，并选择本次预约的教师或原监护人负责。'); return; }
    if (input.supersedesId && !current.some(item => item.id === input.supersedesId && item.ownerId === input.ownerId)) { setError('旧行动已被替代，请重新读取后再提案。'); return; }
    setError(''); onSubmit({ description: input.description.trim(), ownerId: input.ownerId, dueAt, successCriterion: input.successCriterion.trim(), ...(input.supersedesId ? { supersedesId: input.supersedesId } : {}) });
  }}><h3>提出行动建议</h3><p className="info-strip">提案不是承诺，只有负责人本人接受或拒绝后才会记录回应。重新提案将保留旧记录，但旧行动不能再确认。</p><fieldset disabled={locked}>
    <label htmlFor={`${prefix}-supersedes`}>替代旧行动（可选）</label><select id={`${prefix}-supersedes`} value={input.supersedesId} onChange={event => setInput({ ...input, supersedesId: event.target.value })}><option value="">独立的新提案，不替代旧行动</option>{current.map(item => <option key={item.id} value={item.id}>{item.description}</option>)}</select>
    <label htmlFor={`${prefix}-description`}>行动目标</label><textarea id={`${prefix}-description`} required rows={3} maxLength={collaborationPolicy.maxTextLength} value={input.description} onChange={event => setInput({ ...input, description: event.target.value })} />
    <label htmlFor={`${prefix}-owner`}>行动负责人</label><select id={`${prefix}-owner`} required value={input.ownerId} onChange={event => setInput({ ...input, ownerId: event.target.value })}><option value="">请选择本次预约参与人</option><option value={appointment.hostId}>{appointment.hostName} · 主持教师</option><option value={appointment.guardianId}>{appointment.guardianName} · 原监护人</option></select>
    <label htmlFor={`${prefix}-due`}>行动截止时间（学校时区）</label><input id={`${prefix}-due`} type="datetime-local" required value={input.dueAt} onChange={event => setInput({ ...input, dueAt: event.target.value })} />
    <label htmlFor={`${prefix}-criterion`}>成功标准</label><textarea id={`${prefix}-criterion`} required rows={3} maxLength={500} value={input.successCriterion} onChange={event => setInput({ ...input, successCriterion: event.target.value })} />
    {error && <p className="form-error" role="alert">{error}</p>}<div className="button-row"><button type="submit">保存行动提案</button><button type="button" className="secondary" onClick={onCancel}>取消提案</button></div>
  </fieldset></form>;
}

export function ResponseForm({ locked, onSubmit, onCancel }: FormProps<Omit<CollaborationResponseInput, 'expectedVersion'>>) {
  const prefix = useId();
  const [decision, setDecision] = useState<CollaborationResponseInput['decision'] | ''>('');
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  return <form className="confirmation" aria-label="本人行动确认" onSubmit={event => {
    event.preventDefault();
    if (locked || !decision) return;
    setError(''); onSubmit({ decision, note: note.trim() });
  }}><h4>本人行动确认</h4><p>这是你本人负责的行动。接受与拒绝均须明确确认；查看、预约和提案都不代表接受。</p><fieldset disabled={locked}>
    <label htmlFor={`${prefix}-decision`}>本人决定</label><select id={`${prefix}-decision`} required value={decision} onChange={event => setDecision(event.target.value as typeof decision)}><option value="">请选择，不会自动接受</option><option value="accept">接受行动</option><option value="decline">拒绝行动</option></select>
    <label htmlFor={`${prefix}-note`}>{decision === 'decline' ? '拒绝说明（可选）' : '回应说明（可选）'}</label><textarea id={`${prefix}-note`} rows={3} maxLength={collaborationPolicy.maxTextLength} value={note} onChange={event => setNote(event.target.value)} />
    <label className="check-label"><input type="checkbox" required />我就是该行动负责人，已核对目标、期限和成功标准，确认提交本人选择，不代他人回应。</label>
    {error && <p className="form-error" role="alert">{error}</p>}<div className="button-row"><button type="submit">确认本人回应</button><button type="button" className="secondary" onClick={onCancel}>暂不回应</button></div>
  </fieldset></form>;
}

export const outcomeNames: Record<CollaborationReviewInput['outcome'], string> = { improved: '已有改善', not_improved: '尚未改善', insufficient: '证据不足', adjust: '调整行动' };

export function ReviewForm({ locked, onSubmit, onCancel }: FormProps<Omit<CollaborationReviewInput, 'expectedVersion'>>) {
  const prefix = useId();
  const [outcome, setOutcome] = useState<CollaborationReviewInput['outcome'] | ''>('');
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  return <form className="notice-form" aria-label="主持教师复核" onSubmit={event => {
    event.preventDefault();
    if (locked || !outcome) return;
    if (!text.trim()) { setError('请填写复核依据与结论，不能只含空白。'); return; }
    setError(''); onSubmit({ outcome, text: text.trim() });
  }}><h3>主持教师复核</h3><p className="info-strip">须已有事实与行动，且当前未被替代的行动均已回应。“调整行动”以外的结论都会结束本次预约。</p><fieldset disabled={locked}>
    <label htmlFor={`${prefix}-outcome`}>复核结论</label><select id={`${prefix}-outcome`} required value={outcome} onChange={event => setOutcome(event.target.value as typeof outcome)}><option value="">请选择复核结论</option>{Object.entries(outcomeNames).map(([value, name]) => <option key={value} value={value}>{name}{value === 'adjust' ? '（继续协作）' : '（结束预约）'}</option>)}</select>
    <label htmlFor={`${prefix}-text`}>复核说明</label><textarea id={`${prefix}-text`} required rows={4} maxLength={collaborationPolicy.maxTextLength} value={text} onChange={event => setText(event.target.value)} />
    <label className="check-label"><input type="checkbox" required />我已核对事实和各负责人回应，确认保存本次复核结论。</label>
    {error && <p className="form-error" role="alert">{error}</p>}<div className="button-row"><button type="submit">保存复核结论</button><button type="button" className="secondary" onClick={onCancel}>取消复核</button></div>
  </fieldset></form>;
}

export function AppealForm({ locked, onSubmit, onCancel }: FormProps<{ text: string }>) {
  const prefix = useId();
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  return <form className="notice-form" aria-label="原监护人申诉" onSubmit={event => {
    event.preventDefault();
    if (locked) return;
    if (!text.trim()) { setError('请填写申诉说明，不能只含空白。'); return; }
    setError(''); onSubmit({ text: text.trim() });
  }}><h3>原监护人申诉</h3><p className="info-strip">申诉会重开本次预约并保留原记录，不会代替任何人接受行动。</p><fieldset disabled={locked}>
    <label htmlFor={`${prefix}-text`}>申诉说明</label><textarea id={`${prefix}-text`} required rows={4} maxLength={collaborationPolicy.maxTextLength} value={text} onChange={event => setText(event.target.value)} />
    <label className="check-label"><input type="checkbox" required />我是发起本次预约的原监护人，确认提交申诉并重开沟通。</label>
    {error && <p className="form-error" role="alert">{error}</p>}<div className="button-row"><button type="submit">提交申诉并重开</button><button type="button" className="secondary" onClick={onCancel}>取消申诉</button></div>
  </fieldset></form>;
}

export function CancelSlotForm({ slot, locked, onSubmit }: { slot: AppointmentSlotView; locked: boolean; onSubmit: () => void }) {
  return <form className="confirmation" aria-label="取消预约时段" onSubmit={event => { event.preventDefault(); if (!locked) onSubmit(); }}><h3>取消预约时段</h3><p>{schoolDateTime(slot.startsAt)} 至 {schoolDateTime(slot.endsAt)}</p><p>取消后，该时段仍在协作中的预约会一并取消；已完成的预约和历史记录保留。</p><fieldset disabled={locked}><label className="check-label"><input type="checkbox" required />我确认取消这个时段及其仍在协作中的预约，保留已完成预约和历史记录。</label><button type="submit" className="danger-quiet">确认取消时段</button></fieldset></form>;
}
