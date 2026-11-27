import { useEffect, useId, useRef, useState } from 'react';
import type { AttachmentList, ContentReportView, DiscussionLockResult, DiscussionMessage, DiscussionThread, NotificationView, RecipientPreview, SchoolTeacherRoster } from '../../../packages/contracts/src';
import { attachmentPolicy } from '../../../packages/contracts/src';
import { asError, request, uploadFile, useResource } from './api';
import type { RequestError } from './api';
import { dateTime, ErrorPanel, kindNames, Loading, noticePath, schoolPath, statusNames } from './ui';
import type { NoticesProps } from './Notices';
import { NoticeForm } from './NoticeForm';
import { GuardianResponses, OfflineReceipt, ReceiptTable } from './Receipts';
import { NoticePrintSummary } from './PrintViews';
import { RichTextEditor, RichTextView } from './RichText';
import { richTextTextLength } from '../../../packages/contracts/src/richTextDocument.js';

// 举报记录存在 sessionStorage，刷新和 SPA 跳转都不丢；键带 actor，共用标签页不会串人
const reportCacheKey = (actorId: string, noticeId: string) => `uc07-report:${actorId}:${noticeId}`;
function cachedReport(actorId: string, noticeId: string): ContentReportView | null {
  try { const raw = sessionStorage.getItem(reportCacheKey(actorId, noticeId)); return raw ? JSON.parse(raw) as ContentReportView : null; } catch { return null; }
}
function rememberReport(actorId: string, noticeId: string, view: ContentReportView): void {
  try { sessionStorage.setItem(reportCacheKey(actorId, noticeId), JSON.stringify(view)); } catch { /* 存储不可用时状态只留在内存里 */ }
}
const reportStatusNames: Record<ContentReportView['status'], string> = { pending: '待处理', upheld: '举报成立', appealed: '已申诉', dismissed: '已核实驳回' };
const reviewStatusNames: Record<NotificationView['reviewStatus'], string> = {
  none: '未提交审核', pending: '待审核', approved: '审核通过', rejected: '审核驳回',
};

export function NoticeDetail(props: NoticesProps & { id: string; onChanged: () => void; onInvisible: (error: RequestError) => void }) {
  const { id, membership, onUnauthorized, onChanged } = props;
  const path = noticePath(membership.schoolId, id);
  const detail = useResource<NotificationView>(path, onUnauthorized);
  const [refreshing, setRefreshing] = useState(0);
  useEffect(() => {
    if (detail.error && (detail.error.status === 403 || detail.error.status === 404)) props.onInvisible(detail.error);
  }, [detail.error, props.onInvisible]);
  function refresh() { detail.reload(); setRefreshing(value => value + 1); }
  function changed() { refresh(); onChanged(); }
  return <>
    <div className="no-print">
      <div className="detail-toolbar"><span className="eyebrow">通知详情 · 当前版本</span><div className="button-row"><button type="button" className="quiet" disabled={detail.loading || props.action.locked} onClick={refresh}>刷新详情</button>{detail.data?.status === 'published' && <button type="button" className="quiet" onClick={() => window.print()}>打印通知单（无需联网）</button>}</div></div>
      {detail.loading && <Loading text="正在读取通知…" />}
      {detail.error && <ErrorPanel error={detail.error} retry={refresh} />}
      {detail.data && <DetailContent key={`${detail.data.id}:${detail.data.version}:${refreshing}`} {...props} notice={detail.data} changed={changed} />}
    </div>
    {detail.data?.status === 'published' && <section className="print-only" aria-label="打印用通知单">
      <NoticePrintSummary notice={detail.data} schoolName={membership.schoolName} />
    </section>}
  </>;
}

