import { Controller, Get, Param, Req } from '@nestjs/common';
import type { Request } from 'express';
import { authenticate } from './security.js';
import { studentWorkspace } from './studentWorkspace.js';

@Controller('schools/:schoolId')
export class StudentWorkspaceController {
  @Get('student-self/workspace')
  async workspace(@Req() req: Request, @Param('schoolId') school: string) {
    return studentWorkspace(school, await authenticate(req));
  }
}