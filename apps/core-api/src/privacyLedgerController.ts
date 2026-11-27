import { Body, Controller, Get, HttpCode, Param, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { authenticate } from './security.js';
import { createActivity, createConsent, defineRetentionPolicy, listActivities, listConsents,
  listRetentionPolicies, retireActivity, withdrawConsent } from './privacyLedger.js';

type TrackedRequest = Request & { requestId: string };
@Controller('schools/:schoolId')
export class PrivacyLedgerController {
  @Get('processing-activities') async activities(@Req() req: Request, @Param('schoolId') school: string, @Query() query: unknown) {
    return listActivities(school, await authenticate(req), query);
  }
  @Post('processing-activities') @HttpCode(200)
  async recordActivity(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Body() input: unknown) {
    return createActivity(school, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
  @Post('processing-activities/:id/retire') @HttpCode(200)
  async retire(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('id') id: string, @Body() input: unknown) {
    return retireActivity(school, id, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
  @Get('consent-records') async consents(@Req() req: Request, @Param('schoolId') school: string, @Query() query: unknown) {
    return listConsents(school, await authenticate(req), query);
  }
  @Post('consent-records') @HttpCode(200)
  async grant(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Body() input: unknown) {
    return createConsent(school, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
  @Post('consent-records/:id/withdraw') @HttpCode(200)
  async withdraw(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Param('id') id: string, @Body() input: unknown) {
    return withdrawConsent(school, id, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
  @Get('retention-policies') async retention(@Req() req: Request, @Param('schoolId') school: string) {
    return listRetentionPolicies(school, await authenticate(req));
  }
  @Post('retention-policies') @HttpCode(200)
  async defineRetention(@Req() req: TrackedRequest, @Param('schoolId') school: string, @Body() input: unknown) {
    return defineRetentionPolicy(school, await authenticate(req, true), input, req.get('Idempotency-Key'), req.requestId);
  }
}