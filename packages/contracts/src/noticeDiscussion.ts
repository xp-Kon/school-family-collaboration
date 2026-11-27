import { z } from 'zod';
import { richTextValue } from './richText.js';

/** 每条通知一个追加式讨论串，留言只是记录，不当成事实、承诺或回执 */
export interface DiscussionMessage {
  id: string;
  schoolId: string;
  notificationId: string;
  authorId: string;
  authorName: string;
  text: string;
  version: number;
  createdAt: string;
}

export interface DiscussionThread {
  notificationId: string;
  /** 恒为 true，声明讨论串只作记录 */
  recordOnly: true;
  locked: boolean;
  canLock: boolean;
  notificationVersion: number;
  items: DiscussionMessage[];
  nextCursor: string | null;
}

export interface DiscussionInput {
  text: string;
}

export interface DiscussionLockInput {
  expectedVersion: number;
  locked: boolean;
}

export interface DiscussionLockResult {
  notificationId: string;
  locked: boolean;
  version: number;
}

export const discussionMessageSchema = richTextValue(2000);
export const discussionInputSchema = z.object({ text: discussionMessageSchema }).strict();
export const discussionLockSchema = z.object({
  expectedVersion: z.number().int().min(1).max(2147483646),
  locked: z.boolean(),
}).strict();

export const discussionPolicy = {
  version: 'synthetic-notice-discussion-v1',
  synthetic: true,
  timezone: 'Asia/Shanghai',
  maxTextLength: 2000,
  recordOnly: true,
  notice: '讨论按条追加记录，不自动成为事实、承诺、回执或审批结果，也不能替代教师的正式处置；发布后不可编辑或删除。',
  guardianRule: '监护人仅可参与已发布且自己仍是当前接收人的通知讨论。',
  unpublishedRule: '草稿或撤回通知的讨论仅任教教师可见，且不接受新消息。',
  lockedRule: '讨论关闭后不再接受新留言，已有记录保留；只有该通知班级的教师可以开启或关闭讨论。',
} as const;

export const discussionEvents = ['discussion.message_posted', 'discussion.locked', 'discussion.unlocked'] as const;

export const discussionApi = {
  list: 'GET /v1/schools/:schoolId/notifications/:id/discussion',
  post: 'POST /v1/schools/:schoolId/notifications/:id/discussion',
  lock: 'POST /v1/schools/:schoolId/notifications/:id/discussion-lock',
} as const;