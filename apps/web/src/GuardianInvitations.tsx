import { useEffect, useId, useRef, useState } from 'react';
import type { GuardianInvitationDisputeList, GuardianInvitationDisputeState, GuardianInvitationList, GuardianInvitationState, GuardianInvitationView, Membership, SchoolContext, Session } from '../../../packages/contracts/src';
import { guardianInvitationDisputePolicy, guardianInvitationPolicy } from '../../../packages/contracts/src';
import type { Action } from './api';
import { useResource } from './api';
import { Modal } from './Modal';
import { schoolDateTime } from './schoolTime';
import { ErrorPanel, Loading, schoolPath } from './ui';

type Props = {
  session: Session;
  membership: Membership;
  context: SchoolContext;
  action: Action;
  announce: (text: string) => void;
  onChanged?: () => void;
  onUnauthorized?: () => void;
};

type Review = { id: string; studentName: string; version: number; approve: boolean };
type CopyState = 'idle' | 'copied' | 'failed';

const noop = () => {};
const stateLabel = (state: GuardianInvitationState) =>
  guardianInvitationPolicy.states.find(item => item.state === state)?.label ?? state;
const stateBadge = (row: GuardianInvitationView) =>
  row.state === 'accepted' && row.reviewApproved === true ? 'published'
    : row.state === 'pending' || row.state === 'accepted' ? 'draft' : 'withdrawn';
const reviewText = (row: GuardianInvitationView) =>
  row.reviewApproved === true ? '核验通过'
    : row.reviewApproved === false ? '核验未通过'
      : row.state === 'accepted' ? '已接受，待教师核验' : '尚未核验';
const disputeStateLabel = (state: GuardianInvitationDisputeState) =>
  guardianInvitationDisputePolicy.states.find(item => item.state === state)?.label ?? state;
const disputeShortLabels: Record<GuardianInvitationDisputeState, string> = { open: '待复核', approved: '已通过', rejected: '已驳回' };

