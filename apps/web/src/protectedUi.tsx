import { useState } from 'react';
import { protectedPolicyCopy } from '../../../packages/contracts/src/protected';
import type { ProtectedCaseView, ProtectedEntryKind } from '../../../packages/contracts/src/protected';
import type { RequestError } from './api';
import type { ProtectedAction } from './protectedApi';

export const protectedSchoolPath = (schoolId: string) => `/schools/${encodeURIComponent(schoolId)}`;
export const protectedCasePath = (schoolId: string, id: string) => `${protectedSchoolPath(schoolId)}/cases/${encodeURIComponent(id)}`;
export const caseStatusNames: Record<ProtectedCaseView['status'], string> = {
  waiting: '待接收', received: '已明确接收', in_progress: '人工处理中', review_pending: '待复核', closed: '已结案', appealed: '已申诉，待人工处理',
};
export const nextActionNames: Record<ProtectedCaseView['nextAction'], string> = {
  await_staff: '等待人员接收', review_statement: '人工阅读陈述', follow_up: '人工跟进', review_outcome: '复核结果', consider_appeal: '人工审阅申诉', closed: '结案',
};
export const staffingNames: Record<ProtectedCaseView['staffing'], string> = {
  waiting: '待接收', assigned: '已分配求助处理人（不代表已处理）', unavailable: '无人接收 / 当前无可用人员',
};
export const entryKindNames: Record<ProtectedEntryKind, string> = {
  statement: '本人陈述', observation: '观察记录', protection_action: '保护行动', referral: '转介记录', receipt: '接收凭据', review: '复核记录', decision: '决定记录', response: '给提交人的回应', appeal: '申诉说明',
};

export function ProtectedBoundary() {
  return <aside className="stage-note"><strong>保密求助 · 隐私边界</strong><p>这里的求助只有经授权的保护老师能看到，普通老师和管理人员看不到正文。预约、信息权利申请等日常功能在普通工作台里办理。</p><p>这是保密求助，但不是完全匿名，也不承诺绝对保密。正文里自己写的姓名、地点或经历也可能认出身份。请勿填写真实个人信息；如有紧急危险，请直接联系身边可信赖的成年人或拨打紧急电话。</p></aside>;
}

export function EmergencyGuidance() {
  return <p className="info-strip">若有即时危险，请优先联系可信成年人及当地紧急渠道，不要等待平台接收或回应。本服务非全天值守，不保证有人即时处理。</p>;
}

export function PolicyNotice() {
  return <section className="panel protected-policy" aria-label="求助告知与服务边界">
    <h2>提交前，请先了解</h2>
    <h3>保密边界</h3><p className="protected-text">{protectedPolicyCopy.confidentialityNotice}</p>
    <h3>服务可用性</h3><p className="protected-text">{protectedPolicyCopy.availabilityNotice}</p>
    <h3>即时危险指引</h3><p className="protected-text">{protectedPolicyCopy.emergencyGuidance}</p>
    <p className="fine-print">请勿填写真实姓名、联系方式或其他可识别信息；不保证绝对保密。</p>
  </section>;
}

// 403/404 同一句话，不暴露是否存在
export function ProtectedError({ error, retry }: { error: RequestError; retry?: () => void }) {
  return <div role="alert" className="error-panel">
    <strong>{error.status === 409 ? '版本或请求冲突' : error.status === 401 ? '登录状态已失效' : error.status === 403 || error.status === 404 ? '内容不可访问或授权已变化' : '保密求助服务暂未完成请求'}</strong>
    <p>{error.message}</p>
    {error.status === 409 && <p>不会自动重试。请刷新当前授权与版本，再重新填写并由本人确认。</p>}
    {retry && <button type="button" className="secondary" onClick={retry}>重新读取当前授权</button>}
  </div>;
}

export function ProtectedFeedback({ action, refresh }: { action: ProtectedAction; refresh?: () => void }) {
  const [confirmed, setConfirmed] = useState(false);
  return <div aria-live="polite" className="action-feedback">
    {action.busy && <p role="status" className="info-strip">正在{action.label}，请勿重复提交…</p>}
    {action.error && <>
      <ProtectedError error={action.error} />
      {action.locked && (action.uncertain ? <form onSubmit={event => { event.preventDefault(); if (confirmed) { setConfirmed(false); action.retry(); } }}>
        <p>写入结果不确定。已锁定原请求及新提交；不会自动生成新请求。重试会沿用同一请求、正文和版本，不会新建。</p>
        <label className="check-label"><input type="checkbox" required checked={confirmed} onChange={event => setConfirmed(event.target.checked)} />我明确确认以原请求重试，不重新填写或重复申请。</label>
        <button type="submit" disabled={!confirmed}>以原请求重试</button>
      </form> : refresh ? <button type="button" className="secondary" onClick={() => { setConfirmed(false); if (action.clearKnownFailure()) refresh(); }}>清除失败并刷新授权，重新确认</button> : <p>不会自动重试。请重新确认登录状态后再操作。</p>)}
    </>}
  </div>;
}
