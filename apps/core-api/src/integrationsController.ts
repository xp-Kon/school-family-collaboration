import { Controller, Get, Param, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { authenticate } from './security.js';
import { getIntegrationStatus, listLmsAssignments, listSisRoster } from './integrations.js';

// 只读适配接口，全部是 GET，没有写入和幂等键
@Controller('schools/:schoolId/integrations')
export class IntegrationsController {
  @Get('status') async status(@Req() req: Request, @Param('schoolId') school: string) {
    return getIntegrationStatus(school, await authenticate(req));
  }
  @Get('sis/roster') async roster(@Req() req: Request, @Param('schoolId') school: string, @Query() query: unknown) {
    return listSisRoster(school, await authenticate(req), query);
  }
  @Get('lms/assignments') async assignments(@Req() req: Request, @Param('schoolId') school: string,
    @Query() query: unknown) {
    return listLmsAssignments(school, await authenticate(req), query);
  }
}