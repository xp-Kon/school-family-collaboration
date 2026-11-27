import { Body, Controller, Get, HttpCode, Param, Put, Req } from '@nestjs/common';
import type { Request } from 'express';
import { authenticate } from './security.js';
import { getPreference, listDispatches, listReminders, updatePreference } from './notificationPreferences.js';

type TrackedRequest = Request & { requestId: string };
@Controller('schools/:schoolId')
export class NotificationPreferencesController {
  @Get('notification-preferences')
  async get(@Req() req: Request, @Param('schoolId') school: string) {
    return getPreference(school, await authenticate(req));
  }
  @Put('notification-preferences') @HttpCode(200)
  async update(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Body() input: unknown) {
    return updatePreference(school, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
  @Get('notification-reminders')
  async reminders(@Req() req: Request, @Param('schoolId') school: string) {
    return listReminders(school, await authenticate(req));
  }
  @Get('notification-dispatches')
  async dispatches(@Req() req: Request, @Param('schoolId') school: string) {
    return listDispatches(school, await authenticate(req));
  }
}