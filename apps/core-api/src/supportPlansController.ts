import { Body, Controller, Get, HttpCode, Param, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { authenticate } from './security.js';
import { createSupportPlan, getSupportPlan, getSupportPolicy, listSupportPlans, transitionSupportPlan } from './supportPlans.js';

type TrackedRequest = Request & { requestId: string };
@Controller('schools/:schoolId')
export class SupportPlansController {
  @Get('support-policy') async policy(@Req() req: Request, @Param('schoolId') school: string) {
    return getSupportPolicy(school, await authenticate(req));
  }
  @Get('support-plans') async list(@Req() req: Request, @Param('schoolId') school: string, @Query() query: unknown) {
    return listSupportPlans(school, await authenticate(req), query);
  }
  @Get('support-plans/:id') async detail(@Req() req: Request, @Param('schoolId') school: string, @Param('id') id: string) {
    return getSupportPlan(school, id, await authenticate(req));
  }
  @Post('support-plans') @HttpCode(200)
  async create(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Body() input: unknown) {
    return createSupportPlan(school, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
  @Post('support-plans/:id/actions') @HttpCode(200)
  async action(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('id') id: string, @Body() input: unknown) {
    return transitionSupportPlan(school, id, await authenticate(req, true), 'actions', input, req.get('Idempotency-Key'), req.requestId);
  }
  @Post('support-plans/:id/actions/:actionId/respond') @HttpCode(200)
  async respond(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('id') id: string,
    @Param('actionId') actionId: string, @Body() input: unknown) {
    return transitionSupportPlan(school, id, await authenticate(req, true), 'respond', input, req.get('Idempotency-Key'), req.requestId, actionId);
  }
  @Post('support-plans/:id/observations') @HttpCode(200)
  async observation(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('id') id: string, @Body() input: unknown) {
    return transitionSupportPlan(school, id, await authenticate(req, true), 'observations', input, req.get('Idempotency-Key'), req.requestId);
  }
  @Post('support-plans/:id/interpretations') @HttpCode(200)
  async interpretation(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('id') id: string, @Body() input: unknown) {
    return transitionSupportPlan(school, id, await authenticate(req, true), 'interpretations', input, req.get('Idempotency-Key'), req.requestId);
  }
  @Post('support-plans/:id/reviews') @HttpCode(200)
  async review(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('id') id: string, @Body() input: unknown) {
    return transitionSupportPlan(school, id, await authenticate(req, true), 'reviews', input, req.get('Idempotency-Key'), req.requestId);
  }
}
