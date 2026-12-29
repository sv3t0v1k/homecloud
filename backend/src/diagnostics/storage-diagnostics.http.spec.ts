import { Test } from '@nestjs/testing';
import request from 'supertest';
import { StorageDiagnosticsController } from './storage-diagnostics.controller';
import { StorageDiagnosticsService } from './storage-diagnostics.service';
import { JwtGuard } from '../auth/guards/jwt.guard';
import { UnauthorizedException } from '@nestjs/common';
it('exposes only private no-store GET behind the JWT guard',async()=>{
  const status=jest.fn(async()=>({sampledAt:'2026-12-26T01:00:00Z'}));
  const history=jest.fn(async()=>({range:'1h'}));
  const module=await Test.createTestingModule({controllers:[StorageDiagnosticsController],providers:[{provide:StorageDiagnosticsService,useValue:{status,history}}]}).overrideGuard(JwtGuard).useValue({canActivate(ctx:any){const req=ctx.switchToHttp().getRequest();if(req.headers.authorization!=='Bearer synthetic')throw new UnauthorizedException();req.user={userId:1,sessionVersion:'1'};return true;}}).compile();
  const app=module.createNestApplication();await app.init();
  try{
    await request(app.getHttpServer()).get('/admin/storage-diagnostics').expect(401);
    expect(status).not.toHaveBeenCalled();
    await request(app.getHttpServer()).post('/admin/storage-diagnostics').set('Authorization','Bearer synthetic').expect(404);
    await request(app.getHttpServer()).get('/admin/storage-diagnostics').set('Authorization','Bearer synthetic').expect(200).expect('Cache-Control','private, no-store');
    expect(status).toHaveBeenCalledTimes(1);
    await request(app.getHttpServer()).get('/admin/storage-diagnostics/history?range=1h').expect(401);
    expect(history).not.toHaveBeenCalled();
    await request(app.getHttpServer()).get('/admin/storage-diagnostics/history?range=1h').set('Authorization','Bearer synthetic').expect(200).expect('Cache-Control','private, no-store');
    expect(history).toHaveBeenCalledWith({userId:1,sessionVersion:'1'},'1h');
  }finally{await app.close();}
});
