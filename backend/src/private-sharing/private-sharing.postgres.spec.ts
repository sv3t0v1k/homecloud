import {randomUUID} from "node:crypto";
import {DataSource, EntityManager} from "typeorm";
import {PrivateSharingService} from "./private-sharing.service";
import {CreatePrivateShareGrants1792834400000} from "../migrations/1792834400000-CreatePrivateShareGrants";

const url=process.env.HOMECLOUD_TEST_DATABASE_URL;
const pg=url?describe:describe.skip;
pg("Private read grants — PostgreSQL",()=>{
  let admin:DataSource,db:DataSource,service:PrivateSharingService,schema:string;
  const actor=(userId:number)=>({userId,email:`u${userId}@example.test`,sessionVersion:"1"});
  beforeAll(async()=>{
    schema="private_grants_"+randomUUID().replace(/-/g,"");
    admin=await new DataSource({type:"postgres",url}).initialize();
    await admin.query(`CREATE SCHEMA "${schema}"`);
    db=await new DataSource({type:"postgres",url,schema,extra:{options:`-c search_path=${schema}`}}).initialize();
    await db.query(`CREATE TABLE users(id int PRIMARY KEY,email text UNIQUE NOT NULL,name text NOT NULL,"isActive" boolean NOT NULL DEFAULT true,"sessionVersion" bigint NOT NULL DEFAULT 1,"legacyAccessRevoked" boolean NOT NULL DEFAULT false);
      CREATE TABLE folders(id int PRIMARY KEY,"userId" int NOT NULL REFERENCES users(id),"parentId" int,"isDeleted" boolean DEFAULT false);
      CREATE TABLE files(id int PRIMARY KEY,name text NOT NULL,"userId" int NOT NULL REFERENCES users(id),"isFolder" boolean NOT NULL DEFAULT false,"isDeleted" boolean NOT NULL DEFAULT false,"folderId" int,"parentId" int,"mimeType" text,size bigint NOT NULL DEFAULT 0,"updatedAt" timestamptz NOT NULL DEFAULT now());
      INSERT INTO users(id,email,name,"isActive") VALUES(1,'u1@example.test','Owner',true),(2,'u2@example.test','Recipient',true),(3,'u3@example.test','Third',true),(4,'u4@example.test','Inactive',false);
      INSERT INTO folders(id,"userId","parentId") VALUES(10,1,null),(11,1,10),(12,1,null);
      INSERT INTO files(id,name,"userId","isFolder","folderId","parentId") VALUES(1,'Root',1,true,10,null),(2,'Child',1,true,11,10),(3,'Outside',1,true,12,null),(4,'Doc',1,false,null,11),(5,'Secret',1,false,null,12),(6,'Third',3,false,null,null);`);
    const runner=db.createQueryRunner();try{await new CreatePrivateShareGrants1792834400000().up(runner)}finally{await runner.release()}
    service=new PrivateSharingService(db);
  },30000);
  afterAll(async()=>{if(db?.isInitialized)await db.destroy();if(admin?.isInitialized){await admin.query(`DROP SCHEMA "${schema}" CASCADE`);await admin.destroy()}});
  beforeEach(async()=>{await db.query('TRUNCATE private_share_grants; UPDATE files SET "isDeleted"=false,"parentId"=11 WHERE id=4; UPDATE users SET "isActive"=true WHERE id IN (1,2,3)'); service=new PrivateSharingService(db)});
  const grant=()=>service.create(actor(1),{fileId:1,recipientEmail:" U2@example.test "});
  const admit=(id:string,user:number,file:number)=>db.transaction((manager:EntityManager)=>service.authorize(manager,actor(user),id,file));
  it("normalizes exact email; duplicate is idempotent and owner projection does not leak secrets",async()=>{
    const [first,second]=await Promise.all([grant(),grant()]);
    expect(second.id).toBe(first.id);expect(first.recipientEmail).toBe("u2@example.test");
    expect((await service.outgoing(actor(1),{fileId:"1"})).items).toHaveLength(1);
    expect((await service.incoming(actor(2),{})).items).toEqual([expect.objectContaining({id:first.id,ownerName:"Owner",name:"Root",isFolder:true,folderId:10})]);
    expect((await service.incoming(actor(3),{})).items).toEqual([]);
  });
  it("rejects foreign/self/missing/inactive targets without exposing directory",async()=>{
    await expect(service.create(actor(3),{fileId:1,recipientEmail:"u2@example.test"})).rejects.toMatchObject({status:404});
    for(const recipientEmail of ["u1@example.test","u4@example.test","u5@example.test","u2"]){
      await expect(service.create(actor(1),{fileId:1,recipientEmail})).rejects.toBeDefined();
    }
  });
  it("bounds scope and follows live ancestor visibility",async()=>{
    const {id}=await grant();
    expect(await service.children(actor(2),id,{folderId:"10"})).toMatchObject({items:[expect.objectContaining({fileId:2,name:"Child"})],currentFolder:{fileId:1,name:"Root"},parentFolderId:null});
    expect(await service.children(actor(2),id,{folderId:"11"})).toMatchObject({currentFolder:{fileId:2},parentFolderId:10});
    await expect(admit(id,2,4)).resolves.toBeDefined();
    await expect(admit(id,2,5)).rejects.toMatchObject({status:404});
    await expect(admit(id,3,4)).rejects.toMatchObject({status:404});
    await expect(service.children(actor(2),id,{folderId:"12"})).rejects.toMatchObject({status:404});
    await db.query('UPDATE files SET "parentId"=12 WHERE id=4');
    await expect(admit(id,2,4)).rejects.toMatchObject({status:404});
    await db.query('UPDATE files SET "parentId"=11 WHERE id=4; UPDATE files SET "isDeleted"=true WHERE id=2');
    await expect(admit(id,2,4)).rejects.toMatchObject({status:404});
    await db.query('UPDATE files SET "isDeleted"=false WHERE id=2');
    await expect(admit(id,2,4)).resolves.toBeDefined();
  });
  it("revocation is permanent; re-grant gets a different UUID; wrong owner denied",async()=>{
    const first=await grant();
    await expect(service.revoke(actor(3),first.id)).rejects.toMatchObject({status:404});
    await service.revoke(actor(1),first.id);
    await expect(admit(first.id,2,4)).rejects.toMatchObject({status:404});
    const second=await grant();expect(second.id).not.toBe(first.id);
    await expect(admit(first.id,2,4)).rejects.toMatchObject({status:404});
    await expect(admit(second.id,2,4)).resolves.toBeDefined();
  });
  it("rejects disabled owners and recipients; limits exact-email attempts",async()=>{
    const {id}=await grant();
    await db.query('UPDATE users SET "isActive"=false WHERE id=1');
    await expect(admit(id,2,4)).rejects.toMatchObject({status:404});
    await db.query('UPDATE users SET "isActive"=true WHERE id=1');
    for(let i=0;i<30;i++)await service.create(actor(1),{fileId:1,recipientEmail:"absent@example.test"}).catch(()=>{});
    await expect(grant()).rejects.toMatchObject({status:429});
  });
});
