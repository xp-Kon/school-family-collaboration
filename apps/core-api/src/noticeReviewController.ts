import { Body, Controller, HttpCode, Param, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import { assignReviewer, decideReview, submitReview } from './noticeReview.js';
import { authenticate } from './security.js';

type TrackedRequest = Request & { requestId: string };
@Controller('schools/:schoolId')
export class NoticeReviewController {
  @Post('notifications/:id/reviewer') @HttpCode(200)
  async assign(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('id') id: string,
    @Body() input: unknown) {
    return assignReviewer(school, id, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
  @Post('notifications/:id/review-submit') @HttpCode(200)
  async submit(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('id') id: string,
    @Body() input: unknown) {
    return submitReview(school, id, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
  @Post('notifications/:id/review-decision') @HttpCode(200)
  async decide(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('id') id: string,
    @Body() input: unknown) {
    return decideReview(school, id, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
}