function DetailContent(props: NoticesProps & { notice: NotificationView; changed: () => void }) {
  const { notice, membership, session, action, context, announce, changed, onUnauthorized } = props;
  const [mode, setMode] = useState<'view' | 'revise' | 'withdraw' | 'offline'>('view');
  const [previewOpen, setPreviewOpen] = useState(false);
  const reportField = useId();
  const [reportOpen, setReportOpen] = useState(false);
  const [reportReason, setReportReason] = useState('');
  const [report, setReport] = useState<ContentReportView | null>(() => cachedReport(session.user.id, notice.id));
  const [appealOpen, setAppealOpen] = useState(false);
  const [appealReason, setAppealReason] = useState('');
  const [appealError, setAppealError] = useState('');
  const withdrawHeading = useRef<HTMLHeadingElement>(null);
  const withdrawTitleId = useId();
  // 缓存里的是提交当时的状态，当前处理结果以服务端为准
  const reportDetail = useResource<ContentReportView>(report ? `${schoolPath(membership.schoolId)}/content-reports/${report.id}` : null, onUnauthorized);
  const [latestReport, setLatestReport] = useState<ContentReportView | null>(null);
  const currentReport = latestReport ?? reportDetail.data ?? report;
  const path = noticePath(membership.schoolId, notice.id);
  const preview = useResource<RecipientPreview>(previewOpen ? `${path}/preview` : null, onUnauthorized);
  const teacher = membership.capability === 'teacher';
  const published = notice.status === 'published';
  const reviewBlocked = notice.reviewerId !== null && notice.reviewStatus !== 'approved';
  const reviewBlockedReason = notice.reviewStatus === 'none' ? '尚未提交审核'
    : notice.reviewStatus === 'pending' ? '正在等待审核人处理' : '审核已被驳回';
  useEffect(() => { document.getElementById('notice-title')?.focus(); }, []);
  useEffect(() => { if (mode === 'withdraw') withdrawHeading.current?.focus(); }, [mode]);
  function update<T>(suffix: string, body: T, label: string, message: string) {
    action.run<NotificationView>({ path: `${path}/${suffix}`, body, csrf: session.csrfToken, label, onSuccess: () => { changed(); announce(message); } });
  }
  function submitReport() {
    action.run<ContentReportView>({ path: `${path}/report`, body: { reason: reportReason.trim() }, csrf: session.csrfToken, label: '提交举报', onSuccess: view => { setReport(view); rememberReport(session.user.id, notice.id, view); setReportOpen(false); setReportReason(''); announce('举报已提交，由本校教师核实处理。'); } });
  }
  function submitAppeal() {
    if (!currentReport) return;
    if (!appealReason.trim()) { setAppealError('申诉必须填写理由，不能只含空白。'); return; }
    setAppealError('');
    action.run<ContentReportView>({ path: `${schoolPath(membership.schoolId)}/content-reports/${encodeURIComponent(currentReport.id)}/appeal`, body: { expectedVersion: currentReport.version, note: appealReason.trim() }, csrf: session.csrfToken, label: '提交申诉', onSuccess: view => { setLatestReport(view); setAppealOpen(false); setAppealReason(''); announce('申诉已提交，等待教师复核决定；复核前该通知仍不对家长展示。'); } });
  }
  if (mode === 'revise') return <NoticeForm initial={notice} classes={context.classes} busy={action.locked} onCancel={() => setMode('view')} onSubmit={input => update('revise', { expectedVersion: notice.version, title: input.title, body: input.body, dueAt: input.dueAt }, '发布新版本', '新内容版本已发布。旧版本回执不计入当前版本，请重新确认。')} />;
  return <>
    <article className="notice-content"><div className="item-tags"><span className={`badge ${notice.status}`}>{statusNames[notice.status]}</span><span>{kindNames[notice.kind]}</span><span>内容版本 {notice.contentVersion}</span>{teacher && notice.hidden && <span className="badge withdrawn">已屏蔽（对家长不可见）</span>}</div>
      <h2 id="notice-title" tabIndex={-1}>{notice.title}</h2>
      <dl className="notice-meta"><div><dt>班级</dt><dd>{notice.className}</dd></div><div><dt>发布教师</dt><dd>{notice.authorName}</dd></div><div><dt>截止时间</dt><dd>{dateTime(notice.dueAt)}</dd></div><div><dt>最后更新</dt><dd>{dateTime(notice.updatedAt)}</dd></div></dl>
      <div className="notice-body"><RichTextView text={notice.body} /></div>
    </article>
    <NoticeAttachments {...props} notice={notice} />
    {teacher && notice.hidden && <p className="info-strip">该通知因举报成立暂停对家长展示：家长端列表与详情均不可见，教师仍可查看内容与回执；如有申诉，教师复核决定后另行恢复或继续隐藏。</p>}
    {notice.status === 'withdrawn' && <p className="info-strip">通知已撤回，不再接受回应；已发生的回执保留。</p>}
    {notice.status === 'published' && <section className="workflow-section" aria-labelledby="report-title"><span className="eyebrow">内容举报</span><h3 id="report-title">认为内容不当时，可以提交举报</h3>
      {report ? <div className="success-strip"><strong>已提交内容举报</strong><p>提交时状态：{reportStatusNames[report.status]}；同一通知只能提交一次。最终结论以教师书面核实为准。</p>
        {currentReport && currentReport.status !== report.status && <p>最新进展：{reportStatusNames[currentReport.status]}{currentReport.handledByName ? `（${currentReport.handledByName}）` : ''}。{currentReport.status === 'upheld' ? '该通知已对家长隐藏，教师仍可查看内容。' : currentReport.status === 'appealed' ? '等待教师二审，复核前该通知仍对家长隐藏。' : currentReport.status === 'dismissed' ? '驳回或二审驳回均书面留痕，通知原文未修改。' : ''}</p>}
        {currentReport?.upholdNote && <p>成立说明：{currentReport.upholdNote}</p>}
        {currentReport?.handleNote && <p>驳回说明：{currentReport.handleNote}</p>}
        {currentReport?.appealNote && <p>申诉说明：{currentReport.appealNote}</p>}
        {currentReport?.canAppeal && (appealOpen
          ? <form onSubmit={event => { event.preventDefault(); submitAppeal(); }}><fieldset disabled={action.busy}><label htmlFor={`${reportField}-appeal`}>申诉理由</label><textarea id={`${reportField}-appeal`} required rows={3} maxLength={500} value={appealReason} onChange={event => { setAppealReason(event.target.value); setAppealError(''); }} placeholder="说明申请复核的理由" />{appealError && <p role="alert" className="form-error">{appealError}</p>}<p>申诉只有一次；教师复核前该通知仍不对家长展示。驳回或维持决定都会留痕，不修改通知原文。</p><div className="button-row"><button type="submit">提交申诉</button><button type="button" className="secondary" onClick={() => setAppealOpen(false)}>取消申诉</button></div></fieldset></form>
          : <><p>对成立结果可申诉一次；复核前该通知仍不对家长展示。</p><button type="button" className="secondary" disabled={action.locked} onClick={() => setAppealOpen(true)}>提出申诉</button></>)}
      </div>
        : reportOpen ? <form onSubmit={event => { event.preventDefault(); submitReport(); }}><fieldset disabled={action.busy}><label htmlFor={`${reportField}-reason`}>举报理由</label><textarea id={`${reportField}-reason`} required rows={3} maxLength={500} value={reportReason} onChange={event => setReportReason(event.target.value)} placeholder="说明你认为不当之处，请勿填写真实姓名、联系方式等敏感信息" /><div className="button-row"><button type="submit">提交举报</button><button type="button" className="secondary" onClick={() => setReportOpen(false)}>取消举报</button></div></fieldset></form>
        : <><p>举报须附 1-500 字理由；同一通知只能提交一次，处理由本校教师附书面说明并留痕。成立举报会隐藏该通知对家长的展示，驳回与维持决定都不修改通知原文。</p><button type="button" className="secondary" disabled={action.locked} onClick={() => setReportOpen(true)}>举报此通知</button></>}
    </section>}
    {teacher && <NoticeReviewSection {...props} notice={notice} changed={changed} />}
    {teacher && notice.status === 'draft' && <section className="workflow-section" aria-labelledby="publish-title"><span className="eyebrow">发布前核对</span><h3 id="publish-title">检查接收范围</h3><p>按当前授权班级和有效监护关系计算接收人，发布时会再次校验。</p><button type="button" className="secondary" disabled={action.locked || preview.loading} onClick={() => { if (previewOpen) preview.reload(); else setPreviewOpen(true); }}>预览接收范围</button>
      {preview.loading && <Loading text="正在计算实际学生和接收人数…" />}{preview.error && <ErrorPanel error={preview.error} retry={preview.reload} />}
      {preview.data && <form className="publish-preview" onSubmit={event => { event.preventDefault(); update('publish', { expectedVersion: notice.version }, '发布通知', '通知已发布。'); }}><dl className="preview-stats"><div><dt>实际学生</dt><dd>{preview.data.students}<small>人</small></dd></div><div><dt>实际接收人</dt><dd>{preview.data.recipients}<small>人</small></dd></div><div><dt>站内消息</dt><dd>{preview.data.simulatedMessages}<small>条</small></dd></div></dl><fieldset disabled={action.locked}><label className="check-label"><input type="checkbox" required />我已核对通知内容与接收范围，确认发布。</label><button type="submit" disabled={reviewBlocked}>确认发布</button>{reviewBlocked && <p className="info-strip" role="status">这则通知已指定审核人，当前{reviewBlockedReason}；审核通过后才能发布。</p>}</fieldset></form>}
    </section>}
    {teacher && notice.status !== 'draft' && <ReceiptTable notice={notice} />}
    {teacher && published && <section className="workflow-section"><h3>后续操作</h3><p>重大内容修改将产生新版本，接收人需要重新确认。</p><div className="button-row"><button type="button" className="secondary" disabled={action.locked} onClick={() => setMode('revise')}>修改重大内容</button><button type="button" className="secondary" disabled={action.locked || !notice.recipients.length} onClick={() => setMode('offline')}>登记电话或纸面回执</button><button type="button" className="danger-quiet" disabled={action.locked} onClick={() => setMode('withdraw')}>撤回通知</button></div>
      {mode === 'offline' && <OfflineReceipt {...props} onCancel={() => setMode('view')} />}
      {mode === 'withdraw' && <form className="confirmation" aria-labelledby={withdrawTitleId} onSubmit={event => { event.preventDefault(); update('withdraw', { expectedVersion: notice.version }, '撤回通知', '通知已撤回，监护人列表不再显示；历史回执保留，已读内容无法追回。'); }}><h3 ref={withdrawHeading} tabIndex={-1} id={withdrawTitleId}>确认撤回这则通知？</h3><p>撤回后停止后续回应，保留历史回执。撤回不等于删除，也不能追回已读内容。</p><fieldset disabled={action.busy}><label className="check-label"><input type="checkbox" required />我已了解影响，确认撤回。</label><div className="button-row"><button type="submit" className="danger">确认撤回</button><button type="button" className="secondary" onClick={() => setMode('view')}>取消撤回</button></div></fieldset></form>}
    </section>}
    {!teacher && published && <GuardianResponses {...props} />}
    {(teacher || published) && <NoticeDiscussion {...props} notice={notice} />}
  </>;
}

