import { useId, useRef, useState, type FormEvent } from 'react';
import { privacyLedgerPolicy, retentionExecutionPolicy, type ConsentRecordList, type ConsentRecordView,
  type ProcessingActivityList, type ProcessingActivityView, type RetentionExecutionResult, type RetentionPolicyList,
  type RetentionPreview, type RetentionRunList, type RetentionVerifyResult } from '../../../packages/contracts/src';
import type { NoticesProps } from './Notices';
import { useResource } from './api';
import { dateTime, schoolPath } from './ui';

// 保留执行不会自动跑：先预览哈希后的清单，手动输入确认后才删除，结果留作凭据
export function PrivacyLedger({ session, membership, action, onUnauthorized, announce }: NoticesProps) {
  const prefix = useId();
  const teacher = membership.capability === 'teacher';
  const base = schoolPath(membership.schoolId);

  const [code, setCode] = useState('');
  const [purpose, setPurpose] = useState('');
  const [basis, setBasis] = useState('');
  const [categories, setCategories] = useState('');
  const [noticeVersion, setNoticeVersion] = useState('');
  const [scope, setScope] = useState('');
  const [activityError, setActivityError] = useState('');
  const [activityErrorField, setActivityErrorField] = useState('');

  const [consentCode, setConsentCode] = useState('');
  const [consentPurpose, setConsentPurpose] = useState('');
  const [consentVersion, setConsentVersion] = useState('');
  const [consentError, setConsentError] = useState('');
  const [consentErrorField, setConsentErrorField] = useState('');

  const [dataCategory, setDataCategory] = useState('');
  const [retentionDays, setRetentionDays] = useState('365');
  const [retentionBasis, setRetentionBasis] = useState('');
  const [retentionNotes, setRetentionNotes] = useState('');
  const [retentionError, setRetentionError] = useState('');
  const [retentionErrorField, setRetentionErrorField] = useState('');
  const [armed, setArmed] = useState<{ kind: 'retire' | 'withdraw'; id: string } | null>(null);
  const [retentionPolicyId, setRetentionPolicyId] = useState('');
  const [retentionPreview, setRetentionPreview] = useState<RetentionPreview | null>(null);
  const [retentionConfirm, setRetentionConfirm] = useState('');
  const [retentionResult, setRetentionResult] = useState<RetentionExecutionResult | null>(null);
  const [retentionVerify, setRetentionVerify] = useState<{ runId: string; result: RetentionVerifyResult } | null>(null);
  const activityRefs = { code: useRef<HTMLInputElement>(null), purpose: useRef<HTMLTextAreaElement>(null), basis: useRef<HTMLInputElement>(null), notice: useRef<HTMLInputElement>(null), scope: useRef<HTMLInputElement>(null), categories: useRef<HTMLInputElement>(null) };
  const consentRefs = { code: useRef<HTMLInputElement>(null), purpose: useRef<HTMLInputElement>(null), version: useRef<HTMLInputElement>(null) };
  const retentionRefs = { category: useRef<HTMLInputElement>(null), days: useRef<HTMLInputElement>(null), basis: useRef<HTMLInputElement>(null) };

  const activities = useResource<ProcessingActivityList>(teacher ? `${base}/processing-activities?limit=50` : null, onUnauthorized);
  const consents = useResource<ConsentRecordList>(!teacher ? `${base}/consent-records?limit=50` : null, onUnauthorized);
  const policies = useResource<RetentionPolicyList>(`${base}/retention-policies`, onUnauthorized);
  const retentionRuns = useResource<RetentionRunList>(teacher ? `${base}/admin/retention/runs?limit=20` : null, onUnauthorized);

  function submitActivity(event: FormEvent) {
    event.preventDefault();
    setActivityError('');
    const list = categories.split(/[,，、]/).map(item => item.trim()).filter(Boolean);
    const missing = (['code', 'purpose', 'basis', 'notice', 'scope'] as const).find(field => !({ code, purpose, basis, notice: noticeVersion, scope })[field].trim());
    if (missing) {
      setActivityErrorField(missing);
      setActivityError('请完整填写处理代码、目的、依据、告知版本与范围，不能只含空白。');
      activityRefs[missing].current?.focus();
      return;
    }
    if (!list.length) { setActivityErrorField('categories'); setActivityError('请至少填写一项信息类别。'); activityRefs.categories.current?.focus(); return; }
    if (list.length > privacyLedgerPolicy.maxDataCategories) { setActivityErrorField('categories'); setActivityError(`信息类别最多 ${privacyLedgerPolicy.maxDataCategories} 项。`); activityRefs.categories.current?.focus(); return; }
    setActivityErrorField('');
    action.run<ProcessingActivityView>({
      path: `${base}/processing-activities`, csrf: session.csrfToken, label: '登记处理活动',
      body: { code: code.trim(), purpose: purpose.trim(), lawfulBasis: basis.trim(), dataCategories: list,
        noticeVersion: noticeVersion.trim(), scope: scope.trim() },
      onSuccess: () => {
        setCode(''); setPurpose(''); setBasis(''); setCategories(''); setNoticeVersion(''); setScope('');
        activities.reload();
        announce('处理活动已登记。台账对本校全体教师可见；退休是登记新状态，不删除既有记录。');
      },
    });
  }

  function retireActivity(row: ProcessingActivityView) {
    setArmed(null);
    action.run<ProcessingActivityView>({
      path: `${base}/processing-activities/${encodeURIComponent(row.id)}/retire`, csrf: session.csrfToken,
      label: '登记处理活动退休', body: { expectedVersion: row.version },
      onSuccess: () => { activities.reload(); announce('处理活动已登记退休。既有记录保留，不删除历史。'); },
    });
  }

  function submitConsent(event: FormEvent) {
    event.preventDefault();
    setConsentError('');
    const missing = (['code', 'purpose', 'version'] as const).find(field => !({ code: consentCode, purpose: consentPurpose, version: consentVersion })[field].trim());
    if (missing) {
      setConsentErrorField(missing);
      setConsentError('请完整填写处理代码、处理目的与告知版本，不能只含空白。');
      consentRefs[missing].current?.focus();
      return;
    }
    setConsentErrorField('');
    action.run<ConsentRecordView>({
      path: `${base}/consent-records`, csrf: session.csrfToken, label: '登记同意',
      body: { processingCode: consentCode.trim(), purpose: consentPurpose.trim(), noticeVersion: consentVersion.trim() },
      onSuccess: () => {
        setConsentCode(''); setConsentPurpose(''); setConsentVersion('');
        consents.reload();
        announce('同意已登记。业务回执不等于同意；撤回后相应处理停止，但已发生的记录不删除。');
      },
    });
  }

  function withdrawConsent(row: ConsentRecordView) {
    setArmed(null);
    action.run<ConsentRecordView>({
      path: `${base}/consent-records/${encodeURIComponent(row.id)}/withdraw`, csrf: session.csrfToken,
      label: '撤回同意', body: { expectedVersion: row.version },
      onSuccess: () => { consents.reload(); announce('同意已撤回；撤回后相应处理停止，但已发生的记录不删除。'); },
    });
  }

  function submitRetention(event: FormEvent) {
    event.preventDefault();
    setRetentionError('');
    const days = Number(retentionDays);
    if (!Number.isInteger(days) || days < privacyLedgerPolicy.minRetentionDays || days > privacyLedgerPolicy.maxRetentionDays) {
      setRetentionErrorField('days');
      setRetentionError(`保留天数必须是 ${privacyLedgerPolicy.minRetentionDays} 到 ${privacyLedgerPolicy.maxRetentionDays} 之间的整数。`);
      retentionRefs.days.current?.focus();
      return;
    }
    if (!dataCategory.trim()) { setRetentionErrorField('category'); setRetentionError('请填写数据类别，不能只含空白。'); retentionRefs.category.current?.focus(); return; }
    if (!retentionBasis.trim()) { setRetentionErrorField('basis'); setRetentionError('请填写保留依据，不能只含空白。'); retentionRefs.basis.current?.focus(); return; }
    setRetentionErrorField('');
    action.run({
      path: `${base}/retention-policies`, csrf: session.csrfToken, label: '定义保留策略',
      body: { dataCategory: dataCategory.trim(), retentionDays: days, basis: retentionBasis.trim(),
        ...(retentionNotes.trim() ? { notes: retentionNotes.trim() } : {}) },
      onSuccess: () => {
        setDataCategory(''); setRetentionBasis(''); setRetentionNotes('');
        policies.reload();
        announce('保留策略已登记。仅登记策略，系统当前不自动删除数据。');
      },
    });
  }

  function previewRetentionExecution() {
    if (!retentionPolicyId) return;
    setRetentionPreview(null); setRetentionResult(null); setRetentionConfirm(''); setRetentionVerify(null);
    action.run<RetentionPreview>({
      path: `${base}/admin/retention/preview`, csrf: session.csrfToken, label: '预览保留执行',
      body: { policyId: retentionPolicyId },
      onSuccess: data => {
        setRetentionPreview(data);
        announce(`保留预览已生成：候选 ${data.candidates} 条，截止 ${dateTime(data.cutoff)}。请核对哈希后再执行。`);
      },
    });
  }

  function executeRetentionExecution() {
    if (!retentionPreview || retentionConfirm !== '执行删除') return;
    action.run<RetentionExecutionResult>({
      path: `${base}/admin/retention/execute`, csrf: session.csrfToken, label: '执行保留删除',
      body: { policyId: retentionPreview.policyId, expectedPolicyVersion: retentionPreview.policyVersion,
        previewHash: retentionPreview.previewHash },
      onSuccess: data => {
        setRetentionResult(data);
        setRetentionPreview(null);
        setRetentionConfirm('');
        retentionRuns.reload();
        announce(`保留删除已执行：通知 ${data.noticesPurged} 条、版本 ${data.versionsPurged} 条、讨论 ${data.discussionsPurged} 条、附件 ${data.attachmentsPurged} 个。${data.warning ?? ''}`);
      },
    });
  }

  function verifyRetentionRun(runId: string) {
    setRetentionVerify(null);
    action.run<RetentionVerifyResult>({
      path: `${base}/admin/retention/runs/${encodeURIComponent(runId)}/verify`, csrf: session.csrfToken,
      label: '校验删除清单', body: {},
      onSuccess: data => {
        setRetentionVerify({ runId, result: data });
        announce(data.verified ? '删除清单校验通过：通知已脱敏，关联版本、讨论与附件元数据均已清除。' : '删除清单校验发现不一致，请查看逐条结果。');
      },
    });
  }

  return <section className="panel" aria-label="隐私与记录">
    <p className="info-strip">{teacher ? '本页只登记与展示：处理活动台账、监护人本人的同意记录、按数据类别的保留策略。系统只登记期限与依据，不自动删除数据。业务回执（已读、签收、参加）不等于同意。' : '本页展示你的同意记录和学校按数据类别登记的保留策略；系统只登记期限与依据，不自动删除数据。业务回执（已读、签收、参加）不等于同意。'}</p>

    {teacher && <div className="workflow-section">
      <div className="section-heading"><div><h3>处理活动台账</h3><p className="muted">登记处理目的、合法性依据、信息类别、告知版本与范围；本校全体教师可读。</p></div><span className="badge">教师登记与退休</span></div>
      <form aria-label="登记处理活动" className="confirmation" onSubmit={submitActivity}>
        <fieldset disabled={action.locked}>
          <div className="form-grid">
            <div><label htmlFor={`${prefix}-code`}>处理代码</label><input id={`${prefix}-code`} ref={activityRefs.code} required maxLength={privacyLedgerPolicy.maxCodeLength} value={code} onChange={event => { setCode(event.target.value); setActivityError(''); setActivityErrorField(''); }} placeholder="用便于识别的名称，例如：到离校核对" aria-invalid={activityErrorField === 'code'} aria-describedby={activityErrorField === 'code' ? `${prefix}-activity-error` : undefined} /></div>
            <div><label htmlFor={`${prefix}-notice`}>告知版本</label><input id={`${prefix}-notice`} ref={activityRefs.notice} required maxLength={privacyLedgerPolicy.maxNoticeVersionLength} value={noticeVersion} onChange={event => { setNoticeVersion(event.target.value); setActivityError(''); setActivityErrorField(''); }} placeholder="例如：告知-2026-v1" aria-invalid={activityErrorField === 'notice'} /></div>
          </div>
          <label htmlFor={`${prefix}-purpose`}>处理目的</label><textarea id={`${prefix}-purpose`} ref={activityRefs.purpose} rows={2} required maxLength={privacyLedgerPolicy.maxPurposeLength} value={purpose} onChange={event => { setPurpose(event.target.value); setActivityError(''); setActivityErrorField(''); }} placeholder="例如：每日到离校核对" aria-invalid={activityErrorField === 'purpose'} />
          <div className="form-grid">
            <div><label htmlFor={`${prefix}-basis`}>合法性依据</label><input id={`${prefix}-basis`} ref={activityRefs.basis} required maxLength={privacyLedgerPolicy.maxLawfulBasisLength} value={basis} onChange={event => { setBasis(event.target.value); setActivityError(''); setActivityErrorField(''); }} placeholder="例如：校规与法定职责" aria-invalid={activityErrorField === 'basis'} /></div>
            <div><label htmlFor={`${prefix}-scope`}>处理范围</label><input id={`${prefix}-scope`} ref={activityRefs.scope} required maxLength={privacyLedgerPolicy.maxScopeLength} value={scope} onChange={event => { setScope(event.target.value); setActivityError(''); setActivityErrorField(''); }} placeholder="例如：本校在读学生" aria-invalid={activityErrorField === 'scope'} /></div>
          </div>
          <label htmlFor={`${prefix}-categories`}>信息类别（逗号分隔，最多 {privacyLedgerPolicy.maxDataCategories} 项）</label>
          <input id={`${prefix}-categories`} ref={activityRefs.categories} required value={categories} onChange={event => { setCategories(event.target.value); setActivityError(''); setActivityErrorField(''); }} placeholder="例如：到离校时间, 请假事由" aria-invalid={activityErrorField === 'categories'} aria-describedby={activityErrorField === 'categories' ? `${prefix}-activity-error` : undefined} />
          {activityError && <p id={`${prefix}-activity-error`} className="form-error" role="alert">{activityError}</p>}
          <div className="button-row"><button type="submit">登记处理活动</button></div>
        </fieldset>
      </form>
      {activities.loading && <p className="loading" role="status">正在加载处理活动台账…</p>}
      {activities.error && <p role="alert">处理活动台账暂时不可用，请刷新后重试。</p>}
      {activities.data && !!activities.data.items.length && <div className="table-scroll" tabIndex={0} role="region" aria-label="处理活动台账，可横向滚动"><table>
        <caption>本校处理活动台账；退休只登记状态变化，不删除任何历史</caption>
        <thead><tr><th scope="col">处理代码</th><th scope="col">目的</th><th scope="col">合法性依据</th><th scope="col">信息类别</th><th scope="col">告知版本</th><th scope="col">范围</th><th scope="col">负责人</th><th scope="col">状态</th><th scope="col">版本</th><th scope="col">操作</th></tr></thead>
        <tbody>{activities.data.items.map(row => <tr key={row.id} aria-label={`处理活动：${row.code}`}>
          <th scope="row">{row.code}</th>
          <td className="d3-text">{row.purpose}</td>
          <td>{row.lawfulBasis}</td>
          <td>{row.dataCategories.join('、')}</td>
          <td>{row.noticeVersion}</td>
          <td>{row.scope}</td>
          <td>{row.ownerName}</td>
          <td><span className={`badge ${row.status === 'active' ? 'published' : 'withdrawn'}`}>{row.status === 'active' ? '生效中' : '已退休'}</span></td>
          <td>第 {row.version} 版</td>
          <td>{row.canRetire ? (armed?.kind === 'retire' && armed.id === row.id
            ? <><button type="button" className="danger-quiet" disabled={action.locked} onClick={() => retireActivity(row)}>确认登记退休</button><small role="status">退休只登记状态，既有记录保留；再次点击同一按钮才会提交；切换其他记录会取消。</small></>
            : <button type="button" className="secondary" disabled={action.locked} onClick={() => setArmed({ kind: 'retire', id: row.id })}>登记退休</button>) : '无可用操作'}</td>
        </tr>)}</tbody>
      </table></div>}
      {activities.data && !activities.data.items.length && <div className="empty-state compact"><h3>暂无处理活动</h3><p>登记后会在此显示，本校全体教师可见。</p></div>}
    </div>}

    {!teacher && <div className="workflow-section">
      <div className="section-heading"><div><h3>我的同意</h3><p className="muted">同意由监护人本人登记与撤回，只对本人可见；其他监护人看不到这些记录。</p></div><span className="badge">仅本人可见</span></div>
      <p className="info-strip">业务回执不等于同意；撤回后相应处理停止，但已发生的记录不删除。</p>
      <form aria-label="登记同意" className="confirmation" onSubmit={submitConsent}>
        <fieldset disabled={action.locked}>
          <div className="form-grid">
            <div><label htmlFor={`${prefix}-consent-code`}>处理代码</label><input id={`${prefix}-consent-code`} ref={consentRefs.code} required maxLength={privacyLedgerPolicy.maxCodeLength} value={consentCode} onChange={event => { setConsentCode(event.target.value); setConsentError(''); setConsentErrorField(''); }} placeholder="用便于识别的名称，例如：活动照片展示" aria-invalid={consentErrorField === 'code'} aria-describedby={consentErrorField === 'code' ? `${prefix}-consent-error` : undefined} /></div>
            <div><label htmlFor={`${prefix}-consent-version`}>告知版本</label><input id={`${prefix}-consent-version`} ref={consentRefs.version} required maxLength={privacyLedgerPolicy.maxNoticeVersionLength} value={consentVersion} onChange={event => { setConsentVersion(event.target.value); setConsentError(''); setConsentErrorField(''); }} placeholder="例如：告知-2026-v1" aria-invalid={consentErrorField === 'version'} /></div>
          </div>
          <label htmlFor={`${prefix}-consent-purpose`}>处理目的</label><input id={`${prefix}-consent-purpose`} ref={consentRefs.purpose} required maxLength={privacyLedgerPolicy.maxConsentPurposeLength} value={consentPurpose} onChange={event => { setConsentPurpose(event.target.value); setConsentError(''); setConsentErrorField(''); }} placeholder="例如：班级活动照片校内展示" aria-invalid={consentErrorField === 'purpose'} />
          {consentError && <p id={`${prefix}-consent-error`} className="form-error" role="alert">{consentError}</p>}
          <div className="button-row"><button type="submit">登记同意</button></div>
        </fieldset>
      </form>
      {consents.loading && <p className="loading" role="status">正在加载我的同意记录…</p>}
      {consents.error && <p role="alert">同意记录暂时不可用，请刷新后重试。</p>}
      {consents.data && !!consents.data.items.length && <div className="table-scroll" tabIndex={0} role="region" aria-label="我的同意记录，可横向滚动"><table>
        <caption>仅显示本人登记的同意；撤回只记录撤回时间，不抹除同意历史</caption>
        <thead><tr><th scope="col">处理代码</th><th scope="col">目的</th><th scope="col">告知版本</th><th scope="col">登记时间</th><th scope="col">状态</th><th scope="col">版本</th><th scope="col">操作</th></tr></thead>
        <tbody>{consents.data.items.map(row => <tr key={row.id} aria-label={`同意记录：${row.processingCode}`}>
          <th scope="row">{row.processingCode}</th>
          <td className="d3-text">{row.purpose}</td>
          <td>{row.noticeVersion}</td>
          <td><small>{dateTime(row.grantedAt)}</small></td>
          <td><span className={`badge ${row.withdrawnAt ? 'withdrawn' : 'published'}`}>{row.withdrawnAt ? '已撤回' : '生效中'}</span>{row.withdrawnAt && <small>{dateTime(row.withdrawnAt)} 撤回</small>}</td>
          <td>第 {row.version} 版</td>
          <td>{row.withdrawnAt ? '已撤回，无可用操作' : (armed?.kind === 'withdraw' && armed.id === row.id
            ? <><button type="button" className="danger-quiet" disabled={action.locked} onClick={() => withdrawConsent(row)}>确认撤回同意</button><small role="status">撤回后相应处理停止，已发生的记录保留；再次点击同一按钮才会提交；切换其他记录会取消。</small></>
            : <button type="button" className="danger-quiet" disabled={action.locked} onClick={() => setArmed({ kind: 'withdraw', id: row.id })}>撤回同意</button>)}</td>
        </tr>)}</tbody>
      </table></div>}
      {consents.data && !consents.data.items.length && <div className="empty-state compact"><h3>暂无同意记录</h3><p>登记后会在此显示；只有你能看到自己的同意与撤回记录。</p></div>}
    </div>}

    <div className="workflow-section">
      <div className="section-heading"><div><h3>保留策略</h3><p className="muted">{teacher ? '按数据类别登记保留天数与依据；相同类别再次提交会追加新版本。' : '查看本校按数据类别登记的保留天数与依据；版本历史只读。'}</p></div><span className="badge">全体成员可见</span></div>
      <p className="info-strip">仅登记策略，系统当前不自动删除数据。</p>
      {teacher && <form aria-label="定义保留策略" className="confirmation" onSubmit={submitRetention}>
        <fieldset disabled={action.locked}>
          <div className="form-grid">
            <div><label htmlFor={`${prefix}-category`}>数据类别</label><input id={`${prefix}-category`} ref={retentionRefs.category} required maxLength={privacyLedgerPolicy.maxDataCategoryLength} value={dataCategory} onChange={event => { setDataCategory(event.target.value); setRetentionError(''); setRetentionErrorField(''); }} placeholder="例如：到离校记录" aria-invalid={retentionErrorField === 'category'} aria-describedby={retentionErrorField === 'category' ? `${prefix}-retention-error` : undefined} /></div>
            <div><label htmlFor={`${prefix}-days`}>保留天数（{privacyLedgerPolicy.minRetentionDays}–{privacyLedgerPolicy.maxRetentionDays} 天）</label><input id={`${prefix}-days`} ref={retentionRefs.days} type="number" required min={privacyLedgerPolicy.minRetentionDays} max={privacyLedgerPolicy.maxRetentionDays} step={1} value={retentionDays} onChange={event => { setRetentionDays(event.target.value); setRetentionError(''); setRetentionErrorField(''); }} aria-invalid={retentionErrorField === 'days'} aria-describedby={retentionErrorField === 'days' ? `${prefix}-retention-error` : undefined} /></div>
          </div>
          <label htmlFor={`${prefix}-retention-basis`}>保留依据</label><input id={`${prefix}-retention-basis`} ref={retentionRefs.basis} required maxLength={privacyLedgerPolicy.maxRetentionBasisLength} value={retentionBasis} onChange={event => { setRetentionBasis(event.target.value); setRetentionError(''); setRetentionErrorField(''); }} placeholder="例如：校务档案管理办法" aria-invalid={retentionErrorField === 'basis'} />
          <label htmlFor={`${prefix}-retention-notes`}>备注（可选，最多 {privacyLedgerPolicy.maxNotesLength} 字）</label><textarea id={`${prefix}-retention-notes`} rows={2} maxLength={privacyLedgerPolicy.maxNotesLength} value={retentionNotes} onChange={event => setRetentionNotes(event.target.value)} placeholder="只填必要说明；策略不会触发任何删除" />
          {retentionError && <p id={`${prefix}-retention-error`} className="form-error" role="alert">{retentionError}</p>}
          <div className="button-row"><button type="submit">登记保留策略</button></div>
        </fieldset>
      </form>}
      {policies.loading && <p className="loading" role="status">正在加载保留策略…</p>}
      {policies.error && <p role="alert">保留策略暂时不可用，请刷新后重试。</p>}
      {policies.data && !!policies.data.items.length && <div className="table-scroll" tabIndex={0} role="region" aria-label="保留策略列表，可横向滚动"><table>
        <caption>按数据类别展示当前版本与不可变更的历史版本；页面不调度删除，也不声称数据已删除</caption>
        <thead><tr><th scope="col">数据类别</th><th scope="col">保留天数</th><th scope="col">保留依据</th><th scope="col">备注</th><th scope="col">当前版本</th><th scope="col">历史版本</th><th scope="col">登记时间</th></tr></thead>
        <tbody>{policies.data.items.map(row => <tr key={row.id} aria-label={`保留策略：${row.dataCategory}`}>
          <th scope="row">{row.dataCategory}</th>
          <td>{row.retentionDays} 天</td>
          <td>{row.basis}</td>
          <td>{row.notes ?? '未填写'}</td>
          <td>第 {row.version} 版</td>
          <td>{row.history.length ? <ul className="privacy-items">{row.history.map(entry => <li key={entry.id}>第 {entry.version} 版 · {entry.retentionDays} 天 · {entry.basis}</li>)}</ul> : '无早期版本'}</td>
          <td><small>{dateTime(row.createdAt)}</small></td>
        </tr>)}</tbody>
      </table></div>}
      {policies.data && !policies.data.items.length && <div className="empty-state compact"><h3>暂无保留策略</h3><p>{teacher ? '登记后本校全体成员都能查看版本与依据。' : '教师登记后，本校全体成员都能在这里查看。'}</p></div>}
    </div>
  {teacher && <div className="workflow-section">
      <div className="section-heading"><div><h3>保留执行</h3><p className="muted">只处理“通知正文”类别：先预览候选与哈希，再输入确认文本执行删除，并可回放删除清单校验。</p></div><span className="badge">仅教师 · 手动执行</span></div>
      <p className="info-strip">执行会清除通知标题/正文、历史正文版本、讨论与附件元数据，并尝试删除附件文件；回执与审计元数据保留。其他数据类别不提供删除。</p>
      {policies.data && !policies.data.items.some(row => row.dataCategory === retentionExecutionPolicy.category)
        && <p className="empty-state compact">请先在上方登记“{retentionExecutionPolicy.category}”类别的保留策略，才能预览与执行。</p>}
      <div className="confirmation">
        <label htmlFor={`${prefix}-retention-policy`}>保留策略（{retentionExecutionPolicy.category}）</label>
        <select id={`${prefix}-retention-policy`} disabled={action.locked} value={retentionPolicyId}
          onChange={event => { setRetentionPolicyId(event.target.value); setRetentionPreview(null); setRetentionResult(null); setRetentionConfirm(''); setRetentionVerify(null); }}>
          <option value="">请选择当前策略版本</option>
          {(policies.data?.items ?? []).filter(row => row.dataCategory === retentionExecutionPolicy.category).map(row =>
            <option key={row.id} value={row.id}>第 {row.version} 版 · {row.retentionDays} 天 · {row.basis}</option>)}
        </select>
        <div className="button-row"><button type="button" disabled={action.locked || !retentionPolicyId} onClick={previewRetentionExecution}>生成删除预览</button></div>
      </div>
      {retentionPreview && <div className="confirmation" aria-label="保留执行预览">
        <p role="status">候选 {retentionPreview.candidates} 条{retentionPreview.truncated ? '（已达单次上限，仅处理前 50 条，请分批预览）' : ''}；截止 {dateTime(retentionPreview.cutoff)}；策略第 {retentionPreview.policyVersion} 版。</p>
        <p><small>预览哈希：<code>{retentionPreview.previewHash}</code></small></p>
        {!!retentionPreview.notices.length && <ul className="privacy-items">{retentionPreview.notices.map(row => <li key={row.notificationId}>{row.title}（{row.status === 'published' ? '已发布' : '已撤回'}，版本 {row.versions}、讨论 {row.discussions}、附件 {row.attachments}）</li>)}</ul>}
        <label htmlFor={`${prefix}-retention-confirm`}>输入“执行删除”以确认本次不可撤销的内容清除</label>
        <input id={`${prefix}-retention-confirm`} value={retentionConfirm} disabled={action.locked}
          onChange={event => setRetentionConfirm(event.target.value)} placeholder="执行删除" autoComplete="off" />
        <div className="button-row"><button type="button" className="danger-quiet" disabled={action.locked || retentionConfirm !== '执行删除' || !retentionPreview.candidates} onClick={executeRetentionExecution}>执行删除</button></div>
        <small role="status">只有确认文本完全一致才会提交；哈希与服务端重算不一致时会拒绝执行，不会产生部分删除。</small>
      </div>}
      {retentionResult && <div className="confirmation" role="status" aria-label="保留执行结果">
        <h4>执行结果</h4>
        <p>通知 {retentionResult.noticesPurged} 条、正文版本 {retentionResult.versionsPurged} 条、讨论 {retentionResult.discussionsPurged} 条、附件元数据 {retentionResult.attachmentsPurged} 个；附件文件删除 {retentionResult.attachmentFilesDeleted} 个，失败 {retentionResult.attachmentFilesFailed} 个。</p>
        {retentionResult.warning && <p className="form-error">{retentionResult.warning}</p>}
        <p><small>执行时间：{dateTime(retentionResult.executedAt)}；运行编号：{retentionResult.runId}</small></p>
      </div>}
      {retentionRuns.loading && <p className="loading" role="status">正在加载保留执行记录…</p>}
      {retentionRuns.error && <p role="alert">保留执行记录暂时不可用，请刷新后重试。</p>}
      {retentionRuns.data && !!retentionRuns.data.items.length && <div className="table-scroll" tabIndex={0} role="region" aria-label="保留执行记录，可横向滚动"><table>
        <caption>每次执行只展示计数与清单条数；清单本身仅含编号与哈希，不含通知正文</caption>
        <thead><tr><th scope="col">执行时间</th><th scope="col">策略版本</th><th scope="col">通知</th><th scope="col">版本</th><th scope="col">讨论</th><th scope="col">附件</th><th scope="col">清单条数</th><th scope="col">操作</th></tr></thead>
        <tbody>{retentionRuns.data.items.map(row => <tr key={row.id} aria-label={`保留执行：${row.id}`}>
          <th scope="row"><small>{dateTime(row.executedAt)}</small></th>
          <td>第 {row.policyVersion} 版</td>
          <td>{row.noticesPurged}</td>
          <td>{row.versionsPurged}</td>
          <td>{row.discussionsPurged}</td>
          <td>{row.attachmentsPurged}</td>
          <td>{row.manifestEntries}</td>
          <td><button type="button" className="secondary" disabled={action.locked} onClick={() => verifyRetentionRun(row.id)}>校验删除清单</button></td>
        </tr>)}</tbody>
      </table></div>}
      {retentionRuns.data && !retentionRuns.data.items.length && <div className="empty-state compact"><h3>暂无保留执行记录</h3><p>预览并执行后会在此显示运行回执与校验入口。</p></div>}
      {retentionVerify && <div className="confirmation" aria-label="删除清单校验结果">
        <h4>删除清单校验</h4>
        <p role="status">{retentionVerify.result.verified ? '校验通过：所有清单条目均已脱敏且关联数据已清除。' : '校验未通过：存在不一致条目。'}</p>
        <p><small>运行 {retentionVerify.runId} · 检查时间 {dateTime(retentionVerify.result.checkedAt)} · 附件文件缺失 {retentionVerify.result.filesMissing} 个 · 仍存在 {retentionVerify.result.filesPresent} 个</small></p>
        <ul className="privacy-items">{retentionVerify.result.entries.map(entry => <li key={entry.notificationId}>{entry.notificationId}：{entry.ok ? '通过' : `问题 ${entry.issues.join('、')}`}</li>)}</ul>
      </div>}
    </div>}
  </section>;
}