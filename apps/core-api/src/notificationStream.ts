import { Controller, Get, Param, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import type { NotificationStreamEvent } from '../../../packages/contracts/src/index.js';
import { authenticate, schoolTransaction } from './security.js';

const POLL_INTERVAL_MS = 2500;
const KEEPALIVE = ': keepalive\n\n';

interface FeedRow {
  notification_id: string; version: number; content_version: number;
  status: NotificationStreamEvent['status']; hidden: boolean; updated_at: Date; cursor: string;
}

// 只推 id/版本/状态的变化提示，正文、回执和学生数据不走这条流
@Controller('schools/:schoolId')
export class NotificationStreamController {
  @Get('notification-events')
  async stream(@Req() req: Request, @Res() res: Response, @Param('schoolId') school: string) {
    const identity = await authenticate(req);
    // 先跑一个探针事务确认当前成员资格，再提交长连接响应
    await schoolTransaction(school, identity, async () => undefined);
    res.status(200);
    res.set({
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();
    res.write('retry: 3000\n\n');
    // 游标是 (updated_at, id) 对；updated_at 走文本，因为 JS Date 只有毫秒精度
    // 传截断值会反复重发最新行，向上取整又会跳过同一毫秒内的行
    let since = new Date().toISOString();
    let sinceId = '00000000-0000-0000-0000-000000000000';
    let closed = false;
    let polling = false;
    let timer: NodeJS.Timeout | null = null;
    const stop = () => {
      if (closed) return;
      closed = true;
      if (timer) clearInterval(timer);
      res.end();
    };
    const poll = async () => {
      if (closed || polling) return;
      polling = true;
      try {
        const rows = await schoolTransaction(school, identity, async client => {
          const result = await client.query<FeedRow>(
            `SELECT notification_id,version,content_version,status,hidden,updated_at,cursor
              FROM core.notification_change_feed($1,$2::timestamptz,$3::uuid)`,
            [school, since, sinceId]);
          return result.rows;
        });
        if (closed) return;
        if (!rows.length) {
          res.write(KEEPALIVE);
          return;
        }
        for (const row of rows) {
          const event: NotificationStreamEvent = {
            type: 'notification.changed', notificationId: row.notification_id, version: row.version,
            contentVersion: row.content_version, status: row.status, hidden: row.hidden,
            at: row.updated_at.toISOString(),
          };
          res.write(`data: ${JSON.stringify(event)}\n\n`);
        }
        const last = rows[rows.length - 1]!;
        since = last.cursor;
        sinceId = last.notification_id;
      } catch {
        // 撒权、关闭或轮询失败就结束流，客户端重连时重新鉴权
        stop();
      } finally {
        polling = false;
      }
    };
    const timerHandle = setInterval(() => { void poll(); }, POLL_INTERVAL_MS);
    timer = timerHandle;
    req.on('close', stop);
    res.on('close', stop);
    await poll();
  }
}