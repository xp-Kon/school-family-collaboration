import { z } from 'zod';

export interface AttachmentView {
  id: string;
  notificationId: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  uploadedByName: string;
  createdAt: string;
}

export interface AttachmentList {
  items: AttachmentView[];
}

const safeFilename = (value: string) => !/[\\/\u0000-\u001f]/.test(value) && value !== '.' && value !== '..';

export const attachmentUploadQuerySchema = z.object({
  filename: z.string().trim().min(1).max(200).refine(safeFilename, '文件名无效'),
  mimeType: z.enum(['application/pdf', 'image/png', 'image/jpeg', 'text/plain']),
}).strict();

export const attachmentPolicy = {
  version: 'synthetic-attachments-v1',
  synthetic: true,
  maxBytes: 2 * 1024 * 1024,
  maxPerNotice: 5,
  mimeTypes: ['application/pdf', 'image/png', 'image/jpeg', 'text/plain'] as const,
  uploadRule: '只有通知班级的教师可上传附件，且只能在草稿阶段上传；发布后附件不可替换或删除。',
  downloadRule: '已发布且未隐藏的通知，其当前接收人可下载；撤回或隐藏后不再提供下载。',
  storage: '附件保存在本机隔离目录，数据库只保留随机存储键与校验和；不保存原文件名作为路径。',
} as const;

export const attachmentEvents = ['notification.attachment_added'] as const;

export const attachmentsApi = {
  list: 'GET /v1/schools/:schoolId/notifications/:id/attachments',
  upload: 'POST /v1/schools/:schoolId/notifications/:id/attachments?filename=&mimeType=',
  download: 'GET /v1/schools/:schoolId/notifications/:id/attachments/:attachmentId/download',
} as const;