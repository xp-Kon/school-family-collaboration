import { Body, Controller, Get, HttpCode, Param, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import { listContentProtection, reviewContentProtection } from './contentProtection.js';
import { authenticate } from './security.js';

type TrackedRequest = Request & { requestId: string };
@Controller('schools/:schoolId')
export class ContentProtectionController {
  @Get('content-protection') async list(@Req() req: Request, @Param('schoolId') school: string) {
    return listContentProtection(school, await authenticate(req));
  }
  @Post('content-protection/:id/review') @HttpCode(200)
  async review(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('id') id: string,
    @Body() input: unknown) {
    return reviewContentProtection(school, id, await authenticate(req, true), input,
      req.get('Idempotency-Key'), req.requestId);
  }
}