function NoticeReviewSection(props: NoticesProps & { notice: NotificationView; changed: () => void }) {
  const { notice, membership, session, action, announce, changed, onUnauthorized } = props;
  const teacher = membership.capability === 'teacher';
  const draft = notice.status === 'draft';
  const headingId = useId();
  const field = useId();
  const roster = useResource<SchoolTeacherRoster>(teacher && draft ? `${schoolPath(membership.schoolId)}/school-teachers` : null, onUnauthorized);
  const [reviewerChoice, setReviewerChoice] = useState('');
  const [note, setNote] = useState('');
  const [formError, setFormError] = useState('');
  if (!teacher || (!draft && notice.reviewerId === null)) return null;
  const path = noticePath(membership.schoolId, notice.id);
  const isAuthor = notice.authorName === session.user.displayName;
  const status = reviewStatusNames[notice.reviewStatus];
  const reviewerName = notice.reviewerName ?? '尚未指定审核人';

  function assign(reviewerId: string | null) {
    const chosen = reviewerId === null ? null : roster.data?.items.find(item => item.id === reviewerId)?.displayName ?? '所选教师';
    setFormError('');
    action.run<NotificationView>({
      path: `${path}/reviewer`, body: { expectedVersion: notice.version, reviewerId },
      csrf: session.csrfToken, label: reviewerId ? '分配审核人' : '取消审核人',
      onSuccess: () => {
        setReviewerChoice('');
        changed();
        announce(chosen ? `已指定 ${chosen} 复核这则通知；审核通过前不能发布。` : '已取消审核人，这则通知将按原有流程发布。');
      },
    });
  }
  function submit() {
    action.run<NotificationView>({ path: `${path}/review-submit`, body: { expectedVersion: notice.version },
      csrf: session.csrfToken, label: '提交审核',
      onSuccess: () => { changed(); announce('已提交审核；审核通过前不能发布。'); } });
  }
  function decide(approve: boolean) {
    const trimmed = note.trim();
    if (!approve && !trimmed) { setFormError('驳回时必须填写审核说明，1-500 字。'); return; }
    setFormError('');
    action.run<NotificationView>({
      path: `${path}/review-decision`,
      body: approve ? { expectedVersion: notice.version, approve: true, ...(trimmed ? { note: trimmed } : {}) }
        : { expectedVersion: notice.version, approve: false, note: trimmed },
      csrf: session.csrfToken, label: approve ? '确认审核通过' : '确认驳回',
      onSuccess: () => { setNote(''); changed(); announce(approve ? '审核已通过，现在可以发布。' : '已驳回并留下说明；作者可重新提交审核。'); },
    });
  }

  return <section className="workflow-section" aria-labelledby={headingId}>
    <span className="eyebrow">发布前审核</span>
    <h3 id={headingId}>审核人复核</h3>
    <p className="info-strip">指定审核人后，草稿需经审核通过才能发布。审核人须为同班教师、年级负责人或学校管理员；审核只针对首次发布，发布后的重大修改按原有流程处理。</p>
    <p>当前审核人：<strong>{reviewerName}</strong>；审核状态：<strong>{status}</strong>{notice.reviewedByName ? `；处理人 ${notice.reviewedByName}` : ''}{notice.reviewedAt ? ` · ${dateTime(notice.reviewedAt)}` : ''}</p>
    {notice.reviewNote && <p className="info-strip">{notice.reviewStatus === 'rejected' ? '驳回说明' : '审核说明'}：{notice.reviewNote}</p>}
    {!draft && <p className="info-strip">这则通知已{statusNames[notice.status]}，审核结果不再变更。</p>}
    {draft && isAuthor && roster.error && <ErrorPanel error={roster.error} retry={roster.reload} />}
    {draft && isAuthor && <form onSubmit={event => { event.preventDefault(); if (!reviewerChoice) { setFormError('请先选择审核人。'); return; } assign(reviewerChoice); }}>
      <fieldset disabled={action.locked || roster.loading}>
        <label htmlFor={`${field}-reviewer`}>{notice.reviewerId ? '更换审核人' : '选择审核人'}</label>
        <select id={`${field}-reviewer`} value={reviewerChoice} onChange={event => { setReviewerChoice(event.target.value); setFormError(''); }}>
          <option value="">请选择教师</option>
          {roster.data?.items.map(item => <option key={item.id} value={item.id}>{item.displayName}</option>)}
        </select>
        {roster.loading && <small className="field-help">正在读取教师目录…</small>}
        {!roster.loading && !roster.error && !roster.data?.items.length && <small className="field-help">教师目录暂无可选人员。</small>}
        {formError && <p role="alert" className="form-error">{formError}</p>}
        <div className="button-row"><button type="submit" disabled={!reviewerChoice || action.locked}>分配审核人</button>{notice.reviewerId && <button type="button" className="secondary" disabled={action.locked} onClick={() => assign(null)}>取消审核人</button>}</div>
        <small className="field-help">从本校教师目录选择；只有同一班级的现任教师、年级负责人或学校管理员能处理这则草稿。</small>
      </fieldset>
    </form>}
    {draft && isAuthor && notice.canSubmitReview && <div className="button-row"><button type="button" disabled={action.locked} onClick={submit}>提交审核</button><small className="field-help">提交后由审核人通过或驳回；审核通过后才能发布。</small></div>}
    {draft && notice.canDecideReview && <form onSubmit={event => { event.preventDefault(); }}>
      <fieldset disabled={action.locked}>
        <label htmlFor={`${field}-note`}>审核说明（驳回时必填，1-500 字）</label>
        <textarea id={`${field}-note`} rows={3} maxLength={500} value={note} onChange={event => { setNote(event.target.value); setFormError(''); }} placeholder="通过时可留空；驳回时请说明需要修改的地方" />
        <div className="discussion-meta"><small>{note.trim().length}/500 字</small></div>
        {formError && <p role="alert" className="form-error">{formError}</p>}
        <div className="button-row"><button type="button" disabled={action.locked} onClick={() => decide(true)}>审核通过</button><button type="button" className="danger-quiet" disabled={action.locked} onClick={() => decide(false)}>驳回</button></div>
        <small className="field-help">审核只针对首次发布；通过或驳回都会留痕，作者可重新提交被驳回的草稿。</small>
      </fieldset>
    </form>}
    {draft && !isAuthor && !notice.canDecideReview && <p className="info-strip">这则草稿由{notice.authorName}发起；审核操作仅对作者和当前审核人开放。</p>}
  </section>;
}

