import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import type { AssistantResult, Session } from '../../../packages/contracts/src';
import { asError, request, type RequestError } from './api';
import { ErrorPanel, versionLabel } from './ui';

// 答案只来自内置政策库，没有匹配来源就明说；404 表示功能未开启
export function Assistant({ session, onUnauthorized }: { session: Session; onUnauthorized: () => void }) {
  const field = useId();
  const controller = useRef<AbortController | null>(null);
  const questionRef = useRef<HTMLTextAreaElement>(null);
  const [question, setQuestion] = useState('');
  const [asked, setAsked] = useState('');
  const [result, setResult] = useState<AssistantResult | null>(null);
  const [error, setError] = useState<RequestError | null>(null);
  const [localError, setLocalError] = useState('');
  const [disabled, setDisabled] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => () => controller.current?.abort(), []);

  async function ask(event: FormEvent) {
    event.preventDefault();
    const trimmed = question.trim();
    if (!trimmed) { setLocalError('请填写问题，不能只含空白。'); questionRef.current?.focus(); return; }
    if (trimmed.length > 500) { setLocalError('问题最多 500 字，请缩短后再查。'); questionRef.current?.focus(); return; }
    await runAsk(trimmed);
  }
  async function runAsk(value: string) {
    controller.current?.abort();
    const ticket = new AbortController();
    controller.current = ticket;
    setLocalError(''); setError(null); setResult(null); setAsked(value); setBusy(true);
    try {
      const data = await request<AssistantResult>('/assistant/queries', {
        method: 'POST', signal: ticket.signal,
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': session.csrfToken },
        body: JSON.stringify({ question: value }),
      });
      if (ticket.signal.aborted) return;
      setResult(data);
    } catch (cause) {
      if (ticket.signal.aborted) return;
      const failure = asError(cause);
      if (failure.status === 404) { setDisabled(true); setAsked(''); return; }
      setError(failure);
      if (failure.status === 401) onUnauthorized();
    } finally {
      if (!ticket.signal.aborted) setBusy(false);
    }
  }

  return <section className="panel assistant-panel">
    <p className="info-strip">只依据内置制度条目回答，列出引用来源与版本；无依据时会说明无法确认，不替代学校正式通知。</p>
    {disabled
      ? <div className="empty-state compact" role="status"><h3>该功能当前未启用，不影响其他功能使用</h3><p>通知、请假、预约等其他功能仍可照常使用。</p></div>
      : <>
        <form onSubmit={ask} noValidate>
          <fieldset disabled={busy}>
            <label htmlFor={`${field}-question`}>问题（1-500 字）</label>
            <textarea id={`${field}-question`} ref={questionRef} rows={3} required maxLength={500} value={question} onChange={event => setQuestion(event.target.value)} placeholder="例如：请假审批需要多长时间？" aria-invalid={!!localError} aria-describedby={localError ? `${field}-help ${field}-error` : `${field}-help`} />
            <small id={`${field}-help`} className="field-help">用日常说法描述想确认的学校规定即可；不要填写真实姓名、联系方式或孩子隐私。</small>
            {localError && <p id={`${field}-error`} className="form-error" role="alert">{localError}</p>}
            <div className="button-row"><button type="submit" disabled={busy}>{busy ? '正在查找制度条目…' : '查询制度'}</button>{error && asked && <button type="button" className="secondary" onClick={() => void runAsk(asked)} disabled={busy}>重新提交本次查询</button>}</div>
          </fieldset>
        </form>
        <div aria-live="polite">
          {busy && <p className="info-strip" role="status">正在查找内置制度条目，请稍候…</p>}
          {error && <ErrorPanel error={error} />}
          {result && asked && <div className="assistant-answer" role="region" aria-label="制度问答结果">
            <p className="d3-text">你问的是：{asked}</p>
            {result.grounded
              ? <>
                <h3>回答</h3>
                <p className="d3-text">{result.answer}</p>
                <h3>引用来源</h3>
                <ul className="assistant-citations">{result.citations.map(citation => <li key={citation.sourceId}><strong>{citation.title}</strong><span className="badge">{versionLabel(citation.version)}</span></li>)}</ul>
                <p className="field-help">{result.note}</p>
              </>
              : <>
                <h3>无法确认</h3>
                <p>{result.message}</p>
                <p className="field-help">{result.note}</p>
              </>}
          </div>}
        </div>
      </>}
  </section>;
}