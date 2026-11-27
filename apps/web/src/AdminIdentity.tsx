import { useId, useState } from 'react';
import type { AdminMemberView, AdminOverview, GuardianInvitationDisputeList, GuardianInvitationDisputeState, GuardianInvitationDisputeView, Stage } from '../../../packages/contracts/src';
import { gradeLabel, roleLabels, stageGradeLabel, stageLabels } from '../../../packages/contracts/src';
import type { Action } from './api';
import { useResource } from './api';
import type { NoticesProps } from './Notices';
import { Modal } from './Modal';
import { dateTime, ErrorPanel, Loading, schoolPath } from './ui';

const disputeStateNames: Record<GuardianInvitationDisputeState, string> = { open: '待复核', approved: '通过', rejected: '驳回' };
type AuditChainStatus = {
  checked: number; broken: number; firstBrokenId: string | null; headHash: string | null; lastEntryAt: string | null;
};
const disputeBadge = { open: 'draft', approved: 'published', rejected: 'withdrawn' } as const;
const stageOptions: Stage[] = ['primary', 'junior', 'senior'];
const gradesFor = (stage: Stage) => stage === 'primary' ? [1, 2, 3, 4, 5, 6] : [1, 2, 3];
const scopeLabel = (scope: { stage: Stage; grade: number }) => stageGradeLabel(scope.stage, scope.grade);
const scopeText = (member: AdminMemberView) => member.gradeScopes.filter(scope => scope.active).map(scopeLabel).join('、') || '—';

// 年级分配按项提交，失败由本人重试，避免自动重放写入
function GradeAssignmentRow({ member, base, action, csrf, onChanged, announce }: {
  member: AdminMemberView; base: string; action: Action; csrf: string; onChanged: () => void; announce: (text: string) => void;
}) {
  const prefix = useId();
  const [stage, setStage] = useState<Stage>('primary');
  const [grade, setGrade] = useState(1);
  const scopes = member.gradeScopes.filter(scope => scope.active);
  function assign() {
    action.run<{ id: string; active: boolean }>({
      path: `${base}/admin/members/${encodeURIComponent(member.userId)}/grade-assignments`,
      body: { stage, grade }, csrf, label: '分配年级',
      onSuccess: () => { onChanged(); announce(`已为${member.displayName}分配${stageGradeLabel(stage, grade)}。`); },
    });
  }
  function remove(scope: { stage: Stage; grade: number }) {
    action.run<{ id: string; active: boolean }>({
      path: `${base}/admin/members/${encodeURIComponent(member.userId)}/grade-assignments/remove`,
      body: { stage: scope.stage, grade: scope.grade }, csrf, label: '移除年级范围',
      onSuccess: () => { onChanged(); announce(`已移除${member.displayName}的${scopeLabel(scope)}范围。`); },
    });
  }
  return <tr>
    <th scope="row">{member.displayName}</th>
    <td>{scopes.length ? <ul className="privacy-items">{scopes.map(scope => <li key={scope.id}>{scopeLabel(scope)} <button type="button" className="secondary" disabled={action.locked} aria-label={`移除年级范围：${member.displayName} ${scopeLabel(scope)}`} onClick={() => remove(scope)}>移除</button></li>)}</ul> : '尚未分配年级'}</td>
    <td>{member.active ? <div>
      <div className="form-grid">
        <div><label htmlFor={`${prefix}-stage`}>学段</label><select id={`${prefix}-stage`} value={stage} disabled={action.locked} onChange={event => { const next = event.target.value as Stage; setStage(next); setGrade(1); }}>{stageOptions.map(item => <option key={item} value={item}>{stageLabels[item]}</option>)}</select></div>
        <div><label htmlFor={`${prefix}-grade`}>年级</label><select id={`${prefix}-grade`} value={grade} disabled={action.locked} onChange={event => setGrade(Number(event.target.value))}>{gradesFor(stage).map(item => <option key={item} value={item}>{gradeLabel(item)}</option>)}</select></div>
      </div>
      <div className="button-row"><button type="button" className="secondary" disabled={action.locked} onClick={assign}>分配年级</button></div>
    </div> : <span className="field-help">成员已停用，不能分配年级。</span>}</td>
  </tr>;
}

