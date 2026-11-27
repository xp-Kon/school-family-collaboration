import { Controller, Get, Param, Req } from '@nestjs/common';
import type { Request } from 'express';
import { getAuditChainStatus } from './auditChain.js';
import { authenticate } from './security.js';

@Controller('schools/:schoolId')
export class AuditChainController {
  @Get('admin/audit-chain')
  async status(@Req() req: Request, @Param('schoolId') school: string) {
    return getAuditChainStatus(school, await authenticate(req));
  }
}