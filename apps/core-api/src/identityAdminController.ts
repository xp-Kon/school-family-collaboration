import { Body, Controller, Get, HttpCode, Param, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import { authenticate } from './security.js';
import { adminOverview, assignGrade, deactivateMember, listInvitationDisputes, reactivateMember, removeGrade,
  resolveInvitationDispute, studentSelf } from './identityAdmin.js';

type TrackedRequest = Request & { requestId: string };
@Controller('schools/:schoolId')
export class IdentityAdminController {
  @Get('admin/overview')
  async overview(@Req() req: Request, @Param('schoolId') school: string) {
    return adminOverview(school, await authenticate(req));
  }
  @Post('admin/members/:userId/deactivate') @HttpCode(200)
  async deactivate(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('userId') userId: string,
    @Body() input: unknown) {
    return deactivateMember(school, userId, await authenticate(req, true), input,
      req.get('Idempotency-Key'), req.requestId);
  }
  @Post('admin/members/:userId/reactivate') @HttpCode(200)
  async reactivate(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('userId') userId: string,
    @Body() input: unknown) {
    return reactivateMember(school, userId, await authenticate(req, true), input,
      req.get('Idempotency-Key'), req.requestId);
  }
  @Post('admin/members/:userId/grade-assignments') @HttpCode(200)
  async assign(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('userId') userId: string,
    @Body() input: unknown) {
    return assignGrade(school, userId, await authenticate(req, true), input,
      req.get('Idempotency-Key'), req.requestId);
  }
  @Post('admin/members/:userId/grade-assignments/remove') @HttpCode(200)
  async remove(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('userId') userId: string,
    @Body() input: unknown) {
    return removeGrade(school, userId, await authenticate(req, true), input,
      req.get('Idempotency-Key'), req.requestId);
  }
  @Get('guardian-invitations/disputes')
  async disputes(@Req() req: Request, @Param('schoolId') school: string) {
    return listInvitationDisputes(school, await authenticate(req));
  }
  @Post('admin/guardian-invitation-disputes/:id/resolve') @HttpCode(200)
  async resolve(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('id') id: string,
    @Body() input: unknown) {
    return resolveInvitationDispute(school, id, await authenticate(req, true), input,
      req.get('Idempotency-Key'), req.requestId);
  }
  @Get('student-self')
  async self(@Req() req: Request, @Param('schoolId') school: string) {
    return studentSelf(school, await authenticate(req));
  }
}