const attachmentMimeByExtension: Record<string, string> = {
  pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', txt: 'text/plain',
};
function attachmentMime(file: File): string {
  if (file.type) return file.type;
  return attachmentMimeByExtension[file.name.split('.').pop()?.toLowerCase() ?? ''] ?? '';
}
function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

function NoticeAttachments(props: NoticesProps & { notice: NotificationView }) {
  const { notice, membership, session, action, announce, onUnauthorized } = props;
  const endpoint = `${noticePath(membership.schoolId, notice.id)}/attachments`;
  const attachments = useResource<AttachmentList>(endpoint, onUnauthorized);
  const teacher = membership.capability === 'teacher';
  const canUpload = teacher && notice.status === 'draft';
  const headingId = useId();
  const field = useId();
  const fileInput = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState('');
  const maxMegabytes = attachmentPolicy.maxBytes / (1024 * 1024);
  const count = attachments.data?.items.length ?? 0;

  function resetFileInput() {
    if (fileInput.current) fileInput.current.value = '';
  }
  function choose(selected: File | null) {
    setUploadError('');
    if (!selected) { setFile(null); return; }
    if (!selected.size || selected.size > attachmentPolicy.maxBytes) {
      setFile(null);
      resetFileInput();
      setUploadError(`附件必须大于 0 字节且不超过 ${maxMegabytes}MB。`);
      return;
    }
    if (selected.name.length > 200 || /[\\/\u0000-\u001f]/.test(selected.name)) {
      setFile(null);
      resetFileInput();
      setUploadError('文件名无效：不超过 200 字，且不能包含路径或控制字符。');
      return;
    }
    if (!attachmentPolicy.mimeTypes.some(item => item === attachmentMime(selected))) {
      setFile(null);
      resetFileInput();
      setUploadError('仅支持 PDF、PNG、JPEG 或纯文本文件。');
      return;
    }
    setFile(selected);
  }
  async function upload() {
    if (!file || uploading) return;
    const mimeType = attachmentMime(file);
    if (!file.size || file.size > attachmentPolicy.maxBytes
      || !attachmentPolicy.mimeTypes.some(item => item === mimeType)) {
      setUploadError(`请选择 ${maxMegabytes}MB 以内的 PDF、PNG、JPEG 或纯文本文件。`);
      return;
    }
    setUploading(true);
    setUploadError('');
    try {
      await uploadFile<unknown>(endpoint, file, { csrf: session.csrfToken, filename: file.name, mimeType });
      setFile(null);
      resetFileInput();
      attachments.reload();
      announce('附件已上传。发布通知后，当前接收人可以下载；发布后附件不可替换或删除。');
    } catch (cause) {
      const failure = asError(cause);
      if (failure.status === 401) { onUnauthorized(); return; }
      setUploadError(failure.status === 409
        ? '通知已发布或附件数量已达上限，不能继续上传。'
        : failure.message);
    } finally {
      setUploading(false);
    }
  }

  return <section className="workflow-section" aria-labelledby={headingId}>
    <span className="eyebrow">通知附件</span>
    <h3 id={headingId}>附件</h3>
    <p className="info-strip">附件只在草稿阶段由该班教师上传；发布后不可替换或删除。单个附件不超过 {maxMegabytes}MB，每条通知最多 {attachmentPolicy.maxPerNotice} 个；仅通知当前接收人和任教教师可以下载。</p>
    {attachments.loading && <Loading text="正在读取附件…" />}
    {attachments.error && <ErrorPanel error={attachments.error} retry={attachments.reload} />}
    {attachments.data && !count && <p className="empty-state compact">{canUpload ? '还没有附件。可以在此添加发布前材料。' : '这则通知没有附件。'}</p>}
    {!!count && <ul className="attachment-list" aria-label="通知附件列表">
      {attachments.data!.items.map(item => <li key={item.id}>
        <div><strong>{item.filename}</strong><small>{formatFileSize(item.sizeBytes)} · 上传人 {item.uploadedByName} · {dateTime(item.createdAt)}</small></div>
        <a href={`/v1${endpoint}/${encodeURIComponent(item.id)}/download`} download={item.filename}>下载</a>
      </li>)}
    </ul>}
    {canUpload && <form className="attachment-form" onSubmit={event => { event.preventDefault(); void upload(); }}>
      <fieldset disabled={uploading || action.locked}>
        <label htmlFor={`${field}-file`}>选择附件（PDF、PNG、JPEG 或 TXT，单个不超过 {maxMegabytes}MB）</label>
        <input ref={fileInput} id={`${field}-file`} type="file" accept={attachmentPolicy.mimeTypes.join(',')} onChange={event => choose(event.target.files?.[0] ?? null)} />
        {file && <small className="field-help">已选择 {file.name}（{formatFileSize(file.size)}）</small>}
        {uploadError && <p role="alert" className="form-error">{uploadError}</p>}
        <div className="button-row"><button type="submit" disabled={!file || uploading || action.locked}>{uploading ? '正在上传…' : '上传附件'}</button></div>
        <small className="field-help">当前已有 {count}/{attachmentPolicy.maxPerNotice} 个附件；发布后不可替换或删除。</small>
      </fieldset>
    </form>}
    {!canUpload && teacher && notice.status !== 'draft' && <p className="info-strip">通知已发布或撤回，附件已锁定，不能再上传、替换或删除。</p>}
  </section>;
}

