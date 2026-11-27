import { useCallback, useId, useState, type FormEvent } from 'react';
import { governancePolicy, type GovernanceFeedbackList, type GovernanceProposalList, type GovernanceProposalView, type RuleVersionList } from '../../../packages/contracts/src';
import type { NoticesProps } from './Notices';
import { useResource } from './api';
import { RichTextEditor, RichTextView } from './RichText';
import { dateTime, schoolPath } from './ui';
import { Modal } from './Modal';
import { richTextTextLength } from '../../../packages/contracts/src/richTextDocument.js';

const kindNames: Record<GovernanceProposalView['kind'], string> = governancePolicy.kindNames;
const stateNames: Record<GovernanceProposalView['state'], string> = governancePolicy.stateNames;

function localInput(date: Date) {
  const shifted = new Date(date.getTime() - date.getTimezoneOffset() * 60000);
  return shifted.toISOString().slice(0, 16);
}

export function Governance({ session, membership, action, onUnauthorized, announce }: NoticesProps) {
  const teacher = membership.capability === 'teacher';
  const base = schoolPath(membership.schoolId);
  const prefix = useId();

  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [formError, setFormError] = useState('');
  const [selectedId, setSelectedId] = useState('');
  const [minutes, setMinutes] = useState('');
  const [closeError, setCloseError] = useState('');
  const [feedbackText, setFeedbackText] = useState('');
  const [feedbackError, setFeedbackError] = useState('');
  const [ruleKey, setRuleKey] = useState('');
  const [ruleVersion, setRuleVersion] = useState('1');
  const [ruleContent, setRuleContent] = useState('');
  const [effectiveFrom, setEffectiveFrom] = useState(() => localInput(new Date()));
  const [ruleError, setRuleError] = useState('');
  const [closeOpen, setCloseOpen] = useState(false);
  const [ruleOpen, setRuleOpen] = useState(false);
  const closeMinutesDialog = useCallback(() => setCloseOpen(false), []);
  const closeRuleDialog = useCallback(() => setRuleOpen(false), []);

  const proposals = useResource<GovernanceProposalList>(`${base}/governance-proposals?limit=50`, onUnauthorized);
  const feedback = useResource<GovernanceFeedbackList>(selectedId
    ? `${base}/governance-feedback?proposalId=${encodeURIComponent(selectedId)}` : null, onUnauthorized);
  const rules = useResource<RuleVersionList>(`${base}/rule-versions?limit=50`, onUnauthorized);

  const proposalItems = [...(proposals.data?.items ?? [])].sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  const selected = proposalItems.find(item => item.id === selectedId) ?? null;
  const feedbackItems = [...(feedback.data?.items ?? [])].sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  const ruleItems = [...(rules.data?.items ?? [])].sort((left, right) => left.ruleKey === right.ruleKey
    ? right.versionNumber - left.versionNumber : left.ruleKey.localeCompare(right.ruleKey));
  const knownRuleKeys = [...new Set((rules.data?.items ?? []).map(item => item.ruleKey))];

  function openProposal(id: string) {
    setSelectedId(id);
    setMinutes('');
    setCloseError('');
    setCloseOpen(false);
    setFeedbackText('');
    setFeedbackError('');
  }

  function submitProposal(event: FormEvent) {
    event.preventDefault();
    setFormError('');
    if (!title.trim() || richTextTextLength(body) < 1) { setFormError('请填写标题和说明，不能只含空白。'); return; }
    action.run<GovernanceProposalView>({
      path: `${base}/governance-proposals`, csrf: session.csrfToken,
      label: teacher ? '发布议题' : '提交建议',
      body: { title: title.trim(), body: body.trim(), kind: teacher ? 'agenda' : 'suggestion' },
      onSuccess: response => {
        setTitle('');
        setBody('');
        openProposal(response.id);
        proposals.reload();
        announce(teacher ? '议题已发布，本校成员均可查看与反馈。' : '建议已提交，本校成员均可查看与反馈。');
      },
    });
  }

  function submitClose(event: FormEvent) {
    event.preventDefault();
    if (!selected) return;
    setCloseError('');
    if (richTextTextLength(minutes) < 1) { setCloseError('结束议题必须填写会议纪要，不能只含空白。'); return; }
    action.run<GovernanceProposalView>({
      path: `${base}/governance-proposals/${encodeURIComponent(selected.id)}/close`, csrf: session.csrfToken,
      label: '结束议题', body: { expectedVersion: selected.version, minutes: minutes.trim() },
      onSuccess: () => {
        setMinutes('');
        setCloseError('');
        setCloseOpen(false);
        proposals.reload();
        announce('议题已结束，会议纪要对本校成员可见。');
      },
    });
  }

  function submitFeedback(event: FormEvent) {
    event.preventDefault();
    if (!selected) return;
    setFeedbackError('');
    if (!feedbackText.trim()) { setFeedbackError('请填写反馈内容，不能只含空白。'); return; }
    action.run<unknown>({
      path: `${base}/governance-proposals/${encodeURIComponent(selected.id)}/feedback`, csrf: session.csrfToken,
      label: '提交反馈', body: { text: feedbackText.trim() },
      onSuccess: () => {
        setFeedbackText('');
        setFeedbackError('');
        feedback.reload();
        announce('反馈已提交。反馈仅本人与教师可见，不公示家庭信息。');
      },
    });
  }

  function chooseRuleKey(next: string) {
    setRuleKey(next);
    setRuleError('');
    const versions = (rules.data?.items ?? []).filter(item => item.ruleKey === next.trim()).map(item => item.versionNumber);
    setRuleVersion(String(Math.max(0, ...versions) + 1));
  }

  function submitRule(event: FormEvent) {
    event.preventDefault();
    setRuleError('');
    if (!ruleKey.trim() || richTextTextLength(ruleContent) < 1) { setRuleError('请填写规则名称与规则内容，不能只含空白。'); return; }
    const number = Number(ruleVersion);
    if (!Number.isInteger(number) || number < 1) { setRuleError('版本号必须是大于 0 的整数。'); return; }
    const when = new Date(effectiveFrom);
    if (!effectiveFrom || Number.isNaN(when.getTime())) { setRuleError('请填写有效的生效时间。'); return; }
    action.run<unknown>({
      path: `${base}/rule-versions`, csrf: session.csrfToken, label: '发布规则新版本',
      body: { ruleKey: ruleKey.trim(), versionNumber: number, content: ruleContent.trim(), effectiveFrom: when.toISOString() },
      onSuccess: () => {
        setRuleContent('');
        setRuleError('');
        setRuleVersion(String(number + 1));
        setRuleOpen(false);
        rules.reload();
        announce('规则新版本已发布，历史版本保留且不可修改。');
      },
    });
  }

  return <section className="panel" aria-label="治理与共建">
    <p className="info-strip">建议、议题和规则版本对本校成员可见；意见反馈仅本人与教师可见，不公示家庭信息。议题结束时教师须填写会议纪要，规则版本只增不改。</p>

    <div className="workflow-section">
      <div className="section-heading"><div><h3>建议与议题</h3><p className="muted">{teacher ? '你可以发布议题征集；监护人提出的建议也在这里。' : '提出你的建议，也可以查看本校公开的议题。'}</p></div><span className="badge">共 {proposalItems.length} 条</span></div>
      <form className="confirmation" onSubmit={submitProposal}>
        <h4>{teacher ? '发布议题征集' : '提出建议'}</h4>
        <fieldset disabled={action.locked}>
          <label htmlFor={`${prefix}-title`}>{teacher ? '议题标题' : '建议标题'}</label>
          <input id={`${prefix}-title`} required maxLength={governancePolicy.maxTitleLength} value={title} onChange={event => setTitle(event.target.value)} placeholder="简要说明建议或议题" />
          <label htmlFor={`${prefix}-body`}>{teacher ? '议题说明' : '建议说明'}</label>
          <RichTextEditor id={`${prefix}-body`} label={teacher ? '议题说明' : '建议说明'} rows={4} required maxLength={governancePolicy.maxBodyLength} value={body} onChange={setBody} placeholder="写清楚背景与希望怎么改进" />
          {formError && <p className="form-error" role="alert">{formError}</p>}
          <div className="button-row"><button type="submit">{teacher ? '发布议题' : '提交建议'}</button></div>
          <small className="field-help">请勿填写真实姓名、联系方式或家庭隐私。</small>
        </fieldset>
      </form>
      {proposals.loading && <p>正在加载提议…</p>}
      {proposals.error && <p role="alert">提议暂时不可用，请刷新后重试。</p>}
      {proposals.data && !!proposalItems.length && <div className="table-scroll" tabIndex={0} role="region" aria-label="提议列表，可横向滚动"><table>
        <caption>本校成员可见的提议；已结束的议题会保留会议纪要</caption>
        <thead><tr><th scope="col">标题</th><th scope="col">类型</th><th scope="col">提出人</th><th scope="col">状态</th><th scope="col">提出时间</th><th scope="col">操作</th></tr></thead>
        <tbody>{proposalItems.map(row => <tr key={row.id} aria-label={`提议：${row.title}`}>
          <th scope="row">{row.title}</th>
          <td>{kindNames[row.kind]}</td>
          <td>{row.proposerName}</td>
          <td><span className={`badge ${row.state === 'open' ? 'published' : 'withdrawn'}`}>{stateNames[row.state]}</span></td>
          <td><small>{dateTime(row.createdAt)}</small></td>
          <td><button type="button" className="secondary" disabled={action.locked} onClick={() => openProposal(row.id)}>查看与反馈</button></td>
        </tr>)}</tbody>
      </table></div>}
      {proposals.data && !proposalItems.length && <div className="empty-state compact"><h3>还没有提议</h3><p>{teacher ? '发布第一条议题后，这里会按时间显示。' : '提出第一条建议后，这里会按时间显示。'}</p></div>}
    </div>

    <div className="workflow-section">
      <div className="section-heading"><div><h3>意见反馈</h3><p className="muted">反馈仅本人与教师可见；{teacher ? '你可以查看本校全部反馈。' : '你只会看到自己写下的反馈。'}</p></div></div>
      {!selected && <div className="empty-state compact"><h3>先选择一个提议</h3><p>在上方列表点“查看与反馈”，就能看到详情并写下意见。</p></div>}
      {selected && <div className="confirmation">
        <div className="section-heading"><div><h4>{selected.title}</h4><p className="muted">{kindNames[selected.kind]} · 由 {selected.proposerName} 提出 · {dateTime(selected.createdAt)}</p></div><div className="button-row"><span className={`badge ${selected.state === 'open' ? 'published' : 'withdrawn'}`}>{stateNames[selected.state]}</span>{teacher && selected.canClose && <button type="button" disabled={action.locked} onClick={() => { setCloseError(''); setCloseOpen(true); }}>结束议题并记录会议纪要</button>}</div></div>
        <div className="d3-text"><span>{selected.kind === 'suggestion' ? '建议说明：' : '议题说明：'}</span><RichTextView text={selected.body} /></div>
        {selected.state === 'closed' && <div className="d3-text"><span>会议纪要：</span><RichTextView text={selected.minutes ?? ''} /><span>（由 {selected.closedByName ?? '教师'} 于 {dateTime(selected.closedAt)} 结束）</span></div>}
        <form onSubmit={submitFeedback}>
          <h4>写下我的反馈</h4>
          <fieldset disabled={action.locked}>
            <label htmlFor={`${prefix}-feedback`}>我的反馈</label>
            <textarea id={`${prefix}-feedback`} rows={2} required maxLength={governancePolicy.maxFeedbackLength} value={feedbackText} onChange={event => setFeedbackText(event.target.value)} placeholder="提出具体意见或补充信息，不写家庭隐私" />
            {feedbackError && <p className="form-error" role="alert">{feedbackError}</p>}
            <div className="button-row"><button type="submit">提交反馈</button><button type="button" className="secondary" disabled={action.locked} onClick={() => { setSelectedId(''); setMinutes(''); setFeedbackText(''); setFeedbackError(''); setCloseError(''); }}>收起详情</button></div>
          </fieldset>
        </form>
        {feedback.loading && <p>正在加载反馈…</p>}
        {feedback.error && <p role="alert">反馈暂时不可用，请刷新后重试。</p>}
        {feedback.data && !!feedbackItems.length && <div className="table-scroll" tabIndex={0} role="region" aria-label="反馈列表，可横向滚动"><table>
          <caption>{teacher ? '本校全部反馈，仅教师与作者本人可见' : '你的反馈仅你与教师可见，其他家长看不到'}</caption>
          <thead><tr><th scope="col">作者</th><th scope="col">反馈内容</th><th scope="col">时间</th></tr></thead>
          <tbody>{feedbackItems.map(item => <tr key={item.id} aria-label={`反馈：${item.authorName}`}><th scope="row">{item.authorName}</th><td className="d3-text">{item.text}</td><td><small>{dateTime(item.createdAt)}</small></td></tr>)}</tbody>
        </table></div>}
        {feedback.data && !feedbackItems.length && <p className="muted">还没有反馈。</p>}
      </div>}
    </div>

    <div className="workflow-section">
      <div className="section-heading"><div><h3>规则版本</h3><p className="muted">规则版本只增不改；同一规则的版本号依次递增，全体成员都能查看历史。</p></div><div className="button-row"><span className="badge">共 {ruleItems.length} 个版本</span>{teacher && <button type="button" disabled={action.locked} onClick={() => { setRuleError(''); setRuleOpen(true); }}>发布规则新版本</button>}</div></div>
      {rules.loading && <p>正在加载规则版本…</p>}
      {rules.error && <p role="alert">规则版本暂时不可用，请刷新后重试。</p>}
      {rules.data && !!ruleItems.length && <div className="table-scroll" tabIndex={0} role="region" aria-label="规则版本历史，可横向滚动"><table>
        <caption>规则版本历史；同一规则按版本号从新到旧排列，历史版本不可修改</caption>
        <thead><tr><th scope="col">规则名称</th><th scope="col">版本</th><th scope="col">规则内容</th><th scope="col">生效时间</th><th scope="col">发布时间</th></tr></thead>
        <tbody>{ruleItems.map(item => <tr key={item.id} aria-label={`规则版本：${item.ruleKey} 第 ${item.versionNumber} 版`}>
          <th scope="row">{item.ruleKey}</th>
          <td><span className="badge">第 {item.versionNumber} 版</span></td>
          <td><RichTextView text={item.content} /></td>
          <td><small>{dateTime(item.effectiveFrom)}</small></td>
          <td><small>{dateTime(item.createdAt)}</small></td>
        </tr>)}</tbody>
      </table></div>}
      {rules.data && !ruleItems.length && <div className="empty-state compact"><h3>还没有规则版本</h3><p>{teacher ? '发布第一条规则后，这里会保留全部历史版本。' : '教师发布规则后会显示在这里。'}</p></div>}
    </div>

    {selected && <Modal open={closeOpen} title="结束议题并记录会议纪要" onClose={closeMinutesDialog}>
      <form onSubmit={submitClose}>
        <fieldset disabled={action.locked}>
          <label htmlFor={`${prefix}-minutes`}>会议纪要（必填）</label>
          <RichTextEditor id={`${prefix}-minutes`} label="会议纪要（必填）" rows={3} required maxLength={governancePolicy.maxMinutesLength} value={minutes} onChange={setMinutes} placeholder="记录讨论经过与结论" />
          {closeError && <p className="form-error" role="alert">{closeError}</p>}
          <div className="button-row"><button type="submit">确认结束议题</button></div>
        </fieldset>
      </form>
    </Modal>}

    {teacher && <Modal open={ruleOpen} title="发布规则新版本" size="large" onClose={closeRuleDialog}>
      <form className="confirmation" onSubmit={submitRule}>
        <fieldset disabled={action.locked}>
          <div className="form-grid">
            <div>
              <label htmlFor={`${prefix}-rule-key`}>规则名称</label>
              <input id={`${prefix}-rule-key`} required maxLength={governancePolicy.maxRuleKeyLength} value={ruleKey} list={`${prefix}-known-rules`} onChange={event => chooseRuleKey(event.target.value)} placeholder="例如：班级活动公约" />
              <datalist id={`${prefix}-known-rules`}>{knownRuleKeys.map(key => <option key={key} value={key} />)}</datalist>
            </div>
            <div><label htmlFor={`${prefix}-rule-version`}>版本号</label><input id={`${prefix}-rule-version`} type="number" min={1} required value={ruleVersion} onChange={event => setRuleVersion(event.target.value)} /><small className="field-help">同一规则已有版本会自动顺延，已发布的版本不能修改。</small></div>
          </div>
          <label htmlFor={`${prefix}-rule-content`}>规则内容</label>
          <RichTextEditor id={`${prefix}-rule-content`} label="规则内容" rows={4} required maxLength={governancePolicy.maxRuleContentLength} value={ruleContent} onChange={setRuleContent} placeholder="写清楚这条规则怎么执行" />
          <label htmlFor={`${prefix}-rule-from`}>生效时间</label>
          <div className="field-with-action">
            <input id={`${prefix}-rule-from`} type="datetime-local" required value={effectiveFrom} onChange={event => setEffectiveFrom(event.target.value)} />
            <button type="submit">发布规则新版本</button>
          </div>
          {ruleError && <p className="form-error" role="alert">{ruleError}</p>}
        </fieldset>
      </form>
    </Modal>}
  </section>;
}