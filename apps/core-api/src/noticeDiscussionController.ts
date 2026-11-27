import { Body, Controller, Get, HttpCode, Param, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { listDiscussion, postDiscussion, setDiscussionLock } from './noticeDiscussion.js';
import { authenticate } from './security.js';

type TrackedRequest = Request & { requestId: string };
@Controller('schools/:schoolId')
export class NoticeDiscussionController {
  @Get('notifications/:id/discussion') async list(@Req() req: Request, @Param('schoolId') school: string,
    @Param('id') id: string, @Query() query: unknown) {
    return listDiscussion(school, id, await authenticate(req), query);
  }
  @Post('notifications/:id/discussion') @HttpCode(200)
  async post(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('id') id: string,
    @Body() input: unknown) {
    return postDiscussion(school, id, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
  @Post('notifications/:id/discussion-lock') @HttpCode(200)
  async lock(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('id') id: string,
    @Body() input: unknown) {
    return setDiscussionLock(school, id, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
}
