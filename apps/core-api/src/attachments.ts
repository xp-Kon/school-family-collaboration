import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import type { PoolClient } from 'pg';
import type { AttachmentList, AttachmentView } from '../../../packages/contracts/src/index.js';
import { attachmentPolicy, attachmentUploadQuerySchema } from '../../../packages/contracts/src/index.js';
import { idempotent, requireIdempotencyKey } from './notifications.js';
import { invisible, invalid, schoolTransaction, uuid, type Identity } from './security.js';
import { mapSqlState } from './db-errors.js';

interface AttachmentRow {
  id: string;
  notification_id: string;
  filename: string;
  mime_type: string;
  size_bytes: number;
  sha256: string;
  uploaded_by: string;
  uploader_name: string;
  created_at: Date;
}
interface DownloadRow { filename: string; mime_type: string; storage_key: string }

// 文件名用随机 UUID，调用方路径和原文件名都不落盘
const attachmentRoot = resolve('.local/attachments');
const storageName = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

async function withTenant<T>(school: string, identity: Identity,
  work: (client: PoolClient) => Promise<T>): Promise<T> {
  try {
    return await schoolTransaction(school, identity, work);
  } catch (error) {
    return mapSqlState(error);
  }
}

// 挡目录穿越
function storagePath(school: string, key: string): string {
  const parts = key.split('/');
  if (parts.length !== 2 || parts[0] !== school || !storageName.test(parts[1] ?? '')) throw invisible();
  const target = resolve(attachmentRoot, school, parts[1]!);
  if (!target.startsWith(`${attachmentRoot}${sep}`)) throw invisible();
  return target;
}

// 只信文件头
function verifyContent(mimeType: string, bytes: Buffer): void {
  if (mimeType === 'application/pdf') {
    if (bytes.subarray(0, 5).toString('latin1') !== '%PDF-') throw invalid();
  } else if (mimeType === 'image/png') {
    if (!bytes.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))) throw invalid();
  } else if (mimeType === 'image/jpeg') {
    if (bytes.length < 3 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) throw invalid();
  } else if (mimeType === 'text/plain') {
    if (bytes.includes(0)) throw invalid();
  } else {
    throw invalid();
  }
}

function buildView(notificationId: string, row: AttachmentRow): AttachmentView {
  return {
    id: row.id,
    // 老数据里可能是空
    notificationId: row.notification_id ?? notificationId,
    filename: row.filename,
    mimeType: row.mime_type,
    sizeBytes: row.size_bytes,
    uploadedByName: row.uploader_name,
    createdAt: row.created_at.toISOString(),
  };
}

export async function listAttachments(school: string, noticeId: string, identity: Identity): Promise<AttachmentList> {
  uuid.parse(school);
  uuid.parse(noticeId);
  return withTenant(school, identity, async client => {
    const gate = await client.query('SELECT 1 FROM core.notifications WHERE school_id=$1 AND id=$2', [school, noticeId]);
    if (!gate.rowCount) throw invisible();
    const result = await client.query<AttachmentRow>('SELECT * FROM core.notice_attachment_context($1,$2)', [school, noticeId]);
    return { items: result.rows.map(row => buildView(noticeId, row)) };
  });
}

export async function uploadAttachment(school: string, noticeId: string, identity: Identity, query: unknown,
  body: Buffer, key: string | undefined, requestId: string): Promise<AttachmentView> {
  uuid.parse(school);
  uuid.parse(noticeId);
  const input = attachmentUploadQuerySchema.parse(query);
  if (!Buffer.isBuffer(body) || body.length < 1 || body.length > attachmentPolicy.maxBytes) throw invalid();
  verifyContent(input.mimeType, body);
  const sha256 = createHash('sha256').update(body).digest('hex');
  requireIdempotencyKey(key);
  const staged: { temp: string; target: string }[] = [];
  // 先写 .part，提交后再改名
  try {
    const view = await withTenant(school, identity, async client => {
      const result = await idempotent<{ id: string }>(client, school, identity,
        `POST /notifications/${noticeId}/attachments`, key,
        { filename: input.filename, mimeType: input.mimeType, sizeBytes: body.length, sha256 },
        async () => {
          const attachmentId = randomUUID();
          const storageKey = `${school}/${randomUUID()}`;
          const target = storagePath(school, storageKey);
          const temp = `${target}.${randomUUID()}.part`;
          await mkdir(resolve(attachmentRoot, school), { recursive: true });
          await writeFile(temp, body, { flag: 'wx', mode: 0o600 });
          staged.push({ temp, target });
          const inserted = await client.query<{ id: string }>(
            'SELECT core.notice_attachment_add($1,$2,$3,$4,$5,$6,$7,$8,$9) AS id',
            [school, noticeId, attachmentId, input.filename, input.mimeType, body.length, sha256, storageKey, requestId]);
          if (!inserted.rows[0]) throw new Error('Attachment command returned no id');
          return { id: inserted.rows[0].id };
        });
      const rows = await client.query<AttachmentRow>('SELECT * FROM core.notice_attachment_context($1,$2)', [school, noticeId]);
      const row = rows.rows.find(item => item.id === result.id);
      if (!row) throw invisible();
      return buildView(noticeId, row);
    });
    for (const file of staged) await rename(file.temp, file.target);
    staged.length = 0;
    return view;
  } catch (error) {
    // 没提交或改名失败，.part 都无人引用
    for (const file of staged) await unlink(file.temp).catch(() => undefined);
    throw error;
  }
}

export async function downloadAttachment(school: string, noticeId: string, attachmentId: string,
  identity: Identity): Promise<{ filename: string; mimeType: string; data: Buffer }> {
  uuid.parse(school);
  uuid.parse(noticeId);
  uuid.parse(attachmentId);
  return withTenant(school, identity, async client => {
    const result = await client.query<DownloadRow>(
      'SELECT filename,mime_type,storage_key FROM core.notice_attachments WHERE school_id=$1 AND notification_id=$2 AND id=$3',
      [school, noticeId, attachmentId]);
    const row = result.rows[0];
    if (!row) throw invisible();
    const target = storagePath(school, row.storage_key);
    let data: Buffer;
    try {
      data = await readFile(target);
    } catch {
      // 库里有记录但文件丢了，也按不可见
      throw invisible();
    }
    return { filename: row.filename, mimeType: row.mime_type, data };
  });
}