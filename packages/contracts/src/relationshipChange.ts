export type RelationshipChangeType = 'class_transfer' | 'substitute_end' | 'guardianship_change' | 'teacher_departure';
export type RelationshipChangeStatus = 'pending' | 'effective' | 'cancelled';
export type HandoverStatus = 'none' | 'blocked' | 'assigned' | 'completed';

/** 带上目标行版本，预览后有人改过就在提交时报 409 */
export interface RelationshipChangeInput {
  changeType: RelationshipChangeType;
  expectedVersion: number;
  effectiveAt: string;
  basis: string;
  subjectMemberId?: string;
  studentId?: string;
  sourceClassId?: string;
  targetClassId?: string;
  handoverMemberId?: string;
}

export interface AffectedClassScope {
  classId: string;
  className: string;
  publishedNotices: number;
  openWorkItems: number;
}

export interface PreviewScopeCount {
  label: string;
  count: number;
}

export interface RelationshipChangePreview {
  changeType: RelationshipChangeType;
  subjectMemberId: string | null;
  studentId: string | null;
  studentName: string | null;
  affectedClasses: AffectedClassScope[];
  subjectOpenWorkItems: { id: string; title: string; nextAction: string; dueAt: string | null }[];
  participationScope: PreviewScopeCount[];
  /** 预览时读到的底层关系版本 */
  targetVersion: number;
  restrictedContentIncluded: false;
  note: string;
}

export interface RelationshipChangeView {
  id: string;
  schoolId: string;
  changeType: RelationshipChangeType;
  status: RelationshipChangeStatus;
  handoverStatus: HandoverStatus;
  subjectMemberId: string | null;
  subjectMemberName: string | null;
  studentId: string | null;
  studentName: string | null;
  sourceClassId: string | null;
  sourceClassName: string | null;
  targetClassId: string | null;
  targetClassName: string | null;
  basis: string;
  effectiveAt: string;
  handoverMemberId: string | null;
  handoverMemberName: string | null;
  handoverCompletedAt: string | null;
  handoverNote: string | null;
  transferredItems: number;
  createdBy: string;
  createdByName: string;
  createdAt: string;
  appliedAt: string | null;
  version: number;
  canApply: boolean;
  canCancel: boolean;
  canAssignHandover: boolean;
  canCompleteHandover: boolean;
}

export interface RelationshipChangeList {
  items: RelationshipChangeView[];
  nextCursor: string | null;
}

export type WorkItemKind = 'general' | 'attendance' | 'leave' | 'appointment' | 'support' | 'notice' | 'relationship' | 'privacy' | 'aid' | 'other';
export type WorkItemVisibility = 'class_staff' | 'owner_only';

export const workItemKindLabels: Record<WorkItemKind, string> = {
  general: '一般事项', attendance: '考勤跟进', leave: '请假跟进', appointment: '预约行动', support: '支持计划',
  notice: '通知相关', relationship: '关系变更', privacy: '隐私申请', aid: '资助申请', other: '其他',
};
export const workItemVisibilityLabels: Record<WorkItemVisibility, string> = {
  class_staff: '本班教师可见', owner_only: '仅负责人与本登记人',
};

export interface WorkItemParticipant {
  memberId: string;
  displayName: string;
}

export interface WorkItemLinks {
  noticeId: string | null;
  leaveRequestId: string | null;
  appointmentId: string | null;
  supportPlanId: string | null;
}

export interface WorkItemInput {
  title: string;
  classId: string;
  nextAction: string;
  dueAt?: string;
  studentId?: string;
  kind?: WorkItemKind;
  visibility?: WorkItemVisibility;
  ruleVersion?: string;
  evidenceRef?: string;
  participantIds?: string[];
  noticeId?: string | null;
  leaveRequestId?: string | null;
  appointmentId?: string | null;
  supportPlanId?: string | null;
}

