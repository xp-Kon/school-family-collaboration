export type PrivacyRequestType = 'access' | 'correction' | 'deletion';
export type PrivacyRequestStatus = 'received' | 'in_review' | 'needs_verification' | 'fulfilled' | 'rejected';
export type PrivacyItemKind = 'online_data' | 'derived_and_cache' | 'ai_derived' | 'backup_measures';
export type PrivacyItemState = 'pending' | 'done' | 'retained';

/** 清单项全部完成或附合法依据保留后，才可以标为已履行 */
export interface PrivacyRequestView {
  id: string;
  schoolId: string;
  requesterId: string;
  requesterName: string;
  studentId: string;
  studentName: string;
  type: PrivacyRequestType;
  status: PrivacyRequestStatus;
  details: string;
  handledByName: string | null;
  handledAt: string | null;
  reviewNote: string | null;
  outcomeReason: string | null;
  remedyChannel: string | null;
  createdAt: string;
  version: number;
  items: PrivacyItemView[];
  canProcess: boolean;
}

export interface PrivacyItemView {
  id: string;
  kind: PrivacyItemKind;
  state: PrivacyItemState;
  basis: string | null;
}

export interface PrivacyRequestList {
  items: PrivacyRequestView[];
  nextCursor: string | null;
}

export interface PrivacyItemInput {
  expectedVersion: number;
  kind: PrivacyItemKind;
  state: Exclude<PrivacyItemState, 'pending'>;
  basis?: string;
}

export interface PrivacyRejectInput {
  expectedVersion: number;
  reason: string;
  remedy: string;
}

export interface PrivacyVerificationInput {
  expectedVersion: number;
  note: string;
}

export const privacyItemKindLabels: Record<PrivacyItemKind, string> = {
  online_data: '在线业务数据',
  derived_and_cache: '派生视图、索引、缓存与导出',
  ai_derived: 'AI 派生记录',
  backup_measures: '备份恢复后的再处理措施',
};

export const privacyStatusLabels: Record<PrivacyRequestStatus, string> = {
  received: '已受理',
  in_review: '处理中',
  needs_verification: '需事实核实',
  fulfilled: '已办结',
  rejected: '已拒绝',
};

export const privacyRightsPolicy = {
  version: 'synthetic-privacy-rights-v1',
  synthetic: true,
  timezone: 'Asia/Shanghai',
  maxDetailsLength: 2000,
  maxNoteLength: 1000,
  maxReasonLength: 1000,
  maxRemedyLength: 200,
  maxBasisLength: 500,
  itemKinds: [
    { kind: 'online_data', label: '在线业务数据' },
    { kind: 'derived_and_cache', label: '派生视图、索引、缓存与导出' },
    { kind: 'ai_derived', label: 'AI 派生记录' },
    { kind: 'backup_measures', label: '备份恢复后的再处理措施' },
  ],
  notice: '处理清单逐项记录“已完成”或“依法保留”并附依据后才能办结；拒绝需附理由与救济渠道。',
} as const;

export const privacyRightsEvents = [
  'privacy.review_started', 'privacy.verification_required', 'privacy.item_recorded',
  'privacy.fulfilled', 'privacy.rejected',
] as const;

export const privacyRightsApi = {
  requests: 'GET /v1/schools/:schoolId/privacy-requests',
  request: 'GET /v1/schools/:schoolId/privacy-requests/:id',
  review: 'POST /v1/schools/:schoolId/privacy-requests/:id/review',
  verification: 'POST /v1/schools/:schoolId/privacy-requests/:id/verification',
  items: 'POST /v1/schools/:schoolId/privacy-requests/:id/items',
  fulfill: 'POST /v1/schools/:schoolId/privacy-requests/:id/fulfill',
  reject: 'POST /v1/schools/:schoolId/privacy-requests/:id/reject',
} as const;
