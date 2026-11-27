import { Body, Controller, Get, HttpCode, Param, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { authenticate } from './security.js';
import { acceptInvitation, createInvitation, listInvitations, raiseInvitationDispute, reviewInvitation } from './guardianInvitations.js';

type TrackedRequest = Request & { requestId: string };
@Controller('schools/:schoolId')
export class GuardianInvitationsController {
  @Post('guardian-invitations') @HttpCode(200)
  async create(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Body() input: unknown) {
    return createInvitation(school, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
  // 任何登录身份都能提交令牌，令牌本身就是凭证
  @Post('guardian-invitations/accept') @HttpCode(200)
  async accept(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Body() input: unknown) {
    return acceptInvitation(school, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
  @Post('guardian-invitations/:id/review') @HttpCode(200)
  async review(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('id') id: string, @Body() input: unknown) {
    return reviewInvitation(school, id, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
  @Get('guardian-invitations')
  async list(@Req() req: Request, @Param('schoolId') school: string, @Query() query: unknown) {
    return listInvitations(school, await authenticate(req), query);
  }
  @Post('guardian-invitations/:id/dispute') @HttpCode(200)
  async dispute(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('id') id: string, @Body() input: unknown) {
    return raiseInvitationDispute(school, id, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
}
