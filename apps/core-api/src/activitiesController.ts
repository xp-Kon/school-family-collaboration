import { Body, Controller, Get, HttpCode, Param, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { authenticate } from './security.js';
import { cancelActivitySignup, createActivity, getActivity, listActivities, signupActivity,
  transitionActivity } from './activities.js';

type TrackedRequest = Request & { requestId: string };
@Controller('schools/:schoolId')
export class ActivitiesController {
  @Get('activities') async list(@Req() req: Request, @Param('schoolId') school: string, @Query() query: unknown) {
    return listActivities(school, await authenticate(req), query);
  }
  @Get('activities/:id') async get(@Req() req: Request, @Param('schoolId') school: string, @Param('id') id: string) {
    return getActivity(school, id, await authenticate(req));
  }
  @Post('activities') @HttpCode(200)
  async create(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Body() input: unknown) {
    return createActivity(school, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
  @Post('activities/:id/signup') @HttpCode(200)
  // 监护人操作，要过 CSRF
  async signup(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('id') id: string, @Body() input: unknown) {
    return signupActivity(school, id, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
  @Post('activities/:id/cancel-signup') @HttpCode(200)
  async cancelSignup(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('id') id: string, @Body() input: unknown) {
    return cancelActivitySignup(school, id, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
  @Post('activities/:id/close') @HttpCode(200)
  async close(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('id') id: string, @Body() input: unknown) {
    return transitionActivity(school, id, await authenticate(req, true), 'close', input, req.get('Idempotency-Key'), req.requestId);
  }
  @Post('activities/:id/cancel') @HttpCode(200)
  async cancel(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('id') id: string, @Body() input: unknown) {
    return transitionActivity(school, id, await authenticate(req, true), 'cancel', input, req.get('Idempotency-Key'), req.requestId);
  }
  @Post('activities/:id/transfer') @HttpCode(200)
  async transfer(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('id') id: string, @Body() input: unknown) {
    return transitionActivity(school, id, await authenticate(req, true), 'transfer', input, req.get('Idempotency-Key'), req.requestId);
  }
}