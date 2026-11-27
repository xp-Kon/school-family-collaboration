import { Body, Controller, Get, HttpCode, Param, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { authenticate } from './security.js';
import { fulfillRequest, getPrivacyRequest, listPrivacyRequests, recordItem, rejectRequest, requireVerification,
  startReview } from './privacyRights.js';

type TrackedRequest = Request & { requestId: string };
@Controller('schools/:schoolId')
export class PrivacyRightsController {
  @Get('privacy-requests') async list(@Req() req: Request, @Param('schoolId') school: string, @Query() query: unknown) {
    return listPrivacyRequests(school, await authenticate(req), query);
  }
  @Get('privacy-requests/:id') async get(@Req() req: Request, @Param('schoolId') school: string, @Param('id') id: string) {
    return getPrivacyRequest(school, id, await authenticate(req));
  }
  @Post('privacy-requests/:id/review') @HttpCode(200)
  async review(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('id') id: string, @Body() input: unknown) {
    return startReview(school, id, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
  @Post('privacy-requests/:id/verification') @HttpCode(200)
  async verification(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('id') id: string, @Body() input: unknown) {
    return requireVerification(school, id, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
  @Post('privacy-requests/:id/items') @HttpCode(200)
  async items(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('id') id: string, @Body() input: unknown) {
    return recordItem(school, id, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
  @Post('privacy-requests/:id/fulfill') @HttpCode(200)
  async fulfill(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('id') id: string, @Body() input: unknown) {
    return fulfillRequest(school, id, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
  @Post('privacy-requests/:id/reject') @HttpCode(200)
  async reject(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('id') id: string, @Body() input: unknown) {
    return rejectRequest(school, id, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
}
