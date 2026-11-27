import { Controller, Get, Param, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { authenticate } from './security.js';
import { getWorkload } from './workload.js';

@Controller('schools/:schoolId')
export class WorkloadController {
  @Get('workload') async summary(@Req() req: Request, @Param('schoolId') school: string, @Query() query: unknown) {
    return getWorkload(school, await authenticate(req), query);
  }
}
