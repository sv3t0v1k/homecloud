import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { StorageAnalyzerService } from './storage-analyzer.service';
import { StorageLocationEntity, LEGACY_STORAGE_LOCATION } from '../entities/storage-location.entity';
import { UserEntity, UserRole } from '../entities/user.entity';
import { FolderEntity } from '../entities/folder.entity';
import { FileEntity } from '../entities/file.entity';
import { ShareLinkEntity } from '../entities/share-link.entity';
import { RefreshTokenEntity } from '../entities/refresh-token.entity';
import { SearchMetadataIndexes1792833500000 } from '../migrations/1792833500000-SearchMetadataIndexes';
import { StorageAnalyzerIndexes1792833800000 } from '../migrations/1792833800000-StorageAnalyzerIndexes';
import { FileVersionHistoryReader } from './file-version-history.reader';
import { assertVisibleAncestors } from '../files/file-visibility';

const url=process.env.HOMECLOUD_TEST_DATABASE_URL;
const pg=url?describe:describe.skip;
pg('storage analyzer on PostgreSQL',()=>{
  let admin:DataSource, db:DataSource, service:StorageAnalyzerService;
  const schema='storage_analyzer_'+randomUUID().replace(/-/g,'');
  const actor={userId:1,email:'one@example.com',sessionVersion:'1'};
  const other={userId:2,email:'two@example.com',sessionVersion:'1'};
  const sha='a'.repeat(64), another='b'.repeat(64), gen=randomUUID();
  beforeAll(async()=>{
    admin=await new DataSource({type:'postgres',url}).initialize();
    await admin.query(`CREATE SCHEMA "${schema}"`);
    db=await new DataSource({type:'postgres',url,schema,synchronize:true,extra:{options:`-c search_path=${schema}`},entities:[StorageLocationEntity,UserEntity,FolderEntity,FileEntity,ShareLinkEntity,RefreshTokenEntity]}).initialize();
    await db.getRepository(StorageLocationEntity).save(LEGACY_STORAGE_LOCATION);
    await db.query('INSERT INTO users (id,email,password,"storageQuota","storageUsed",role) VALUES (1,$1,$3,1000,70,$4),(2,$2,$3,1000,20,$5)',[actor.email,other.email,'unused',UserRole.USER,UserRole.ADMIN]);
    await db.query('CREATE TABLE upload_sessions ("userId" int,"totalSize" bigint,status text); CREATE TABLE file_copy_operations ("userId" int,bytes bigint,state text)');
    await db.query('INSERT INTO upload_sessions VALUES (1,5,\'uploading\'); INSERT INTO file_copy_operations VALUES (1,3,\'reserved\')');
    await db.query('INSERT INTO folders (id,name,"userId","isDeleted","parentId") VALUES (10,\'visible\',1,false,NULL),(11,\'trash\',1,true,NULL),(12,\'child\',1,false,11),(13,\'missing mirror\',1,false,NULL)');
    await db.query('INSERT INTO files (id,name,"userId","isFolder","folderId","isDeleted","parentId") VALUES (100,\'visible\',1,true,10,false,NULL),(101,\'trash\',1,true,11,true,NULL),(102,\'child\',1,true,12,false,11)');
    for(const [id,owner,name,size,hash,parent,deleted,contentSize] of [
      [1,1,'original',10,sha,null,false,10],[2,1,'copy',10,sha,10,false,10],[3,1,'different',10,another,null,false,10],
      [4,1,'legacy',10,null,null,false,null],[5,1,'trash hidden',10,sha,12,false,10],[6,1,'missing mirror hidden',10,sha,13,false,10],
      [7,1,'wrong size',10,sha,null,false,9],[8,1,'zero A',0,sha,null,false,0],[9,1,'zero B',0,sha,null,false,0],
      [20,2,'other private',10,sha,null,false,10],[21,2,'other private 2',10,another,null,false,10],
    ] as const){
      await db.query('INSERT INTO files (id,name,"userId",size,"mimeType",checksum,"contentGeneration","contentSha256","contentSize","parentId","isDeleted","storageLocationId","relativeObjectKey","storagePath") VALUES ($1,$2,$3,$4,\'image/png\',$5,$6,$7,$8,$9,$10,$11,$12,$13)',[id,name,owner,size,sha,hash?gen:null,hash,contentSize,parent,deleted,LEGACY_STORAGE_LOCATION.id,'k'+id,'/private/'+id]);
    }
    const runner=db.createQueryRunner();
    await runner.connect();try{await new SearchMetadataIndexes1792833500000().up(runner);await new StorageAnalyzerIndexes1792833800000().up(runner);}finally{await runner.release();}
    service=new StorageAnalyzerService(db);
  });
  afterAll(async()=>{
    if(db?.isInitialized)await db.destroy();
    if(admin?.isInitialized){await admin.query(`DROP SCHEMA "${schema}" CASCADE`);await admin.destroy();}
  });
  it('classifies visible, trash and unclassified, reserves and verified coverage precisely without exposing identity',async()=>{
    const r=await service.personalSummary(actor);
    expect(r).toMatchObject({active:{count:'7',bytes:'50'},trash:{count:'1',bytes:'10'},unclassified:{count:'1',bytes:'10'},quota:{used:'70',reserved:'8',limit:'1000'},verified:{count:'5',bytes:'30'},unknown:{count:'2',bytes:'20'},duplicateExtraBytes:'10',history:null});
    expect(JSON.stringify(r)).not.toContain(sha);
    expect(JSON.stringify(r)).not.toContain('/private/');
  });
  it('returns only visible files in stable keyset order',async()=>{
    const page=await service.large(actor,{limit:'2'});
    expect(page.items.map(v=>v.id)).toEqual([7,4]);
    expect(page.next).toEqual({afterSize:'10',afterId:4});
    const second=await service.large(actor,{limit:'2',afterSize:'10',afterId:'4'});
    expect(second.items.map(v=>v.id)).toEqual([3,2]);
    expect(second.items[1].parentName).toBe('visible');
    expect(JSON.stringify(page)).not.toMatch(/sha256|checksum|private/i);
  });
  it('groups same digest AND size within visible owner scope only; membership probes are indistinguishable',async()=>{
    const page=await service.duplicates(actor,{limit:'1'});
    expect(page.items).toEqual([{representativeId:1,size:'10',count:'2',extraBytes:'10'}]);
    const second=await service.duplicates(actor,{limit:'1',afterExtra:'10',afterId:'1'});
    expect(second.items).toEqual([{representativeId:8,size:'0',count:'2',extraBytes:'0'}]);
    expect((await service.members(actor,1,{limit:'1'})).items.map(v=>v.id)).toEqual([1]);
    expect((await service.members(actor,1,{limit:'1',afterId:'1'})).items.map(v=>v.id)).toEqual([2]);
    for(const id of [3,4,5,6,7,20,999])await expect(service.members(actor,id,{})).rejects.toMatchObject({status:404});
    expect((await service.duplicates(other,{})).items).toEqual([]);
  });
  it('matches canonical ancestor visibility at mismatched mirrors, ownership boundaries and the depth limit',async()=>{
    await db.query(`INSERT INTO folders (id,name,"userId","isDeleted","parentId") VALUES
      (14,'root mirror mismatch',1,false,NULL),(15,'child mirror mismatch',1,false,10),
      (17,'foreign root',2,false,NULL),(16,'foreign parent',1,false,17),(18,'foreign mirror',1,false,NULL)`);
    await db.query(`INSERT INTO files (id,name,"userId","isFolder","folderId","isDeleted","parentId") VALUES
      (114,'root mismatched mirror',1,true,14,false,10),(115,'child mismatched mirror',1,true,15,false,NULL),
      (117,'foreign root mirror',2,true,17,false,NULL),(116,'foreign parent mirror',1,true,16,false,17),
      (118,'foreign owner mirror',2,true,18,false,NULL)`);
    await db.query(`INSERT INTO folders (id,name,"userId","isDeleted","parentId")
      SELECT n,'depth-'||n,1,false,CASE WHEN n=1000 THEN NULL ELSE n-1 END FROM generate_series(1000,1256) n`);
    await db.query(`INSERT INTO files (id,name,"userId","isFolder","folderId","isDeleted","parentId")
      SELECT n+5000,'depth mirror-'||n,1,true,n,false,CASE WHEN n=1000 THEN NULL ELSE n-1 END FROM generate_series(1000,1256) n`);
    const samples=[[50,14],[51,15],[52,16],[53,18],[54,1255],[55,1256]] as const;
    try{
      for(const [id,parent] of samples)await db.query(`INSERT INTO files
        (id,name,"userId",size,"mimeType",checksum,"contentGeneration","contentSha256","contentSize","parentId","isDeleted","storageLocationId","relativeObjectKey","storagePath")
        VALUES ($1,$2,1,10,'image/png',$3::text,$4,$3::text,10,$5,false,$6,$7,$8)`,
        [id,'visibility-'+id,sha,gen,parent,LEGACY_STORAGE_LOCATION.id,'k'+id,'/private/'+id]);
      for(const [id,parent] of samples){
        const canonical=assertVisibleAncestors(db.manager,actor.userId,parent);
        if(id===54)await expect(canonical).resolves.toBeUndefined();
        else await expect(canonical).rejects.toMatchObject({status:404});
      }
      const summary=await service.personalSummary(actor);
      expect(summary).toMatchObject({active:{count:'8',bytes:'60'},trash:{count:'1',bytes:'10'},unclassified:{count:'6',bytes:'60'},verified:{count:'6',bytes:'40'},duplicateExtraBytes:'20'});
      expect((await service.large(actor,{limit:'50'})).items.map(v=>v.id)).toEqual([54,7,4,3,2,1,9,8]);
      expect((await service.duplicates(actor,{})).items[0]).toEqual({representativeId:1,size:'10',count:'3',extraBytes:'20'});
      expect((await service.members(actor,1,{})).items.map(v=>v.id)).toEqual([1,2,54]);
      for(const hidden of [50,51,52,53,55])await expect(service.members(actor,hidden,{})).rejects.toMatchObject({status:404});
      const aggregate=await service.adminSummary(other);
      expect(aggregate).toMatchObject({active:{count:'10',bytes:'80'},unclassified:{count:'6',bytes:'60'}});
      expect(aggregate.locations.find(v=>v.state==='active')?.bytes).toBe('80');
    }finally{
      await db.query('DELETE FROM files WHERE id BETWEEN 50 AND 55 OR id BETWEEN 114 AND 118 OR id BETWEEN 6000 AND 6256');
      await db.query('DELETE FROM folders WHERE id BETWEEN 14 AND 18 OR id BETWEEN 1000 AND 1256');
    }
  });
  it('rejects malformed or nonscalar parameters and user/role override',async()=>{
    for(const raw of [{limit:'0'},{limit:'51'},{limit:['1']},{afterId:'1'},{afterSize:'1e2',afterId:'1'},{userId:'2'}])await expect(service.large(actor,raw)).rejects.toMatchObject({status:400});
    await expect(service.adminSummary(actor)).rejects.toMatchObject({status:403});
    const aggregate=await service.adminSummary(other);
    expect(aggregate.active.bytes).toBe('70');
    expect(JSON.stringify(aggregate)).not.toMatch(/other private|original|checksum|contentSha256|userId/);
    await expect(service.personalSummary(actor,{userId:'2'})).rejects.toMatchObject({status:400});
    await expect(service.adminSummary(other,{userId:'1'})).rejects.toMatchObject({status:400});
  });
  it('preserves aggregate BigInt values and refuses corrupt negative sizes',async()=>{
    await db.query('UPDATE files SET size=9007199254740991 WHERE id IN (20,21)');
    try{expect((await service.adminSummary(other)).active.bytes).toBe('18014398509482032');}
    finally{await db.query('UPDATE files SET size=10 WHERE id IN (20,21)');}
    await db.query('UPDATE files SET size=-1 WHERE id=4');
    try{await expect(service.personalSummary(actor)).rejects.toMatchObject({status:503});}
    finally{await db.query('UPDATE files SET size=10 WHERE id=4');}
  });
  it('sums only retained version rows, including trash, with owner scope; never adds history to duplicates',async()=>{
    await db.query('CREATE TABLE file_versions ("fileId" integer REFERENCES files(id),size bigint NOT NULL)');
    await db.query('INSERT INTO file_versions VALUES (1,7),(5,9),(20,13)');
    try{
      const history=new StorageAnalyzerService(db,new FileVersionHistoryReader());
      expect((await history.personalSummary(actor)).history).toEqual({count:'2',bytes:'16'});
      expect((await history.adminSummary(other)).history).toEqual({count:'3',bytes:'29'});
      expect((await history.duplicates(actor,{})).items).toHaveLength(2);
    }finally{await db.query('DROP TABLE file_versions');}
  });
  it('rejects revocation and demotion and reports history through the read-only integration boundary',async()=>{
    const history={read:async(manager:import('typeorm').EntityManager,ownerId:number|null)=>{
      expect((await manager.query('SHOW transaction_read_only'))[0].transaction_read_only).toBe('on');
      expect(ownerId).toBe(1);
      return {count:'2',bytes:'30'};
    }};
    expect((await new StorageAnalyzerService(db,history).personalSummary(actor)).history).toEqual({count:'2',bytes:'30'});
    await db.query('UPDATE users SET "legacyAccessRevoked"=true WHERE id=1');
    try{await expect(service.large(actor,{})).rejects.toMatchObject({status:401});}
    finally{await db.query('UPDATE users SET "legacyAccessRevoked"=false WHERE id=1');}
    await db.query("UPDATE users SET role='USER' WHERE id=2");
    try{await expect(service.adminSummary(other)).rejects.toMatchObject({status:403});}
    finally{await db.query("UPDATE users SET role='ADMIN' WHERE id=2");}
  });
});
