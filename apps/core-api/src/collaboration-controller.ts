import { Body, Controller, Get, HttpCode, Param, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { authenticate } from './security.js';
import { cancelAppointmentSlot, createAppointment, createAppointmentSlot, getAppointment, getAppointmentSlot, getCollaborationPolicy,
  listAppointments, listAppointmentSlots, transitionAppointment } from './collaboration.js';

type TrackedRequest = Request & { requestId: string };
@Controller('schools/:schoolId')
export class CollaborationController {
  @Get('collaboration-policy') async policy(@Req() req: Request, @Param('schoolId') school: string) {
    return getCollaborationPolicy(school, await authenticate(req));
  }
  @Get('appointment-slots') async slots(@Req() req: Request, @Param('schoolId') school: string, @Query() query: unknown) {
    return listAppointmentSlots(school, await authenticate(req), query);
  }
  @Get('appointment-slots/:id') async slot(@Req() req: Request, @Param('schoolId') school: string, @Param('id') id: string) {
    return getAppointmentSlot(school, id, await authenticate(req));
  }
  @Post('appointment-slots') @HttpCode(200)
  async createSlot(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Body() input: unknown) {
    return createAppointmentSlot(school, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
  @Post('appointment-slots/:id/cancel') @HttpCode(200)
  async cancelSlot(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('id') id: string, @Body() input: unknown) {
    return cancelAppointmentSlot(school, id, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
  @Get('appointments') async appointments(@Req() req: Request, @Param('schoolId') school: string, @Query() query: unknown) {
    return listAppointments(school, await authenticate(req), query);
  }
  @Get('appointments/:id') async appointment(@Req() req: Request, @Param('schoolId') school: string, @Param('id') id: string) {
    return getAppointment(school, id, await authenticate(req));
  }
  @Post('appointments') @HttpCode(200)
  async create(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Body() input: unknown) {
    return createAppointment(school, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
  @Post('appointments/:id/cancel') @HttpCode(200)
  async cancel(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('id') id: string, @Body() input: unknown) {
    return transitionAppointment(school, id, await authenticate(req, true), 'cancel', input, req.get('Idempotency-Key'), req.requestId);
  }
  @Post('appointments/:id/entries') @HttpCode(200)
  async entry(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('id') id: string, @Body() input: unknown) {
    return transitionAppointment(school, id, await authenticate(req, true), 'entries', input, req.get('Idempotency-Key'), req.requestId);
  }
  @Post('appointments/:id/actions') @HttpCode(200)
  async action(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('id') id: string, @Body() input: unknown) {
    return transitionAppointment(school, id, await authenticate(req, true), 'actions', input, req.get('Idempotency-Key'), req.requestId);
  }
  @Post('appointments/:id/actions/:actionId/respond') @HttpCode(200)
  async respond(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('id') id: string, @Param('actionId') actionId: string, @Body() input: unknown) {
    return transitionAppointment(school, id, await authenticate(req, true), 'respond', input, req.get('Idempotency-Key'), req.requestId, actionId);
  }
  @Post('appointments/:id/review') @HttpCode(200)
  async review(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('id') id: string, @Body() input: unknown) {
    return transitionAppointment(school, id, await authenticate(req, true), 'review', input, req.get('Idempotency-Key'), req.requestId);
  }
  @Post('appointments/:id/appeal') @HttpCode(200)
  async appeal(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('id') id: string, @Body() input: unknown) {
    return transitionAppointment(school, id, await authenticate(req, true), 'appeal', input, req.get('Idempotency-Key'), req.requestId);
  }
}
