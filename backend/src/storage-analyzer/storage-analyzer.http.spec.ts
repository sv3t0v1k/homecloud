import { Test } from '@nestjs/testing';
import { UnauthorizedException } from '@nestjs/common';
import request from 'supertest';
import { JwtGuard } from '../auth/guards/jwt.guard';
import { AdminStorageAnalyzerController, StorageAnalyzerController } from './storage-analyzer.controller';
import { StorageAnalyzerService } from './storage-analyzer.service';
it('routes only authenticated GETs and private no-store metadata; never accepts body mutations',async()=>{
  const actor={userId:1,email:'fixture@example.com',sessionVersion:'1'};
  const service={personalSummary:jest.fn(),adminSummary:jest.fn(),large:jest.fn(),duplicates:jest.fn(),members:jest.fn()};
  const module=await Test.createTestingModule({controllers:[StorageAnalyzerController,AdminStorageAnalyzerController],providers:[{provide:StorageAnalyzerService,useValue:service}]})
    .overrideGuard(JwtGuard).useValue({canActivate(ctx:any){const req=ctx.switchToHttp().getRequest();if(req.headers.authorization!=='Bearer synthetic')throw new UnauthorizedException();req.user=actor;return true;}}).compile();
  const app=module.createNestApplication();await app.init();
  try{
    for(const path of ['/storage-analyzer/summary','/storage-analyzer/large','/storage-analyzer/duplicates','/storage-analyzer/duplicates/1/members','/admin/storage-analyzer/summary']){
      await request(app.getHttpServer()).get(path).expect(401);
      await request(app.getHttpServer()).post(path).set('Authorization','Bearer synthetic').expect(404);
      await request(app.getHttpServer()).get(path).set('Authorization','Bearer synthetic').expect(200).expect('Cache-Control','private, no-store');
    }
    expect(service.personalSummary).toHaveBeenCalledWith(actor,{});
    expect(service.adminSummary).toHaveBeenCalledWith(actor,{});
    expect(service.large).toHaveBeenCalledWith(actor,{});
    expect(service.members).toHaveBeenCalledWith(actor,1,{});
  }finally{await app.close();}
});