export function AdminIdentity({ session, membership, action, onUnauthorized, announce }: NoticesProps) {
  const prefix = useId();
  const base = schoolPath(membership.schoolId);
  const overview = useResource<AdminOverview>(`${base}/admin/overview`, onUnauthorized);
  const disputes = useResource<GuardianInvitationDisputeList>(`${base}/guardian-invitations/disputes`, onUnauthorized);
  const chain = useResource<AuditChainStatus>(`${base}/admin/audit-chain`, onUnauthorized);
  const [memberTarget, setMemberTarget] = useState<{ member: AdminMemberView; mode: 'deactivate' | 'reactivate' } | null>(null);
  const [reason, setReason] = useState('');
  const [reasonError, setReasonError] = useState('');
  const [memberSubmitting, setMemberSubmitting] = useState(false);
  const [disputeTarget, setDisputeTarget] = useState<GuardianInvitationDisputeView | null>(null);
  const [disputeNote, setDisputeNote] = useState('');
  const [disputeError, setDisputeError] = useState('');
  const [disputeSubmitting, setDisputeSubmitting] = useState(false);
  const members = overview.data?.members ?? [];
  const gradeLeads = members.filter(member => member.role === 'grade_lead');
  const classes = overview.data?.classes ?? [];

  function openMember(member: AdminMemberView, mode: 'deactivate' | 'reactivate') {
    setMemberTarget({ member, mode });
    setReason('');
    setReasonError('');
    setMemberSubmitting(false);
  }
  function closeMember() {
    setMemberTarget(null); setReason(''); setReasonError(''); setMemberSubmitting(false);
  }
  function submitMember() {
    if (!memberTarget) return;
    const text = reason.trim();
    if (!text) { setReasonError('请填写理由，不能只含空白。'); return; }
    if (text.length > 500) { setReasonError('理由不能超过 500 字。'); return; }
    const { member, mode } = memberTarget;
    const verb = mode === 'deactivate' ? '停用' : '恢复';
    setReasonError('');
    setMemberSubmitting(true);
    action.run<{ version: number }>({
      path: `${base}/admin/members/${encodeURIComponent(member.userId)}/${mode === 'deactivate' ? 'deactivate' : 'reactivate'}`,
      body: { expectedVersion: member.version, reason: text }, csrf: session.csrfToken, label: `${verb}账号`,
      onSuccess: () => {
        closeMember();
        overview.reload();
        announce(mode === 'deactivate'
          ? `已停用${member.displayName}的本校账号。停用不删除已有业务记录。`
          : `已恢复${member.displayName}的本校账号。`);
      },
    });
  }
  function openDispute(row: GuardianInvitationDisputeView) {
    setDisputeTarget(row);
    setDisputeNote('');
    setDisputeError('');
    setDisputeSubmitting(false);
  }
  function closeDispute() {
    setDisputeTarget(null); setDisputeNote(''); setDisputeError(''); setDisputeSubmitting(false);
  }
  function resolveDispute(approve: boolean) {
    if (!disputeTarget) return;
    const note = disputeNote.trim();
    if (!approve && !note) { setDisputeError('驳回争议必须填写说明。'); return; }
    setDisputeError('');
    setDisputeSubmitting(true);
    action.run<GuardianInvitationDisputeView>({
      path: `${base}/admin/guardian-invitation-disputes/${encodeURIComponent(disputeTarget.id)}/resolve`,
      body: { expectedVersion: disputeTarget.version, approve, ...(note ? { note } : {}) }, csrf: session.csrfToken,
      label: approve ? '通过复核' : '驳回争议',
      onSuccess: updated => {
        closeDispute();
        disputes.reload();
        announce(approve
          ? `已通过${updated.studentName}的家长邀请争议复核，监护关系恢复并核验。`
          : `已驳回${updated.studentName}的家长邀请争议；结论与说明已记录。`);
      },
    });
  }
  const memberVerb = memberTarget?.mode === 'deactivate' ? '停用' : '恢复';

  return <section className="panel">
    <div className="info-strip">
      <p>学校管理员在此管理本校成员账号、年级负责人范围和家长邀请争议。停用只影响本校成员资格与登录，不删除已有业务记录；成员状态与年级分配以最新版本为准。</p>
    </div>

    <div className="section-heading"><div><span className="eyebrow">成员与账号</span><h3>本校成员</h3></div></div>
    {overview.loading && <Loading />}
    {overview.error && <ErrorPanel error={overview.error} retry={overview.reload} />}
    {overview.data && !!members.length && <div className="table-scroll" tabIndex={0} role="region" aria-label="本校成员列表，可横向滚动"><table>
      <caption>本校成员及账号状态；不能停用本人账号，停用不会删除历史记录</caption>
      <thead><tr><th scope="col">姓名</th><th scope="col">角色</th><th scope="col">年级范围</th><th scope="col">状态</th><th scope="col">版本</th><th scope="col">操作</th></tr></thead>
      <tbody>{members.map(member => <tr key={member.userId}>
        <th scope="row">{member.displayName}</th>
        <td>{roleLabels[member.role]}</td>
        <td>{scopeText(member)}</td>
        <td><span className={`badge ${member.active ? 'published' : 'withdrawn'}`}>{member.active ? '在用' : '已停用'}</span></td>
        <td>{member.version}</td>
        <td>{member.userId === session.user.id
          ? '本人账号'
          : member.active
            ? <button type="button" className="danger-quiet" disabled={action.locked} aria-label={`停用账号：${member.displayName}`} onClick={() => openMember(member, 'deactivate')}>停用账号</button>
            : <button type="button" className="secondary" disabled={action.locked} aria-label={`恢复账号：${member.displayName}`} onClick={() => openMember(member, 'reactivate')}>恢复账号</button>}
        </td>
      </tr>)}</tbody>
    </table></div>}
    {overview.data && !members.length && <div className="empty-state compact"><h3>暂无成员</h3><p>本校成员会显示在这里。</p></div>}

    <div className="section-heading"><div><span className="eyebrow">年级分配</span><h3>年级负责人的年级范围</h3></div></div>
    {overview.data && !!gradeLeads.length && <div className="table-scroll" tabIndex={0} role="region" aria-label="年级负责人范围列表，可横向滚动"><table>
      <caption>仅年级负责人需要分配年级；停用成员不能分配，移除只停用该范围</caption>
      <thead><tr><th scope="col">姓名</th><th scope="col">已有年级范围</th><th scope="col">分配年级</th></tr></thead>
      <tbody>{gradeLeads.map(member => <GradeAssignmentRow key={member.userId} member={member} base={base} action={action} csrf={session.csrfToken} onChanged={overview.reload} announce={announce} />)}</tbody>
    </table></div>}
    {overview.data && !gradeLeads.length && <div className="empty-state compact"><h3>暂无年级负责人</h3><p>本校还没有年级负责人成员。</p></div>}

    <div className="section-heading"><div><span className="eyebrow">班级学段</span><h4>班级与学段</h4></div></div>
    {overview.data && !!classes.length && <div className="table-scroll" tabIndex={0} role="region" aria-label="班级学段列表"><table>
      <caption>本校班级及其所属学段与年级</caption>
      <thead><tr><th scope="col">班级</th><th scope="col">学段</th><th scope="col">年级</th></tr></thead>
      <tbody>{classes.map(item => <tr key={item.id}><th scope="row">{item.name}</th><td>{stageLabels[item.stage]}</td><td>{gradeLabel(item.grade)}</td></tr>)}</tbody>
    </table></div>}
    {overview.data && !classes.length && <div className="empty-state compact"><h3>暂无班级</h3><p>本校班级会显示在这里。</p></div>}

    <div className="section-heading"><div><span className="eyebrow">家长邀请争议</span><h3>待复核与已处理争议</h3></div></div>
    {disputes.loading && <Loading />}
    {disputes.error && <ErrorPanel error={disputes.error} retry={disputes.reload} />}
    {disputes.data && !!disputes.data.items.length && <div className="table-scroll" tabIndex={0} role="region" aria-label="家长邀请争议列表，可横向滚动"><table>
      <caption>教师核验未通过后由家长提出的争议；复核通过会恢复并核验该监护关系</caption>
      <thead><tr><th scope="col">状态</th><th scope="col">学生</th><th scope="col">提出人</th><th scope="col">理由</th><th scope="col">复核人</th><th scope="col">结论说明</th><th scope="col">操作</th></tr></thead>
      <tbody>{disputes.data.items.map(row => <tr key={row.id}>
        <th scope="row"><span className={`badge ${disputeBadge[row.state]}`}>{disputeStateNames[row.state]}</span></th>
        <td>{row.studentName}</td>
        <td>{row.raisedByName}</td>
        <td>{row.reason}</td>
        <td>{row.reviewedByName ?? '待复核'}</td>
        <td>{row.decisionNote ?? '—'}</td>
        <td>{row.state === 'open' ? <button type="button" className="secondary" disabled={action.locked} aria-label={`复核争议：${row.studentName}`} onClick={() => openDispute(row)}>复核争议</button> : '无可用操作'}</td>
      </tr>)}</tbody>
    </table></div>}
    {disputes.data && !disputes.data.items.length && <div className="empty-state compact"><h3>暂无家长邀请争议</h3><p>家长提出争议后会显示在这里。</p></div>}

    <div className="section-heading"><div><span className="eyebrow">审计链</span><h3>审计记录完整性</h3></div></div>
    {chain.loading && <Loading text="正在校验审计记录…" />}
    {chain.error && <ErrorPanel error={chain.error} retry={chain.reload} />}
    {chain.data && <>
      <dl className="notice-meta">
        <div><dt>已校验条数</dt><dd>{chain.data.checked} 条</dd></div>
        <div><dt>校验状态</dt><dd><span className={`badge ${chain.data.broken > 0 ? 'draft' : 'published'}`}>{chain.data.broken > 0 ? '发现断裂' : '完整'}</span>{chain.data.broken > 0 ? `，${chain.data.broken} 条记录与链上内容不一致` : '，记录前后衔接一致'}</dd></div>
        <div><dt>最新记录指纹</dt><dd>{chain.data.headHash ? chain.data.headHash.slice(0, 12) : '暂无记录'}</dd></div>
        <div><dt>最后记录时间</dt><dd>{chain.data.lastEntryAt ? dateTime(chain.data.lastEntryAt) : '暂无记录'}</dd></div>
      </dl>
      <div className="button-row"><button type="button" className="secondary" onClick={chain.reload}>重新校验</button></div>
      <p className="field-help">审计事件只追加；哈希链用于发现事后篡改，不替代备份与访问控制。</p>
      {chain.data.broken > 0 && <p className="field-help">已定位最早不一致的记录。请保留现场并联系技术负责人核查，不要自行改动记录。</p>}
    </>}

    <Modal open={!!memberTarget} title={`${memberVerb}账号`} onClose={closeMember}>
      {memberTarget && <form onSubmit={event => { event.preventDefault(); submitMember(); }}>
        <h3>{memberVerb}账号：{memberTarget.member.displayName}</h3>
        <p>{memberTarget.mode === 'deactivate'
          ? '停用后该成员在本校的成员资格失效并失去访问权限；已有业务与审计记录保留，不会删除。再次启用需由管理员恢复。'
          : '恢复后该成员重新获得本校成员资格，可以继续使用原账号登录。'}</p>
        <fieldset disabled={action.locked}>
          <label htmlFor={`${prefix}-reason`}>理由（1–500 字）</label>
          <textarea id={`${prefix}-reason`} required maxLength={500} rows={3} value={reason} onChange={event => { setReason(event.target.value); setReasonError(''); }} placeholder="仅填写必要原因；请勿填写身份证号、联系方式等敏感信息" aria-describedby={`${prefix}-reason-help`} />
          <small id={`${prefix}-reason-help`} className="field-help">本次提交基于成员版本 {memberTarget.member.version}；如遇版本冲突，请刷新后重新核对。</small>
          {reasonError && <p role="alert" className="form-error">{reasonError}</p>}
          {memberSubmitting && action.error && <p role="alert" className="form-error">{memberVerb}未完成：{action.error.status === 409 ? '成员状态已变化，请刷新后重新核对。' : action.error.message}</p>}
          <div className="button-row">
            <button type="submit" className={memberTarget.mode === 'deactivate' ? 'danger-quiet' : undefined}>{memberTarget.mode === 'deactivate' ? '确认停用' : '确认恢复'}</button>
            <button type="button" className="secondary" onClick={closeMember}>取消</button>
          </div>
        </fieldset>
      </form>}
    </Modal>

    <Modal open={!!disputeTarget} title="复核争议" onClose={closeDispute}>
      {disputeTarget && <form onSubmit={event => event.preventDefault()}>
        <h3>家长邀请争议：{disputeTarget.studentName}</h3>
        <p>提出人：{disputeTarget.raisedByName} · 状态：{disputeStateNames[disputeTarget.state]} · 版本 {disputeTarget.version}</p>
        <p>理由：{disputeTarget.reason}</p>
        <fieldset disabled={action.locked}>
          <label htmlFor={`${prefix}-dispute-note`}>复核说明（驳回必须填写，最多 500 字）</label>
          <textarea id={`${prefix}-dispute-note`} maxLength={500} rows={3} value={disputeNote} onChange={event => { setDisputeNote(event.target.value); setDisputeError(''); }} placeholder="仅填写核对依据，不要输入敏感信息" />
          <small className="field-help">通过复核会恢复并核验该监护关系；驳回只记录结论，不产生已核验关系。</small>
          {disputeError && <p role="alert" className="form-error">{disputeError}</p>}
          {disputeSubmitting && action.error && <p role="alert" className="form-error">复核未完成：{action.error.status === 409 ? '争议状态已变化，请刷新后重新核对。' : action.error.message}</p>}
          <div className="button-row">
            <button type="button" disabled={action.locked} onClick={() => resolveDispute(true)}>通过复核</button>
            <button type="button" className="danger-quiet" disabled={action.locked} onClick={() => resolveDispute(false)}>驳回争议</button>
            <button type="button" className="secondary" onClick={closeDispute}>取消</button>
          </div>
        </fieldset>
      </form>}
    </Modal>
  </section>;
}