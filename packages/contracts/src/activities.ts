export type ActivityKind = 'club' | 'labor' | 'sports' | 'arts' | 'study_tour' | 'after_school';
export type ActivityState = 'open' | 'closed' | 'cancelled';
export type ActivitySignupState = 'confirmed' | 'waitlisted' | 'cancelled';

export interface ActivityInput {
  classId: string;
  title: string;
  kind: ActivityKind;
  description: string;
  capacity: number;
  signupFrom: string;
  signupUntil: string;
}

export interface ActivitySignup {
  id: string;
  activityId: string;
  studentId: string;
  studentName: string;
  guardianId: string;
  guardianName: string;
  state: ActivitySignupState;
  /** 排队号不变，按此顺序补位 */
  position: number;
  version: number;
  createdAt: string;
}

export interface ActivityView extends ActivityInput {
  id: string;
  schoolId: string;
  className: string;
  ownerId: string;
  ownerName: string;
  state: ActivityState;
  version: number;
  createdAt: string;
  confirmedCount: number;
  waitlistedCount: number;
  /** 只含调用者可见的报名；监护人只看自己的孩子 */
  signups: ActivitySignup[];
  canManage: boolean;
  canSignup: boolean;
}

export interface ActivityList {
  items: ActivityView[];
  nextCursor: string | null;
}

export interface ActivitySignupInput {
  expectedVersion: number;
  studentId: string;
}

export interface ActivitySignupResult {
  activityId: string;
  signup: ActivitySignup;
  confirmedCount: number;
  waitlistedCount: number;
}

export interface ActivityCancelResult extends ActivitySignupResult {
  /** 空出来的名额由谁补上 */
  promoted: { id: string; position: number; state: 'confirmed' } | null;
}

export interface ActivityTransferInput {
  expectedVersion: number;
  teacherId: string;
}

export const activityPolicy = {
  version: 'synthetic-activities-v1',
  synthetic: true,
  timezone: 'Asia/Shanghai',
  maxCapacity: 50,
  maxTitleLength: 200,
  maxDescriptionLength: 2000,
  waitlist: true,
  kinds: ['club', 'labor', 'sports', 'arts', 'study_tour', 'after_school'],
  notice: '支持社团、劳动、体育、美育、研学与课后服务报名；名额满后按顺序候补，取消即释放名额并递补。监护人只能为本人已验证的孩子报名。',
} as const;

export const activityEvents = [
  'activity.created', 'activity.signup_confirmed', 'activity.waitlisted',
  'activity.signup_cancelled', 'activity.owner_transferred',
] as const;

export const activityApi = {
  list: 'GET /v1/schools/:schoolId/activities',
  create: 'POST /v1/schools/:schoolId/activities',
  get: 'GET /v1/schools/:schoolId/activities/:id',
  signup: 'POST /v1/schools/:schoolId/activities/:id/signup',
  cancelSignup: 'POST /v1/schools/:schoolId/activities/:id/cancel-signup',
  close: 'POST /v1/schools/:schoolId/activities/:id/close',
  cancel: 'POST /v1/schools/:schoolId/activities/:id/cancel',
  transfer: 'POST /v1/schools/:schoolId/activities/:id/transfer',
} as const;