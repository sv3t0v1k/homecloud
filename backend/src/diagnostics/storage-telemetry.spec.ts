import { StorageTelemetry } from './storage-telemetry';
describe('passive storage telemetry',()=>{
  it('uses only complete seconds, real accepted bytes, and rolls out old samples',()=>{
    let now=0; const t=new StorageTelemetry(()=>now);
    t.bytes('intake',6000); t.bytes('durable',3000);
    expect(t.snapshot().intakeBytesPerSecond).toBeNull();
    now=60_000;
    expect(t.snapshot()).toMatchObject({intakeBytesPerSecond:100,durableBytesPerSecond:50,speedWindowSeconds:60});
    t.bytes('intake',12000); t.bytes('intake',-1); t.bytes('durable',NaN);
    now=61_000;
    expect(t.snapshot()).toMatchObject({intakeBytesPerSecond:200,durableBytesPerSecond:0});
    now=121_000;expect(t.snapshot()).toMatchObject({intakeBytesPerSecond:0,durableBytesPerSecond:0});
  });
  it('categorizes known storage endpoints only, drops unknown routes and expires events',()=>{
    let now=0;const t=new StorageTelemetry(()=>now);
    t.http('POST','/api/v1/uploads/session/:uploadId/chunk',429);
    t.http('POST','/api/v1/uploads/session/:uploadId/complete',503);
    t.http('POST','/api/v1/sharing/public/:token/uploads/session/:uploadId/chunk',409);
    t.http('GET','/api/v1/external-library-downloads/:ticket',499);
    t.http('POST','/api/v1/uploads/session/private-name/chunk',500);
    t.http('GET','/api/v1/admin/storage-diagnostics',500);
    t.http('POST','/api/v1/uploads/session/:uploadId/chunk',200);
    now=1000;
    expect(t.snapshot().errors).toEqual({invalid:0,limit:0,conflict:1,busy:1,unavailable:1,interrupted:1,server:0});
    expect(JSON.stringify(t.snapshot())).not.toMatch(/private-name|token|uploadId/);
    now=301_000;expect(Object.values(t.snapshot().errors).reduce((a,b)=>a+b,0)).toEqual(0);
  });
});