export function GuardianInvitations({ session, membership, context, action, announce, onChanged, onUnauthorized }: Props) {
  const prefix = useId();
  const titleId = useId();
  const teacher = membership.capability === 'teacher';
  const guardian = membership.capability === 'guardian';
  const base = schoolPath(membership.schoolId);
  const list = useResource<GuardianInvitationList>(`${base}/guardian-invitations?limit=20`, onUnauthorized ?? noop);
  const disputes = useResource<GuardianInvitationDisputeList>(`${base}/guardian-invitations/disputes`, onUnauthorized ?? noop);
  const students = context.students.filter(student => membership.classIds.includes(student.classId));
  const [studentId, setStudentId] = useState('');
  const [guardianKey, setGuardianKey] = useState('');
  const [formError, setFormError] = useState('');
  const [issued, setIssued] = useState<{ studentName: string; token: string } | null>(null);
  const [copyState, setCopyState] = useState<CopyState>('idle');
  const [review, setReview] = useState<Review | null>(null);
  const [note, setNote] = useState('');
  const [acknowledged, setAcknowledged] = useState(false);
  const [reviewError, setReviewError] = useState('');
  const [token, setToken] = useState('');
  const [acceptError, setAcceptError] = useState('');
  const [accepted, setAccepted] = useState<string | null>(null);
  const [disputeFor, setDisputeFor] = useState<{ id: string; studentName: string } | null>(null);
  const [disputeReason, setDisputeReason] = useState('');
  const [disputeError, setDisputeError] = useState('');
  const disputeOf = (invitationId: string) => disputes.data?.items.find(item => item.invitationId === invitationId);
  const canDispute = (row: GuardianInvitationView) => guardian && !!disputes.data && !disputeOf(row.id)
    && row.state === 'revoked' && row.reviewApproved === false && row.invitedGuardianAccountId === session.user.id;
  const reviewHeading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { if (review) reviewHeading.current?.focus(); }, [review]);

  function issue() {
    if (!studentId) { setFormError('请先选择要邀请家长的学生。'); return; }
    const invited = guardianKey.trim();
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(invited)) { setFormError('请填写受邀监护人的账号标识（1–64 位字母、数字、点、下划线或连字符）。'); return; }
    setFormError('');
    action.run<GuardianInvitationView>({
      path: `${base}/guardian-invitations`, body: { studentId, guardianAccountKey: invited }, csrf: session.csrfToken, label: '签发家长邀请',
      onSuccess: response => {
        setIssued({ studentName: response.studentName, token: response.token ?? '' });
        setCopyState('idle');
        setStudentId('');
        setGuardianKey('');
        list.reload();
        announce(response.token
          ? `已为${response.studentName}签发家长邀请。邀请码只显示一次，请及时线下转交。`
          : `已为${response.studentName}签发家长邀请，但服务未返回邀请码，请重新签发。`);
      },
    });
  }

  async function copyToken() {
    if (!issued?.token) return;
    try {
      // 非安全上下文里剪贴板不可用，只读输入框里的码仍可手动复制
      if (!navigator.clipboard) throw new Error('clipboard unavailable');
      await navigator.clipboard.writeText(issued.token);
      setCopyState('copied');
    } catch {
      setCopyState('failed');
    }
  }

  function openReview(row: GuardianInvitationView, approve: boolean) {
    setReview({ id: row.id, studentName: row.studentName, version: row.version, approve });
    setNote('');
    setAcknowledged(false);
    setReviewError('');
  }

  function closeReview() {
    setReview(null);
    setNote('');
    setAcknowledged(false);
    setReviewError('');
  }

  function submitReview() {
    if (!review) return;
    if (!review.approve && !acknowledged) { setReviewError('拒绝核验前请先勾选确认。'); return; }
    setReviewError('');
    action.run<GuardianInvitationView>({
      path: `${base}/guardian-invitations/${encodeURIComponent(review.id)}/review`,
      body: { expectedVersion: review.version, approve: review.approve, ...(note.trim() ? { note: note.trim() } : {}) },
      csrf: session.csrfToken, label: review.approve ? '核验通过家长邀请' : '拒绝核验家长邀请',
      onSuccess: () => {
        const message = review.approve
          ? `已核验通过${review.studentName}的家长邀请，该家长关系标记为已核验。`
          : `已拒绝核验${review.studentName}的家长邀请；不产生已核验的亲子关系，如需继续请重新签发邀请。家长如有异议可提出争议，由学校管理员复核。`;
        closeReview();
        announce(message);
        list.reload();
        onChanged?.();
      },
    });
  }

  function openDispute(row: GuardianInvitationView) {
    setDisputeFor({ id: row.id, studentName: row.studentName });
    setDisputeReason('');
    setDisputeError('');
  }

  function closeDispute() {
    setDisputeFor(null);
    setDisputeReason('');
    setDisputeError('');
  }

  function submitDispute() {
    if (!disputeFor) return;
    const reason = disputeReason.trim();
    if (!reason) { setDisputeError('请填写争议理由，不能只含空白。'); return; }
    if (reason.length > 1000) { setDisputeError('争议理由不能超过 1000 字。'); return; }
    setDisputeError('');
    action.run<unknown>({
      path: `${base}/guardian-invitations/${encodeURIComponent(disputeFor.id)}/dispute`,
      body: { reason }, csrf: session.csrfToken, label: '提出邀请争议',
      onSuccess: () => {
        closeDispute();
        list.reload();
        disputes.reload();
        announce('争议已提交，等待学校管理员复核。');
      },
    });
  }

  return <section className="workflow-section" aria-labelledby={titleId}>
    <div className="section-heading"><div><span className="eyebrow">关系核验</span><h3 id={titleId}>家长邀请与关系核验</h3></div></div>
    <div className="info-strip">
      <p>{guardianInvitationPolicy.notice}</p>
      <p>邀请码 {guardianInvitationPolicy.tokenTtlDays} 天内有效；接受本身不等于关系已核验，教师核验通过前不授予已核验关系。</p>
    </div>
    {teacher && <form className="notice-form" aria-label="签发家长邀请" onSubmit={event => { event.preventDefault(); issue(); }}>
      <fieldset disabled={action.locked}>
        <label htmlFor={`${prefix}-student`}>学生</label>
        <select id={`${prefix}-student`} required value={studentId} onChange={event => { setStudentId(event.target.value); setFormError(''); }}>
          <option value="">请选择本人任教班级的学生</option>
          {students.map(student => <option key={student.id} value={student.id}>{student.name} · {student.className}</option>)}
        </select>
        <label htmlFor={`${prefix}-guardian-key`}>受邀监护人账号标识</label>
        <input id={`${prefix}-guardian-key`} required maxLength={64} value={guardianKey} onChange={event => { setGuardianKey(event.target.value); setFormError(''); }} placeholder="学校为该监护人配置的账号标识" />
        <small className="field-help">只显示你任教班级的学生。邀请码只绑定这一位受邀监护人；签发后邀请码只显示一次，由你线下转交；家长接受后仍需你核验。</small>
        {!students.length && <p className="info-strip">当前没有可邀请的学生。</p>}
        {formError && <p className="form-error" role="alert">{formError}</p>}
        <button type="submit" disabled={action.locked || !students.length}>签发家长邀请</button>
      </fieldset>
    </form>}
    <div aria-live="polite">{issued && <div className="success-strip">
      <strong>已为 {issued.studentName} 签发家长邀请</strong>
      <p>邀请码只显示这一次，离开或刷新本页后无法再次查看，请立即线下转交。</p>
      {issued.token ? <>
        <label htmlFor={`${prefix}-issued-token`}>邀请码</label>
        <input id={`${prefix}-issued-token`} readOnly value={issued.token} onFocus={event => event.currentTarget.select()} />
        <div className="button-row">
          <button type="button" className="secondary" onClick={() => void copyToken()}>复制邀请码</button>
          <button type="button" className="quiet" onClick={() => { setIssued(null); setCopyState('idle'); }}>隐藏邀请码</button>
        </div>
        {copyState === 'copied' && <p role="status">已复制到剪贴板。</p>}
        {copyState === 'failed' && <p role="status">复制失败：请选中上方邀请码手动复制。邀请码仍保留在本页。</p>}
      </> : <p role="alert">服务未返回邀请码，请隐藏后重新签发。</p>}
    </div>}</div>
    {!teacher && <>
      <form className="notice-form" aria-label="接受家长邀请" onSubmit={event => {
        event.preventDefault();
        const value = token.trim();
        if (!/^[A-Za-z0-9._:-]{32,128}$/.test(value)) { setAcceptError('邀请码格式不正确，请核对后重新输入。'); return; }
        setAcceptError('');
        setAccepted(null);
        action.run<GuardianInvitationView>({
          path: `${base}/guardian-invitations/accept`, body: { token: value }, csrf: session.csrfToken, label: '接受家长邀请',
          onSuccess: response => {
            setAccepted(response.studentName);
            setToken('');
            list.reload();
            onChanged?.();
            announce(`已接受${response.studentName}的家长邀请，等待教师核验。核验通过前不产生已核验的亲子关系。`);
          },
        });
      }}>
        <fieldset disabled={action.locked}>
          <label htmlFor={`${prefix}-token`}>邀请码</label>
          <input id={`${prefix}-token`} required autoComplete="off" value={token} onChange={event => { setToken(event.target.value); setAcceptError(''); }} placeholder="输入教师或学校线下转交的邀请码" aria-describedby={`${prefix}-token-help`} />
          <small id={`${prefix}-token-help`} className="field-help">邀请码仅可使用一次，请勿转发给其他人；接受后由教师核验，核验通过前关系仍待确认。</small>
          {acceptError && <p className="form-error" role="alert">{acceptError}</p>}
          <button type="submit" disabled={action.locked || !token.trim()}>接受家长邀请</button>
        </fieldset>
      </form>
      <div aria-live="polite">{accepted && <div className="success-strip">
        <strong>已接受 {accepted} 的家长邀请</strong>
        <p>已提交教师核验，请等待核验结果；核验通过前不产生已核验的亲子关系。</p>
      </div>}</div>
    </>}
    {guardian && <div className="workflow-section">
      <div className="section-heading"><div><h4>邀请争议</h4><p className="muted">{guardianInvitationDisputePolicy.notice}</p></div></div>
      {disputes.loading && <Loading text="正在加载邀请争议…" />}
      {disputes.error && <ErrorPanel error={disputes.error} retry={disputes.reload} />}
      {disputes.data && !!disputes.data.items.length && <div className="table-scroll" tabIndex={0} role="region" aria-label="我的邀请争议列表，可横向滚动"><table>
        <caption>只显示你本人提出的争议；复核结论以学校管理员处理为准</caption>
        <thead><tr><th scope="col">学生</th><th scope="col">状态</th><th scope="col">理由</th><th scope="col">复核结论</th></tr></thead>
        <tbody>{disputes.data.items.map(item => <tr key={item.id}>
          <th scope="row">{item.studentName}</th>
          <td><span className={`badge ${item.state === 'open' ? 'draft' : item.state === 'approved' ? 'published' : 'withdrawn'}`}>{disputeStateLabel(item.state)}</span></td>
          <td className="d3-text">{item.reason}</td>
          <td>{item.state === 'open' ? '待学校管理员复核' : <>{item.decisionNote ?? (item.state === 'approved' ? '复核通过，关系已恢复并核验。' : '复核未通过。')}{item.reviewedByName && <small>{item.reviewedByName}{item.reviewedAt ? ` · ${schoolDateTime(item.reviewedAt)}` : ''}</small>}</>}</td>
        </tr>)}</tbody>
      </table></div>}
      {disputes.data && !disputes.data.items.length && <div className="empty-state compact"><h3>暂无邀请争议</h3><p>教师拒绝核验后，如你有异议，可对相应邀请提出一次争议。</p></div>}
    </div>}
    <div className="section-heading"><div><h4>{teacher ? '邀请记录' : '我的家长邀请'}</h4><p className="muted">{teacher ? '最近 20 条，按当前授权范围显示；列表不展示邀请码。' : '只显示与你有关的邀请；核验结果以教师处理为准。'}</p></div></div>
    {list.loading && <Loading text="正在加载家长邀请…" />}
    {list.error && <ErrorPanel error={list.error} retry={list.reload} />}
    {list.data && !!list.data.items.length && <div className="table-scroll" tabIndex={0} role="region" aria-label="家长邀请列表，可横向滚动"><table>
      <caption>{teacher ? '本校家长邀请，核验通过前不产生已核验的亲子关系' : '与你有关的家长邀请，核验通过前不产生已核验的亲子关系'}</caption>
      <thead><tr><th scope="col">学生</th><th scope="col">状态</th><th scope="col">有效期</th><th scope="col">核验结果</th>{(teacher || guardian) && <th scope="col">操作</th>}</tr></thead>
      <tbody>{list.data.items.map(row => {
        const className = context.students.find(student => student.id === row.studentId)?.className;
        const canReview = teacher && row.state === 'accepted' && row.reviewApproved === null;
        const dispute = disputeOf(row.id);
        return <tr key={row.id}>
          <th scope="row">{row.studentName}{className && <small>{className}</small>}</th>
          <td><span className={`badge ${stateBadge(row)}`}>{stateLabel(row.state)}</span>{teacher && dispute && <small>争议：{disputeShortLabels[dispute.state]}</small>}</td>
          <td>{row.state === 'expired' ? '已过期 · ' : row.state === 'accepted' ? '已接受 · ' : ''}至 {schoolDateTime(row.expiresAt)}</td>
          <td>{reviewText(row)}{row.reviewedByName && <small>{row.reviewedByName} · {schoolDateTime(row.reviewedAt)}</small>}{row.reviewNote && <small>说明：{row.reviewNote}</small>}</td>
          {teacher && <td>{canReview ? <div className="button-row">
            <button type="button" className="secondary" disabled={action.locked} onClick={() => openReview(row, true)}>核验通过</button>
            <button type="button" className="danger-quiet" disabled={action.locked} onClick={() => openReview(row, false)}>拒绝核验</button>
          </div> : '无可用操作'}</td>}
          {guardian && <td>{canDispute(row) ? <button type="button" className="secondary" disabled={action.locked} onClick={() => openDispute(row)}>提出争议</button> : '无可用操作'}</td>}
        </tr>;
      })}</tbody>
    </table></div>}
    {list.data && !list.data.items.length && <div className="empty-state compact"><h3>暂无家长邀请</h3><p>{teacher ? '选择学生签发邀请后，记录会显示在这里。' : '接受教师转交的邀请码后，记录会显示在这里。'}</p></div>}
    {list.data?.nextCursor && <p className="field-help">仅显示最近 20 条；更早的记录未在此页展开。</p>}
    {guardian && <Modal open={!!disputeFor} title={disputeFor ? `提出邀请争议 · ${disputeFor.studentName}` : '提出邀请争议'} onClose={closeDispute}>
      <form className="notice-form" aria-label="提出邀请争议" onSubmit={event => { event.preventDefault(); submitDispute(); }}>
        <p className="info-strip">{guardianInvitationDisputePolicy.notice}</p>
        <fieldset disabled={action.locked}>
          <label htmlFor={`${prefix}-dispute-reason`}>争议理由（必填，1–1000 字）</label>
          <textarea id={`${prefix}-dispute-reason`} required rows={4} maxLength={1000} value={disputeReason} onChange={event => { setDisputeReason(event.target.value); setDisputeError(''); }} placeholder="说明你认为核验结论有误的原因，不要填写无关的敏感信息" />
          <small className="field-help">每份邀请只能提出一次争议，由学校管理员复核；复核通过会恢复并核验该监护关系。</small>
          {disputeError && <p className="form-error" role="alert">{disputeError}</p>}
          <div className="button-row"><button type="submit">提交争议</button><button type="button" className="secondary" onClick={closeDispute}>取消</button></div>
        </fieldset>
      </form>
    </Modal>}
    {teacher && review && <form className="confirmation" aria-label={review.approve ? '核验通过家长邀请' : '拒绝核验家长邀请'} onSubmit={event => { event.preventDefault(); submitReview(); }}>
      <h3 ref={reviewHeading} tabIndex={-1}>{review.approve ? '核验通过' : '拒绝核验'} · {review.studentName}</h3>
      <p>本次提交基于邀请版本 {review.version}。{review.approve ? '核验通过后该家长关系标记为已核验。' : '拒绝后该邀请不产生已核验的亲子关系，如需继续需重新签发邀请。'}</p>
      <fieldset disabled={action.locked}>
        <label htmlFor={`${prefix}-review-note`}>核验说明（可选，最多 {guardianInvitationPolicy.maxNoteLength} 字）</label>
        <textarea id={`${prefix}-review-note`} rows={3} maxLength={guardianInvitationPolicy.maxNoteLength} value={note} onChange={event => setNote(event.target.value)} placeholder="仅填写核对依据，不要输入身份证号、联系方式等敏感信息" />
        {!review.approve && <label className="check-label"><input type="checkbox" checked={acknowledged} onChange={event => { setAcknowledged(event.target.checked); setReviewError(''); }} />我已核对材料，确认拒绝核验；拒绝不会创建已核验的亲子关系。</label>}
        {reviewError && <p className="form-error" role="alert">{reviewError}</p>}
        <div className="button-row">
          <button type="submit" className={review.approve ? undefined : 'danger'}>{review.approve ? '确认核验通过' : '确认拒绝核验'}</button>
          <button type="button" className="secondary" onClick={closeReview}>取消</button>
        </div>
      </fieldset>
    </form>}
  </section>;
}