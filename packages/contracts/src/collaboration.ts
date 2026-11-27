export interface AppointmentSlotInput {
  classId: string;
  startsAt: string;
  endsAt: string;
  capacity: number;
}

export interface AppointmentSlotView extends AppointmentSlotInput {
  id: string;
  schoolId: string;
  className: string;
  hostId: string;
  hostName: string;
  status: 'open' | 'cancelled';
  version: number;
  canCancel: boolean;
}

export interface AppointmentSlotList {
  items: AppointmentSlotView[];
  nextCursor: string | null;
}

export interface AppointmentInput {
  slotId: string;
  expectedVersion: number;
  studentId: string;
  topic: string;
  channel: 'in_person' | 'phone';
}

export type AppointmentStatus = 'confirmed' | 'cancelled' | 'completed';
export type CollaborationEntryKind = 'fact' | 'disagreement' | 'review' | 'appeal';
export type CollaborationOutcome = 'improved' | 'not_improved' | 'insufficient' | 'adjust';

export interface CollaborationEntry {
  id: string;
  kind: CollaborationEntryKind;
  text: string;
  source: string | null;
  occurredAt: string | null;
  outcome: CollaborationOutcome | null;
  authorId: string;
  createdAt: string;
  version: number;
}

export interface CollaborationAction {
  id: string;
  description: string;
  ownerId: string;
  dueAt: string;
  successCriterion: string;
  status: 'proposed' | 'accepted' | 'declined';
  responseNote: string | null;
  respondedAt: string | null;
  supersedesId: string | null;
  proposedBy: string;
  createdAt: string;
}

export interface AppointmentView {
  id: string;
  schoolId: string;
  slotId: string;
  studentId: string;
  studentName: string;
  classId: string;
  className: string;
  hostId: string;
  hostName: string;
  guardianId: string;
  guardianName: string;
  startsAt: string;
  endsAt: string;
  topic: string;
  channel: 'in_person' | 'phone';
  status: AppointmentStatus;
  version: number;
  nextAction: 'meet_and_record' | 'confirm_own_action' | 'review_actions' | 'adjust_plan' | 'closed' | 'cancelled';
  canCancel: boolean;
  canWrite: boolean;
  canReview: boolean;
  canAppeal: boolean;
  actions: CollaborationAction[];
  entries: CollaborationEntry[];
  historyTruncated: boolean;
  createdAt: string;
}

export interface AppointmentList {
  items: AppointmentView[];
  nextCursor: string | null;
}

export interface CollaborationFactInput {
  expectedVersion: number;
  kind: 'fact' | 'disagreement';
  text: string;
  source?: string;
  occurredAt?: string;
}

export interface CollaborationActionInput {
  expectedVersion: number;
  description: string;
  ownerId: string;
  dueAt: string;
  successCriterion: string;
  supersedesId?: string;
}

export interface CollaborationResponseInput {
  expectedVersion: number;
  decision: 'accept' | 'decline';
  note: string;
}

export interface CollaborationReviewInput {
  expectedVersion: number;
  outcome: CollaborationOutcome;
  text: string;
}

export const collaborationPolicy = {
  version: 'synthetic-collaboration-v1',
  synthetic: true,
  timezone: 'Asia/Shanghai',
  maxCapacity: 10,
  maxSlotHours: 4,
  maxActions: 50,
  maxEntries: 50,
  maxTopicLength: 500,
  maxTextLength: 2000,
  notice: '用于一般沟通，不填写健康、侵害或举报材料；需要保护请使用保密求助入口。仅预约教师与发起监护人可见；家庭行动可拒绝，不自动成为承诺。',
} as const;

export const collaborationEvents = [
  'appointment.slot_created', 'appointment.slot_cancelled', 'appointment.booked',
  'appointment.cancelled', 'collaboration.entry_added', 'collaboration.action_proposed',
  'collaboration.action_responded', 'collaboration.reviewed', 'collaboration.appealed',
] as const;

export const collaborationApi = {
  policy: 'GET /v1/schools/:schoolId/collaboration-policy',
  slots: 'GET|POST /v1/schools/:schoolId/appointment-slots',
  slot: 'GET /v1/schools/:schoolId/appointment-slots/:id',
  cancelSlot: 'POST /v1/schools/:schoolId/appointment-slots/:id/cancel',
  appointments: 'GET|POST /v1/schools/:schoolId/appointments',
  appointment: 'GET /v1/schools/:schoolId/appointments/:id',
  cancel: 'POST /v1/schools/:schoolId/appointments/:id/cancel',
  entries: 'POST /v1/schools/:schoolId/appointments/:id/entries',
  actions: 'POST /v1/schools/:schoolId/appointments/:id/actions',
  respond: 'POST /v1/schools/:schoolId/appointments/:id/actions/:actionId/respond',
  review: 'POST /v1/schools/:schoolId/appointments/:id/review',
  appeal: 'POST /v1/schools/:schoolId/appointments/:id/appeal',
} as const;
