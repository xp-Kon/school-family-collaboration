import { Controller, Get, Param, Req } from '@nestjs/common';
import type { Request } from 'express';
import { authenticate } from './security.js';
import { listSchoolTeachers } from './schoolRoster.js';

@Controller('schools/:schoolId')
export class SchoolRosterController {
  @Get('school-teachers') async teachers(@Req() req: Request, @Param('schoolId') school: string) {
    return listSchoolTeachers(school, await authenticate(req));
  }
}