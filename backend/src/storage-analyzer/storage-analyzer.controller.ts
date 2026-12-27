import { Controller, Get, Header, Param, ParseIntPipe, Query, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { JwtGuard } from '../auth/guards/jwt.guard';
import type { UserInfo } from '../auth/jwt.strategy';
import { StorageAnalyzerService } from './storage-analyzer.service';
type ActorRequest=Request&{user:UserInfo};
@UseGuards(JwtGuard)
@Controller('storage-analyzer')
export class StorageAnalyzerController {
  constructor(private readonly analyzer:StorageAnalyzerService){}
  @Get('summary')
  @Header('Cache-Control','private, no-store')
  summary(@Req() req:ActorRequest,@Query() raw:Record<string,unknown>){return this.analyzer.personalSummary(req.user,raw);}
  @Get('large')
  @Header('Cache-Control','private, no-store')
  large(@Req() req:ActorRequest,@Query() raw:Record<string,unknown>){return this.analyzer.large(req.user,raw);}
  @Get('duplicates')
  @Header('Cache-Control','private, no-store')
  duplicates(@Req() req:ActorRequest,@Query() raw:Record<string,unknown>){return this.analyzer.duplicates(req.user,raw);}
  @Get('duplicates/:representativeId/members')
  @Header('Cache-Control','private, no-store')
  members(@Req() req:ActorRequest,@Param('representativeId',ParseIntPipe) representativeId:number,@Query() raw:Record<string,unknown>){return this.analyzer.members(req.user,representativeId,raw);}
}
@UseGuards(JwtGuard)
@Controller('admin/storage-analyzer')
export class AdminStorageAnalyzerController {
  constructor(private readonly analyzer:StorageAnalyzerService){}
  @Get('summary')
  @Header('Cache-Control','private, no-store')
  summary(@Req() req:ActorRequest,@Query() raw:Record<string,unknown>){return this.analyzer.adminSummary(req.user,raw);}
}
