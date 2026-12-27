import { Controller, Get, Header, Query, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { JwtGuard } from '../auth/guards/jwt.guard';
import type { UserInfo } from '../auth/jwt.strategy';
import { StorageDiagnosticsService } from './storage-diagnostics.service';
@Controller('admin/storage-diagnostics')
@UseGuards(JwtGuard)
export class StorageDiagnosticsController {
  constructor(private readonly diagnostics:StorageDiagnosticsService){}
  @Get()
  @Header('Cache-Control','private, no-store')
  status(@Req() req:Request&{user:UserInfo}){return this.diagnostics.status(req.user);}
  @Get('history')
  @Header('Cache-Control','private, no-store')
  history(@Req() req:Request&{user:UserInfo},@Query('range') range:unknown){return this.diagnostics.history(req.user,range);}
}
