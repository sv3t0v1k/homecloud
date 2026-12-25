import { StorageService } from '../storage/storage.service';
import { LEGACY_STORAGE_ID } from '../storage/storage-mount-registry';
import { SSD_UPLOAD_WORKSPACE_ID } from '../entities/upload-workspace.entity';
it('does not pin or report the same filesystem as both HDD and SSD',()=>{
  const service=Object.create(StorageService.prototype) as any;
  const pins=new Map([[LEGACY_STORAGE_ID,'[42,1]'],[SSD_UPLOAD_WORKSPACE_ID,'[42,2]']]);
  const inspect=jest.fn();const mounts={inspect,approved:(id:string)=>({id,root:'/synthetic'}),pinnedFingerprint:(id:string)=>{const pin=pins.get(id);if(!pin)throw Error();return pin;}};
  Object.assign(service,{registry:{mounts},ssdBinding:{},configService:{get:()=>true}});
  expect(service.diagnosticsAuthority()).toMatchObject({hdd:{fingerprint:'[42,1]'},ssd:null,ssdConfigured:true,ssdEnabled:true});
  pins.set(SSD_UPLOAD_WORKSPACE_ID,'[43,2]');expect(service.diagnosticsAuthority()).toMatchObject({ssd:{fingerprint:'[43,2]'}});
  pins.delete(SSD_UPLOAD_WORKSPACE_ID);expect(service.diagnosticsAuthority()).toMatchObject({ssd:null});
  expect(inspect).not.toHaveBeenCalled();
});
