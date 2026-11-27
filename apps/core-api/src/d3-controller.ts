import { Body, Controller, Get, HttpCode, Param, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { authenticate } from './security.js';
import { createLeave, getLeave, getLeavePolicy, listLeaves, transitionLeave } from './leave.js';
import { addAttendanceEvent, attendanceSummary, closeAttendanceFollowup, correctAttendance, createAttendance, getAttendance, listAttendance } from './attendance.js';

type TrackedRequest = Request & { requestId: string };
@Controller('schools/:schoolId')
export class D3Controller {
  @Get('leave-policy') async policy(@Req() req: Request, @Param('schoolId') school: string) {
    return getLeavePolicy(school, await authenticate(req));
  }
  @Get('leave-requests') async leaves(@Req() req: Request, @Param('schoolId') school: string, @Query() query: unknown) {
    return listLeaves(school, await authenticate(req), query);
  }
  @Get('leave-requests/:id') async leave(@Req() req: Request, @Param('schoolId') school: string, @Param('id') id: string) {
    return getLeave(school, id, await authenticate(req));
  }
  @Post('leave-requests') @HttpCode(200)
  async createLeave(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Body() input: unknown) {
    return createLeave(school, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
  @Post('leave-requests/:id/submit') @HttpCode(200)
  async submit(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('id') id: string, @Body() input: unknown) {
    return transitionLeave(school, id, await authenticate(req, true), 'submit', input, req.get('Idempotency-Key'), req.requestId);
  }
  @Post('leave-requests/:id/decisions') @HttpCode(200)
  async decide(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('id') id: string, @Body() input: unknown) {
    return transitionLeave(school, id, await authenticate(req, true), 'decisions', input, req.get('Idempotency-Key'), req.requestId);
  }
  @Post('leave-requests/:id/withdraw') @HttpCode(200)
  async withdraw(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('id') id: string, @Body() input: unknown) {
    return transitionLeave(school, id, await authenticate(req, true), 'withdraw', input, req.get('Idempotency-Key'), req.requestId);
  }
  @Get('attendance') async attendanceList(@Req() req: Request, @Param('schoolId') school: string, @Query() query: unknown) {
    return listAttendance(school, await authenticate(req), query);
  }
  @Get('attendance/:id') async attendance(@Req() req: Request, @Param('schoolId') school: string, @Param('id') id: string) {
    return getAttendance(school, id, await authenticate(req));
  }
  @Post('attendance') @HttpCode(200)
  async record(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Body() input: unknown) {
    return createAttendance(school, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
  @Post('attendance/:id/events') @HttpCode(200)
  async event(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('id') id: string, @Body() input: unknown) {
    return addAttendanceEvent(school, id, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
  @Post('attendance-corrections') @HttpCode(200)
  async correct(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Body() input: unknown) {
    return correctAttendance(school, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
  @Post('attendance/:id/followup-close') @HttpCode(200)
  async closeFollowup(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('id') id: string, @Body() input: unknown) {
    return closeAttendanceFollowup(school, id, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
  @Get('attendance-summary') async summary(@Req() req: Request, @Param('schoolId') school: string, @Query() query: unknown) {
    return attendanceSummary(school, await authenticate(req), query);
  }
}
