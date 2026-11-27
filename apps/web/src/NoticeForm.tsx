import { useId, useRef, useState } from 'react';
import type { NotificationInput, NotificationView, SchoolContext } from '../../../packages/contracts/src';
import { RichTextEditor, type RichTextEditorHandle } from './RichText';
import { richTextTextLength } from '../../../packages/contracts/src/richTextDocument.js';

export function NoticeForm({ initial, classes, busy, onSubmit, onCancel }: { initial?: NotificationView; classes: SchoolContext['classes']; busy: boolean; onSubmit: (input: NotificationInput) => void; onCancel: () => void }) {
  const prefix = useId();
  const titleRef = useRef<HTMLInputElement>(null);
  const bodyRef = useRef<RichTextEditorHandle>(null);
  const dueRef = useRef<HTMLInputElement>(null);
  const [error, setError] = useState('');
  const [input, setInput] = useState<NotificationInput>(initial ? { title: initial.title, body: initial.body, kind: initial.kind, classId: initial.classId, dueAt: initial.dueAt } : { title: '', body: '', kind: 'information', classId: '', dueAt: null });
  const [due, setDue] = useState(() => {
    if (!initial?.dueAt) return '';
    const date = new Date(initial.dueAt);
    return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  });
  const dueLabel = due && !Number.isNaN(new Date(due).getTime())
    ? new Intl.DateTimeFormat('zh-CN', { dateStyle: 'long', timeStyle: 'short' }).format(new Date(due))
    : '';
  return <form className="notice-form" onSubmit={event => {
    event.preventDefault();
    if (!input.title.trim() || richTextTextLength(input.body) < 1) {
      setError('标题和正文不能只含空白。');
      if (!input.title.trim()) titleRef.current?.focus();
      else bodyRef.current?.focus();
      return;
    }
    const parsed = due ? new Date(due) : null;
    if (parsed && Number.isNaN(parsed.getTime())) { setError('请选择有效的截止时间。'); dueRef.current?.focus(); return; }
    setError('');
    onSubmit({ ...input, title: input.title.trim(), body: input.body.trim(), dueAt: parsed?.toISOString() ?? null });
  }}>
    <div className="section-heading"><div><span className="eyebrow">{initial ? '重大内容修改' : '新建通知'}</span><h2>{initial ? '发布新版本' : '填写通知内容'}</h2></div></div>
    <p className="info-strip">{initial ? '提交后立即发布新版本并重新确定接收人；旧版回执不适用于新版本，班级与通知类型不能修改。' : '保存后仅为草稿，不会发送；发布前可预览接收范围。请勿填写真实姓名、联系方式等敏感信息。'}</p>
    <fieldset disabled={busy}>
      <label htmlFor={`${prefix}-title`}>通知标题</label><input id={`${prefix}-title`} ref={titleRef} value={input.title} required onChange={event => setInput({ ...input, title: event.target.value })} placeholder="简要说明通知主题" />
      <label htmlFor={`${prefix}-body`}>通知正文</label><RichTextEditor id={`${prefix}-body`} ref={bodyRef} label="通知正文" value={input.body} required rows={7} onChange={body => setInput({ ...input, body })} placeholder="说明事项、时间与需要家长配合的内容" />
      {!initial && <div className="form-grid"><div><label htmlFor={`${prefix}-kind`}>通知类型</label><select id={`${prefix}-kind`} value={input.kind} onChange={event => setInput({ ...input, kind: event.target.value as NotificationInput['kind'] })}><option value="information">仅知悉</option><option value="receipt">需回执</option><option value="action">需行动</option></select></div><div><label htmlFor={`${prefix}-class`}>授权班级</label><select id={`${prefix}-class`} required value={input.classId} onChange={event => setInput({ ...input, classId: event.target.value })}><option value="">请选择班级</option>{classes.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></div></div>}
      <label htmlFor={`${prefix}-due`}>截止时间（选填，北京时间）</label><input id={`${prefix}-due`} ref={dueRef} type="datetime-local" value={due} onChange={event => setDue(event.target.value)} />
      <small className="field-help">留空表示不设置截止时间。请按学校当地时间（北京时间）填写。{dueLabel && `已选择：${dueLabel}。`}</small>
      {initial && <label className="check-label"><input type="checkbox" required />我理解新版本需要重新确认，不沿用旧版本的回执与意愿。</label>}
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="button-row"><button type="submit">{initial ? '发布新版本' : '保存草稿'}</button><button type="button" className="secondary" onClick={onCancel}>取消</button></div>
    </fieldset>
  </form>;
}