const discussionPageSize = 20;
const discussionMaxLoaded = 100;

function NoticeDiscussion({ notice, membership, session, action, announce, onUnauthorized }: NoticesProps & { notice: NotificationView }) {
  const endpoint = `${noticePath(membership.schoolId, notice.id)}/discussion`;
  const teacher = membership.capability === 'teacher';
  const published = notice.status === 'published';
  const field = useId();
  const alive = useRef(true);
  const moreController = useRef<AbortController | null>(null);
  const [text, setText] = useState('');
  const [items, setItems] = useState<DiscussionMessage[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [locked, setLocked] = useState(false);
  const [canLock, setCanLock] = useState(false);
  const [notificationVersion, setNotificationVersion] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<RequestError | null>(null);
  const [revision, setRevision] = useState(0);
  useEffect(() => { alive.current = true; return () => { alive.current = false; moreController.current?.abort(); }; }, []);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    request<DiscussionThread>(`${endpoint}?limit=${discussionPageSize}`, { signal: controller.signal }).then(data => {
      if (controller.signal.aborted) return;
      setItems(data.items);
      setNextCursor(data.nextCursor);
      setLocked(data.locked);
      setCanLock(data.canLock);
      setNotificationVersion(data.notificationVersion);
      setLoading(false);
    }).catch(cause => {
      if (controller.signal.aborted) return;
      const failure = asError(cause);
      setError(failure);
      setLoading(false);
      if (failure.status === 401) onUnauthorized();
    });
    return () => controller.abort();
  }, [endpoint, revision, onUnauthorized]);
  async function loadMore() {
    if (!nextCursor || loadingMore) return;
    moreController.current?.abort();
    const ticket = new AbortController();
    moreController.current = ticket;
    setLoadingMore(true);
    setError(null);
    try {
      const data = await request<DiscussionThread>(`${endpoint}?limit=${discussionPageSize}&cursor=${encodeURIComponent(nextCursor)}`, { signal: ticket.signal });
      if (!alive.current || ticket.signal.aborted) return;
      const merged = [...items, ...data.items.filter(item => !items.some(existing => existing.id === item.id))]
        .sort((left, right) => Date.parse(left.createdAt) - Date.parse(right.createdAt) || left.id.localeCompare(right.id));
      setItems(merged.slice(0, discussionMaxLoaded));
      setNextCursor(merged.length >= discussionMaxLoaded ? null : data.nextCursor);
    } catch (cause) {
      if (!alive.current || ticket.signal.aborted) return;
      const failure = asError(cause);
      setError(failure);
      if (failure.status === 401) onUnauthorized();
    } finally {
      if (alive.current && !ticket.signal.aborted) setLoadingMore(false);
    }
  }
  function submit() {
    if (richTextTextLength(text) < 1) return;
    action.run<DiscussionMessage>({ path: endpoint, body: { text }, csrf: session.csrfToken, label: '发送讨论留言', onSuccess: posted => {
      setText('');
      // 本地追加刚发的一条，不要改 revision 把已加载的历史丢掉
      setItems(current => current.some(item => item.id === posted.id) ? current : [...current, posted].slice(0, discussionMaxLoaded));
      setNextCursor(current => items.length + 1 >= discussionMaxLoaded ? null : current);
      announce('讨论留言已记录。');
    } });
  }
  function toggleLock() {
    if (notificationVersion === null) return;
    action.run<DiscussionLockResult>({
      path: `${endpoint}-lock`,
      body: { expectedVersion: notificationVersion, locked: !locked },
      csrf: session.csrfToken,
      label: locked ? '开启讨论' : '关闭讨论',
      onSuccess: result => {
        // 重新拉一次，让锁状态和版本号一起更新
        setRevision(value => value + 1);
        announce(result.locked ? '讨论已关闭，已有记录保留。' : '讨论已开启。');
      },
    });
  }
  return <section className="workflow-section" aria-label="讨论记录">
    <span className="eyebrow">事项讨论</span>
    <h3>围绕这则通知的讨论</h3>
    <p className="info-strip">讨论只作记录，不构成事实认定、承诺或审批结果。需要正式处理的事项，以教师书面答复为准。</p>
    {!published && <p className="info-strip">{teacher ? '这则通知还没有发布（或已经撤回），讨论只保留历史记录，暂不接受新留言。' : '这则通知当前不接受讨论。'}</p>}
    {published && locked && <p className="info-strip">讨论已关闭，已有记录保留；只有该班教师可以重新开启。</p>}
    {teacher && canLock && published && !loading && !error && <div className="button-row">
      <button type="button" className="secondary" disabled={action.locked || notificationVersion === null} onClick={toggleLock}>{locked ? '开启讨论' : '关闭讨论'}</button>
    </div>}
    {loading && <Loading text="正在读取讨论记录…" />}
    {error && <ErrorPanel error={error} retry={() => setRevision(value => value + 1)} />}
    {!loading && !error && !items.length && <p className="empty-state compact">{published ? '还没有讨论。第一条留言会显示在这里。' : '还没有讨论记录。'}</p>}
    {!!items.length && <ol className="discussion-thread" aria-label="讨论留言，按时间先后排列">
      {items.map(item => <li className="discussion-item" key={item.id}><header><strong>{item.authorName}</strong><time dateTime={item.createdAt}>{dateTime(item.createdAt)}</time></header><RichTextView text={item.text} /></li>)}
    </ol>}
    {!!items.length && <div className="discussion-more"><small>已加载 {items.length} 条，按时间先后排列。</small>{nextCursor && <button type="button" className="secondary" disabled={loadingMore || action.locked} onClick={() => void loadMore()}>{loadingMore ? '正在加载…' : '加载更多记录'}</button>}</div>}
    {!nextCursor && items.length >= discussionMaxLoaded && <small className="field-help">已达到 {discussionMaxLoaded} 条的显示上限，更晚的记录没有加载，不代表不存在。</small>}
    {published && !locked && <form className="discussion-form" onSubmit={event => { event.preventDefault(); submit(); }}>
      <fieldset disabled={action.locked || loading}>
        <label htmlFor={`${field}-text`}>讨论留言（1-2000 字）</label>
        <RichTextEditor id={`${field}-text`} label="讨论留言（1-2000 字）" required rows={4} maxLength={2000} value={text} onChange={setText} placeholder="写下与这则通知相关的讨论；请勿填写真实姓名、联系方式等敏感信息" />
        <div className="discussion-meta"><small>{richTextTextLength(text)}/2000 字</small><small>留言发布后不能编辑或删除。</small></div>
        <div className="button-row"><button type="submit" disabled={action.locked || loading || richTextTextLength(text) < 1}>发送讨论留言</button></div>
      </fieldset>
    </form>}
  </section>;
}
