import { ExternalLibrariesService } from '../external-libraries/external-libraries.service';
describe('passive NAS diagnostics',()=>{
  it('uses existing probe evidence only, then ages to unknown without another probe',async()=>{
    const service=Object.create(ExternalLibrariesService.prototype) as any;
    const probe=jest.fn(async()=>undefined);
    const rows=[{identity:'private-source-one',source:{version:2},client:{probe}},{identity:'private-source-two',source:{version:3},client:null}];
    Object.assign(service,{sources:new Map([['private-local',{}]]), recentNfsProbe:new Map(), appendCatalogue:{},nfsRegistry:{sources:new Map(rows.map(row=>[row.identity,row])),client:()=>({probe}),registered:(identity:string)=>rows.find(row=>row.identity===identity)}});
    const time=jest.spyOn(Date,'now').mockReturnValue(1000);
    try{
      expect(service.storageDiagnostics()).toMatchObject({localConfigured:1,nasConfigured:2,readOnly:1,appendConfigured:1,available:0,unavailable:1,unknown:1});
      expect(probe).not.toHaveBeenCalled();
      await service.probeNfs(rows[0].identity);
      expect(service.storageDiagnostics()).toMatchObject({available:1,unavailable:1,unknown:0});
      expect(JSON.stringify(service.storageDiagnostics())).not.toContain('private-source');
      time.mockReturnValue(122_000);expect(service.storageDiagnostics()).toMatchObject({available:0,unknown:1});
      expect(probe).toHaveBeenCalledTimes(1);
    }finally{time.mockRestore();}
  });
});