/** 只有负责教师或登记教师可改；未传的字段保持原值，dueAt 传 null 表示清除期限 */
export interface WorkItemUpdateInput {
  expectedVersion: number;
  title?: string;
  nextAction?: string;
  dueAt?: string | null;
  kind?: WorkItemKind;
  visibility?: WorkItemVisibility;
  ruleVersion?: string;
  evidenceRef?: string | null;
  participantIds?: string[];
  noticeId?: string | null;
  leaveRequestId?: string | null;
  appointmentId?: string | null;
  supportPlanId?: string | null;
}

/** 关闭只把事项移出待办列表，行和审计记录都保留 */
export interface WorkItemCloseInput {
  expectedVersion: number;
}

export interface WorkItemView {
  id: string;
  schoolId: string;
  title: string;
  ownerId: string;
  ownerName: string;
  studentId: string | null;
  studentName: string | null;
  classId: string;
  className: string;
  state: 'open' | 'closed';
  nextAction: string;
  dueAt: string | null;
  kind: WorkItemKind;
  visibility: WorkItemVisibility;
  ruleVersion: string;
  evidenceRef: string | null;
  participants: WorkItemParticipant[];
  links: WorkItemLinks;
  version: number;
  createdBy: string;
  createdAt: string;
  /** 只有当前有效且本人负责或登记的教师为 true */
  canManage: boolean;
}

export interface WorkItemList {
  items: WorkItemView[];
  nextCursor: string | null;
}

export interface RelationshipChangePolicyView {
  version: string;
  synthetic: true;
  timezone: 'Asia/Shanghai';
  maxBasisLength: number;
  maxTitleLength: number;
  maxNextActionLength: number;
  changeTypes: { type: RelationshipChangeType; label: string }[];
  handoverStatusLabels: Record<HandoverStatus, string>;
  members: { id: string; displayName: string }[];
  classes: { id: string; name: string }[];
  guardianships: { guardianId: string; guardianName: string; studentId: string; studentName: string }[];
  notice: string;
}

/** 每个命令都在事务内、拿锁之后重读当前有效关系，不使用缓存权限 */
export const relationshipChangePolicy = {
  version: 'synthetic-relationship-change-v1',
  synthetic: true,
  timezone: 'Asia/Shanghai',
  maxBasisLength: 500,
  maxTitleLength: 200,
  maxNextActionLength: 200,
  changeTypes: [
    { type: 'class_transfer', label: '转班' },
    { type: 'substitute_end', label: '代课结束' },
    { type: 'guardianship_change', label: '监护关系变化' },
    { type: 'teacher_departure', label: '离职' },
  ],
  handoverStatusLabels: { none: '无需交接', blocked: '交接阻塞', assigned: '已指定临时接管', completed: '正式交接完成' },
  notice: '关系变更与交接：变更依据须为校内已审核事实；生效即按数据库当前有效关系撤销旧授权，新任教师只获得当前职责所需信息。预览仅显示班级名称、未关闭事项标题与数量，不包含通知或案件正文。',
} as const;

export const relationshipChangeEvents = [
  'relationship.change_created', 'relationship.change_applied', 'relationship.change_cancelled',
  'relationship.handover_assigned', 'relationship.handover_completed',
  'work_item.created', 'work_item.updated', 'work_item.closed',
] as const;

export const relationshipChangeApi = {
  policy: 'GET /v1/schools/:schoolId/relationship-change-policy',
  preview: 'GET /v1/schools/:schoolId/relationship-changes/preview',
  changes: 'GET|POST /v1/schools/:schoolId/relationship-changes',
  change: 'GET /v1/schools/:schoolId/relationship-changes/:id',
  apply: 'POST /v1/schools/:schoolId/relationship-changes/:id/apply',
  cancel: 'POST /v1/schools/:schoolId/relationship-changes/:id/cancel',
  assignHandover: 'POST /v1/schools/:schoolId/relationship-changes/:id/handover-assign',
  completeHandover: 'POST /v1/schools/:schoolId/relationship-changes/:id/handover-complete',
  workItems: 'GET|POST /v1/schools/:schoolId/work-items',
  updateWorkItem: 'POST /v1/schools/:schoolId/work-items/:id/update',
  closeWorkItem: 'POST /v1/schools/:schoolId/work-items/:id/close',
} as const;
