import { useId, useRef, useState } from 'react';
import type { AttendanceCorrectionInput, AttendanceInput, AttendanceKind, AttendanceSlot, AttendanceView, SchoolContext } from '../../../packages/contracts/src';
import { schoolDate, schoolInstant } from './schoolTime';

const calendarDate = (value: string) => new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', dateStyle: 'long' }).format(new Date(`${value}T00:00:00+08:00`));

export const attendanceNames: Record<AttendanceKind, string> = { arrived: '已到校', departed: '已离校', absent: '缺勤', late: '迟到', missing_record: '缺少记录' };
export const slotNames: Record<AttendanceSlot, string> = { morning: '上午', afternoon: '下午' };

export function ObservationForm({ record, students, date, locked, onSubmit, onCancel }: { record?: AttendanceView; students: SchoolContext['students']; date: string; locked: boolean; onSubmit: (input: AttendanceInput) => void; onCancel: () => void }) {
  const prefix = useId();
  const kindRef = useRef<HTMLSelectElement>(null);
  const occurredRef = useRef<HTMLInputElement>(null);
  const sourceRef = useRef<HTMLInputElement>(null);
  const noteRef = useRef<HTMLTextAreaElement>(null);
  const [input, setInput] = useState<Omit<AttendanceInput, 'kind'>>({ studentId: record?.studentId ?? '', slot: record?.slot ?? 'morning', occurredAt: '', source: '', note: '' });
  const [kind, setKind] = useState<AttendanceKind | ''>('');
  const [error, setError] = useState('');
  return <form className="notice-form" aria-label={record ? '补充到离校事件' : '记录实际考勤'} onSubmit={event => {
    event.preventDefault();
    const occurredAt = schoolInstant(input.occurredAt);
    if (!kind || !occurredAt || schoolDate(occurredAt) !== date) {
      setError('请选择实际情况，并填写与当前考勤日期相同的有效发生时间。');
      (!kind ? kindRef : occurredRef).current?.focus();
      return;
    }
    if (!input.source.trim() || !input.note.trim()) {
      setError('记录来源和观察说明不能为空或只含空白。请只填写必要的核实信息。');
      (!input.source.trim() ? sourceRef : noteRef).current?.focus();
      return;
    }
    setError(''); onSubmit({ ...input, kind, occurredAt, source: input.source.trim(), note: input.note.trim() });
  }}>
    <h2>{record ? '补充到离校事件' : '记录实际考勤'}</h2>
    <p className="info-strip">{record ? `向 ${record.studentName} ${calendarDate(date)} ${slotNames[record.slot]} 的当前记录追加独立观察，保留原始历史；矛盾或乱序事件需核实。` : '记录独立观察，不依据请假批准推定到离校。同一学生、日期和时段只有一条当前记录；已有记录请用补充事件。'}</p>
    <fieldset disabled={locked}>
      {!record && <><label htmlFor={`${prefix}-student`}>考勤学生</label><select id={`${prefix}-student`} value={input.studentId} required onChange={event => setInput({ ...input, studentId: event.target.value })}><option value="">请选择当前班级学生</option>{students.map(student => <option key={student.id} value={student.id}>{student.name} · {student.className}</option>)}</select><label htmlFor={`${prefix}-slot`}>时段</label><select id={`${prefix}-slot`} value={input.slot} required onChange={event => setInput({ ...input, slot: event.target.value as AttendanceSlot })}>{Object.entries(slotNames).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></>}
      <label htmlFor={`${prefix}-kind`}>实际情况</label><select id={`${prefix}-kind`} ref={kindRef} required value={kind} onChange={event => setKind(event.target.value as AttendanceKind | '')}><option value="">请选择观察到的实际情况</option>{Object.entries(attendanceNames).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select>
      <label htmlFor={`${prefix}-occurred`}>发生时间</label><input id={`${prefix}-occurred`} ref={occurredRef} type="datetime-local" required min={`${date}T00:00`} max={`${date}T23:59`} value={input.occurredAt} onChange={event => setInput({ ...input, occurredAt: event.target.value })} /><small className="field-help">按北京时间记录，所选考勤日期 {calendarDate(date)}。缺少记录只是信息缺口，不代表已到校。</small>
      <label htmlFor={`${prefix}-source`}>记录来源</label><input id={`${prefix}-source`} ref={sourceRef} required maxLength={120} value={input.source} onChange={event => setInput({ ...input, source: event.target.value })} placeholder="例如：值班观察" />
      <label htmlFor={`${prefix}-note`}>观察说明</label><textarea id={`${prefix}-note`} ref={noteRef} required maxLength={1000} rows={3} value={input.note} onChange={event => setInput({ ...input, note: event.target.value })} placeholder="仅记录必要观察，不作纪律或健康诊断标签" />
      <label className="check-label"><input type="checkbox" required />我确认这是独立的实际观察，不根据请假审批推定到离校；保留原始记录供核实。</label>
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="button-row"><button type="submit">{record ? '保存补充事件' : '保存考勤记录'}</button><button type="button" className="secondary" onClick={onCancel}>取消记录</button></div>
    </fieldset>
  </form>;
}

export function CorrectionForm({ record, locked, onSubmit, onCancel }: { record: AttendanceView; locked: boolean; onSubmit: (input: AttendanceCorrectionInput) => void; onCancel: () => void }) {
  const prefix = useId();
  const kindRef = useRef<HTMLSelectElement>(null);
  const reasonRef = useRef<HTMLTextAreaElement>(null);
  const evidenceRef = useRef<HTMLTextAreaElement>(null);
  const [kind, setKind] = useState<AttendanceKind | ''>('');
  const [reason, setReason] = useState('');
  const [evidence, setEvidence] = useState('');
  const [error, setError] = useState('');
  return <form className="notice-form workflow-section" aria-label="核实并更正" onSubmit={event => {
    event.preventDefault();
    if (!kind || !reason.trim() || !evidence.trim()) {
      setError('请选择核实结果并填写非空更正理由和核实依据。');
      (!kind ? kindRef : !reason.trim() ? reasonRef : evidenceRef).current?.focus();
      return;
    }
    setError(''); onSubmit({ attendanceId: record.id, expectedVersion: record.version, kind, reason: reason.trim(), evidence: evidence.trim() });
  }}>
    <h2>核实并更正</h2><p className="info-strip">更正会追加历史、保留原观察来源，并完成待核实工作项、使旧联系草稿失效。缺少记录即使已核实，也不表示已到校。</p>
    <fieldset disabled={locked}>
      <label htmlFor={`${prefix}-kind`}>核实结果</label><select id={`${prefix}-kind`} ref={kindRef} required value={kind} onChange={event => setKind(event.target.value as AttendanceKind | '')}><option value="">请依据核实结果选择</option>{Object.entries(attendanceNames).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select>
      <label htmlFor={`${prefix}-reason`}>更正理由</label><textarea id={`${prefix}-reason`} ref={reasonRef} required maxLength={1000} rows={3} value={reason} onChange={event => setReason(event.target.value)} />
      <label htmlFor={`${prefix}-evidence`}>核实依据</label><textarea id={`${prefix}-evidence`} ref={evidenceRef} required maxLength={1000} rows={3} value={evidence} onChange={event => setEvidence(event.target.value)} placeholder="仅填写必要的核实依据，请勿填写真实姓名、联系方式等敏感信息" />
      <label className="check-label"><input type="checkbox" required />我已核实所选结果及依据，确认更正当前版本、完成核实工作项并使旧联系草稿失效；不删除历史。</label>
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="button-row"><button type="submit">确认更正</button><button type="button" className="secondary" onClick={onCancel}>取消更正</button></div>
    </fieldset>
  </form>;
}
