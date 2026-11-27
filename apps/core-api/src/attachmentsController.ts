import { Body, Controller, Get, HttpCode, Param, Post, Query, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { downloadAttachment, listAttachments, uploadAttachment } from './attachments.js';
import { authenticate } from './security.js';

type TrackedRequest = Request & { requestId: string };
@Controller('schools/:schoolId')
export class AttachmentsController {
  @Get('notifications/:id/attachments')
  async list(@Req() req: Request, @Param('schoolId') school: string, @Param('id') id: string) {
    return listAttachments(school, id, await authenticate(req));
  }

  @Post('notifications/:id/attachments') @HttpCode(200)
  async upload(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('id') id: string,
    @Query() query: unknown, @Body() body: Buffer) {
    return uploadAttachment(school, id, await authenticate(req, true), query, body,
      req.get('Idempotency-Key'), req.requestId);
  }

  @Get('notifications/:id/attachments/:attachmentId/download')
  // RFC 5987，中文名不乱码
  async download(@Req() req: Request, @Param('schoolId') school: string, @Param('id') id: string,
    @Param('attachmentId') attachmentId: string, @Res() res: Response) {
    const file = await downloadAttachment(school, id, attachmentId, await authenticate(req));
    res.setHeader('Content-Type', file.mimeType);
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(file.filename)}`);
    res.setHeader('Content-Length', String(file.data.byteLength));
    res.send(file.data);
  }
}