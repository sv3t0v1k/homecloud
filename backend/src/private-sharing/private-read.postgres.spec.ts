import {randomUUID,createHash} from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {INestApplication,ExecutionContext,UnauthorizedException} from "@nestjs/common";
import {Test} from "@nestjs/testing";
import {ConfigService} from "@nestjs/config";
import {DataSource} from "typeorm";
import request from "supertest";
import appDataSource from "../data-source";
import {JwtGuard} from "../auth/guards/jwt.guard";
import {StorageService} from "../storage/storage.service";
import {LEGACY_STORAGE_ID} from "../storage/storage-placement";
import {PrivateSharingService} from "./private-sharing.service";
import {PrivateReadController} from "./private-read.controller";
import {OfficePreviewBroker,officePreviews} from "../previews/office-preview";
import {PrivateReadService} from "./private-read.service";

const databaseUrl=process.env.HOMECLOUD_TEST_DATABASE_URL;
const pg=databaseUrl&&process.platform==="linux"?describe:describe.skip;
pg("Private read grants — HTTP + PG16 + secure original FD",()=>{
  let admin:DataSource,db:DataSource,app:INestApplication,sharing:PrivateSharingService,storage:StorageService;
  let schema:string,root:string,grantId:string,filename:string;
  const family=randomUUID(),otherFamily=randomUUID(),ownerFamily=randomUUID();
  const bytes=Buffer.from("Scoped native file content\n");
  const actor=(id:number)=>({userId:id,email:`u${id}@example.test`,sessionVersion:"1",authFamilyId:id===1?ownerFamily:id===2?family:otherFamily});
  const config=()=>new ConfigService({NODE_ENV:"test",STORAGE_PATH:root});
  beforeAll(async()=>{
    schema="private_read_"+randomUUID().replace(/-/g,"");
    root=fs.mkdtempSync(path.join(os.tmpdir(),"private-read-test-"));
    await fs.promises.mkdir(path.join(root,"1"));
    await fs.promises.mkdir(path.join(root,".tmp"));
    filename=path.join(root,"1","proof.bin");
    fs.writeFileSync(filename,bytes);
    admin=await new DataSource({type:"postgres",url:databaseUrl}).initialize();
    await admin.query(`CREATE SCHEMA "${schema}"`);
    db=await new DataSource({type:"postgres",url:databaseUrl,schema,entities:appDataSource.options.entities, migrations:appDataSource.options.migrations,extra:{options:`-c search_path=${schema}`}}).initialize();
    const oldRoot=process.env.STORAGE_PATH,oldTestRoot=process.env.HOMECLOUD_TEST_STORAGE_PATH;process.env.STORAGE_PATH=root;process.env.HOMECLOUD_TEST_STORAGE_PATH=root;
    try{await db.runMigrations()}finally{if(oldRoot===undefined)delete process.env.STORAGE_PATH;else process.env.STORAGE_PATH=oldRoot;if(oldTestRoot===undefined)delete process.env.HOMECLOUD_TEST_STORAGE_PATH;else process.env.HOMECLOUD_TEST_STORAGE_PATH=oldTestRoot;}
    await db.query('INSERT INTO users(id,email,password,name) VALUES (1,$1,\'fixture\',\'Owner\'),(2,$2,\'fixture\',\'Recipient\'),(3,$3,\'fixture\',\'Other\')',[actor(1).email,actor(2).email,actor(3).email]);
    for(const id of [1,2,3])await db.query('INSERT INTO refresh_tokens(user_id,token_hash,"authFamilyId",expires_at) VALUES($1,$2,$3,now()+interval \'1 hour\')',[id,randomUUID(),actor(id).authFamilyId]);
    await db.query('INSERT INTO files(id,name,"userId","storagePath","storageLocationId","relativeObjectKey",size,"mimeType") VALUES(1,\'proof.bin\',1,$1,$2,\'1/proof.bin\',$3,\'application/octet-stream\'),(2,\'other.bin\',1,$4,$2,\'1/other.bin\',1,\'application/octet-stream\')',[filename,LEGACY_STORAGE_ID,bytes.length,path.join(root,'1','other.bin')]);
    sharing=new PrivateSharingService(db);
    // Use the compiled runtime storage worker, not a pathname mock.
    const compiled=await import(path.join(process.cwd(),"dist/storage/storage.service.js"));
    storage=new compiled.StorageService(config());
    const module=await Test.createTestingModule({controllers:[PrivateReadController],providers:[
      PrivateReadService,{provide:ConfigService,useValue:config()},{provide:PrivateSharingService,useValue:sharing},{provide:StorageService,useValue:storage}
    ]}).overrideGuard(JwtGuard).useValue({canActivate(ctx:ExecutionContext){
      const req=ctx.switchToHttp().getRequest();const id=Number(req.headers.authorization);
      if(![1,2,3].includes(id))throw new UnauthorizedException();req.user=actor(id);return true;
    }}).compile();
    app=module.createNestApplication();app.setGlobalPrefix("api/v1");await app.init();
  },60000);
  beforeEach(async()=>{
    await db.query('UPDATE refresh_tokens SET revoked=false; UPDATE users SET "isActive"=true');
    await db.query('UPDATE files SET name=\'proof.bin\', "isDeleted"=false, "mimeType"=\'application/octet-stream\',size=$1,"contentGeneration"=NULL WHERE id=1',[bytes.length]);
    await db.query('TRUNCATE private_share_grants');
    fs.writeFileSync(filename,bytes);
    grantId=(await sharing.create(actor(1),{fileId:1,recipientEmail:actor(2).email})).id;
  });
  afterAll(async()=>{
    if(app)await app.close();else if(storage)await storage.onModuleDestroy();
    if(db?.isInitialized)await db.destroy();
    if(admin?.isInitialized){await admin.query(`DROP SCHEMA "${schema}" CASCADE`);await admin.destroy()}
    if(root)fs.rmSync(root,{recursive:true,force:true});
  });
  const prefix=()=>`/api/v1/private-shares/${grantId}/files/1`;
  const prepare=(purpose="download",id=2)=>request(app.getHttpServer()).post(prefix()+"/prepare").set("Authorization",String(id)).send({purpose});
  const read=(route:string,cookie?:string)=>{const req=request(app.getHttpServer()).get(route);return cookie?req.set("Cookie",cookie):req};
  async function session(purpose="download"){
    const response=await prepare(purpose).expect(200);
    expect(response.body.contentPath).toBe(prefix().replace('/api/v1','')+"/"+response.body.sessionId+"/content");
    const cookies=response.headers["set-cookie"] as unknown as string[];
    expect(cookies[0]).toContain("HttpOnly");expect(cookies[0]).toContain("SameSite=Strict");
    const cookie=cookies[0].split(";")[0];
    expect(JSON.stringify(response.body)).not.toContain(cookie.split("=")[1]);
    return {route:"/api/v1"+response.body.contentPath,cookie};
  }
  it("uses native attachment and private cookies, exact SHA, HEAD/range and no copied-URL access",async()=>{
    const s=await session();
    await read(s.route).expect(404);
    await read(s.route,s.cookie).set("Sec-Fetch-Site","cross-site").expect(404);
    await read(s.route,s.cookie).set("Sec-Fetch-Site","same-site").expect(404);
    await read(s.route,s.cookie+"; "+s.cookie).expect(404);
    await read(s.route,s.cookie).set("Origin","https://unrelated.test").expect(404);
    const head=await request(app.getHttpServer()).head(s.route).set("Cookie",s.cookie).expect(200);
    expect(head.headers["content-length"]).toBe(String(bytes.length));
    const full=await read(s.route,s.cookie).expect(200);
    expect(full.headers["content-disposition"]).toMatch(/^attachment;/);
    expect(createHash("sha256").update(full.body).digest("hex")).toBe(createHash("sha256").update(bytes).digest("hex"));
    const partial=await read(s.route,s.cookie).set("Range","bytes=4-8").set("If-Range",head.headers.etag).expect(206);
    expect(partial.body).toEqual(bytes.subarray(4,9));
    await read(s.route,s.cookie).set("Range","bytes=999-1000").expect(416);
    await read(s.route.replace("/files/1/","/files/2/"),s.cookie).expect(404);
    await prepare("download",3).expect(404);
  });
  it("denies future reads after revoke/regrant, logout, disable, trash, content changes",async()=>{
    const first=await session();await sharing.revoke(actor(1),grantId);
    await read(first.route,first.cookie).expect(404);
    grantId=(await sharing.create(actor(1),{fileId:1,recipientEmail:actor(2).email})).id;
    const second=await session();await db.query('UPDATE refresh_tokens SET revoked=true WHERE user_id=2');
    await read(second.route,second.cookie).expect(404);
    await db.query('UPDATE refresh_tokens SET revoked=false WHERE user_id=2');
    await db.query('UPDATE users SET "isActive"=false WHERE id=1');await read(second.route,second.cookie).expect(404);
    await db.query('UPDATE users SET "isActive"=true WHERE id=1');
    await db.query('UPDATE files SET "isDeleted"=true WHERE id=1');await read(second.route,second.cookie).expect(404);
    await db.query('UPDATE files SET "isDeleted"=false,"contentGeneration"=$1 WHERE id=1',[randomUUID()]);
    await read(second.route,second.cookie).expect(404);
  });
  it("serves bounded literal text and safe PDF with session revocation",async()=>{
    fs.writeFileSync(filename,"<b>literal</b>\n");
    await db.query('UPDATE files SET "mimeType"=\'text/plain\',size=$1 WHERE id=1',[fs.statSync(filename).size]);
    const text=await session("preview");
    const result=await read(text.route,text.cookie).expect(200);
    expect(result.headers["content-type"]).toMatch(/^text\/plain/);
    expect(result.text).toBe("<b>literal</b>\n");
    await request(app.getHttpServer()).post(text.route.replace("/content","/renew")).set("Authorization","2").set("Cookie",text.cookie).expect(200);
    await request(app.getHttpServer()).post(text.route.replace("/content","/renew")).set("Authorization","3").set("Cookie",text.cookie).expect(404);
    await request(app.getHttpServer()).delete(text.route.replace("/content","/session")).set("Authorization","2").set("Cookie",text.cookie).expect(204);
    await read(text.route,text.cookie).expect(404);
    const pdf="%PDF-1.7\nxref\n0 1\n0000000000 65535 f \ntrailer\n<< /Size 1 >>\nstartxref\n9\n%%EOF\n";
    fs.writeFileSync(filename,pdf);
    await db.query('UPDATE files SET "mimeType"=\'application/pdf\',size=$1 WHERE id=1',[fs.statSync(filename).size]);
    const preview=await session("preview");
    const head=await request(app.getHttpServer()).head(preview.route).set("Cookie",preview.cookie).expect(200);
    expect(head.headers["content-type"]).toBe("application/pdf");
    await read(preview.route,preview.cookie).set("Range","bytes=0-8").expect(206);
    await sharing.revoke(actor(1),grantId);
    await read(preview.route,preview.cookie).expect(404);
    await request(app.getHttpServer()).post(preview.route.replace("/content","/renew")).set("Authorization","2").set("Cookie",preview.cookie).expect(404);
  });
  it("checks a scoped office conversion again after render; never returns a stale raster PDF",async()=>{
    fs.writeFileSync(filename,"synthetic-office-source");
    await db.query('UPDATE files SET name=\'proof.docx\',size=$1 WHERE id=1',[fs.statSync(filename).size]);
    const pdf=Buffer.from("%PDF-1.7\nfixture raster only");
    let revokeDuringRender=false;
    const broker=new OfficePreviewBroker(async(data,kind)=>{
      expect(data.toString()).toBe("synthetic-office-source");expect(kind).toBe("docx");
      if(revokeDuringRender)await sharing.revoke(actor(1),grantId);
      return pdf;
    });
    const spy=jest.spyOn(officePreviews,"get").mockImplementation((capture,recheck,signal)=>broker.get(capture,recheck,signal));
    try{
      const first=await session("preview");
      const response=await read(first.route,first.cookie).expect(200);
      expect(response.body).toEqual(pdf);
      await sharing.revoke(actor(1),grantId);
      await read(first.route,first.cookie).expect(404);
      grantId=(await sharing.create(actor(1),{fileId:1,recipientEmail:actor(2).email})).id;
      revokeDuringRender=true;
      await prepare("preview").expect(404);
      expect(spy).toHaveBeenCalledTimes(2);
    }finally{spy.mockRestore();}
  });
  it("waits behind the owner lock and rejects a new admission after committed revocation",async()=>{
    const s=await session();
    const runner=db.createQueryRunner();await runner.connect();await runner.startTransaction();
    try{
      await runner.query("SELECT id FROM users WHERE id=1 FOR UPDATE");
      const waiting=read(s.route,s.cookie).then(response=>response.status);
      await new Promise(resolve=>setTimeout(resolve,80));
      await runner.query('UPDATE private_share_grants SET "revokedAt"=clock_timestamp() WHERE id=$1',[grantId]);await runner.commitTransaction();
      expect(await waiting).toBe(404);
    }finally{if(runner.isTransactionActive)await runner.rollbackTransaction();await runner.release();}
  });
  it("rejects unsupported preview and never returns arbitrary content as HTML",async()=>{
    fs.writeFileSync(filename,"<html><script>alert(1)</script></html>");
    await db.query('UPDATE files SET "mimeType"=\'text/html\',size=$1 WHERE id=1',[fs.statSync(filename).size]);
    await prepare("preview").expect(415);
  });
});
