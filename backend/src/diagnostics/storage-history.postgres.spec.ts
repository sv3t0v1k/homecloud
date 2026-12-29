import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { CreateStorageHistorySamples1792834300000 } from '../migrations/1792834300000-CreateStorageHistorySamples';
import { StorageHistoryStore } from './storage-history-store';

const url=process.env.HOMECLOUD_TEST_DATABASE_URL;
(url?describe:describe.skip)('storage history real PostgreSQL',()=>{
  let admin:DataSource;let ds:DataSource;let store:StorageHistoryStore;
  const schema="storage_history_"+randomUUID().replace(/-/g,"");
  const minute=30_000_000;
  beforeAll(async()=>{
    admin=await new DataSource({type:'postgres',url}).initialize();
    await admin.query('CREATE SCHEMA "'+schema+'"');
    ds=await new DataSource({type:'postgres',url,entities:[],synchronize:false,extra:{options:'-c search_path='+schema}}).initialize();
    const runner=ds.createQueryRunner();
    await new CreateStorageHistorySamples1792834300000().up(runner);
    await runner.release();
    store=new StorageHistoryStore(ds);
  });
  afterAll(async()=>{if(ds?.isInitialized)await ds.destroy();if(admin?.isInitialized){await admin.query('DROP SCHEMA "'+schema+'" CASCADE');await admin.destroy();}});
  it('stores first observation, purges old/future data, keeps null transfer vs measured zero',async()=>{
    const sample={minute,observedSeconds:60,intakeBytes:0,durableBytes:123,cpuPercent:50,rssBytes:456};
    await store.save(minute,sample);
    await store.save(minute,{...sample,durableBytes:999});
    await store.save(minute+1,{...sample,minute:minute+1,intakeBytes:null,durableBytes:null});
    expect(await store.read(minute+1,60)).toEqual([sample,{...sample,minute:minute+1,intakeBytes:null,durableBytes:null}]);
    await store.save(minute,null);
    expect(await store.read(minute+1,60)).toEqual([sample]);
    await store.save(minute+10080,null);
    expect(await store.read(minute+10080,10080)).toEqual([]);
  });
  it('uses the database boundary to prevent out-of-range or split-null samples',async()=>{
    const sample={minute,observedSeconds:1,intakeBytes:null,durableBytes:0,cpuPercent:50,rssBytes:456};
    await expect(store.save(minute,sample)).rejects.toThrow();
    expect(await store.read(minute,60)).toEqual([]);
  });
});
