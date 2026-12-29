import {randomUUID,createHash} from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import {performance} from "node:perf_hooks";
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
  let schema:string,root:string,grantId:string,filename:string,origin:string;
  let reader:PrivateReadService;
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
    reader=module.get(PrivateReadService);app=module.createNestApplication();app.setGlobalPrefix("api/v1");await app.listen(0,"127.0.0.1");origin=await app.getUrl();
  },60000);
  beforeEach(async()=>{
    for(const id of reader["sessions"].keys())reader["clear"](id);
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
    const alias=`/uploads/session/hc-private-v1-${grantId}.1.${response.body.sessionId}`;
    expect(response.body.contentPath).toBe(alias+"/complete");
    const cookies=response.headers["set-cookie"] as unknown as string[];
    expect(cookies[0]).toContain("HttpOnly");expect(cookies[0]).toContain("SameSite=Strict");
    expect(cookies[0]).toContain("Path=/api/v1"+alias+";");
    const cookie=cookies[0].split(";")[0];
    expect(JSON.stringify(response.body)).not.toContain(cookie.split("=")[1]);
    return {route:prefix()+"/"+response.body.sessionId+"/content",cookie,alias:"/api/v1"+alias};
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
    const mismatched=await read(s.route,s.cookie).set("Range","bytes=4-8").set("If-Range",'"mismatch"').expect(200);
    expect(mismatched.body).toEqual(bytes);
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
    const renewed=await request(app.getHttpServer()).post(text.route.replace("/content","/renew")).set("Authorization","2").set("Cookie",text.cookie).expect(200);
    expect(renewed.headers["set-cookie"][0]).toContain("Path="+text.alias+";");
    await request(app.getHttpServer()).post(text.route.replace("/content","/renew")).set("Authorization","3").set("Cookie",text.cookie).expect(404);
    const closed=await request(app.getHttpServer()).delete(text.route.replace("/content","/session")).set("Authorization","2").set("Cookie",text.cookie).expect(204);
    expect(closed.headers["set-cookie"][0]).toContain("Path="+text.alias+";");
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
  it("reclaims completed inactive downloads while preserving pending and recent resumable sessions",async()=>{
    const pending=await session();
    const active=await session(),failed=await session();
    for(const held of [active,failed])await read(held.route,held.cookie).expect(200);
    const charge=(s:{route:string;cookie:string})=>reader.beginRead(reader.credential(grantId,1,s.route.split("/").at(-2)!,s.cookie.split("=")[1]),true);
    const releaseActive=charge(active);charge(failed)(false);
    let oldest:{route:string;cookie:string}|undefined,latest:{route:string;cookie:string}|undefined;
    for(let i=0;i<66;i++){
      latest=await session();oldest??=latest;
      await read(latest.route,latest.cookie).expect(200);
    }
    await read(oldest!.route,oldest!.cookie).expect(404);
    expect(reader.credential(grantId,1,active.route.split("/").at(-2)!,active.cookie.split("=")[1]).activeReads).toBe(1);
    releaseActive(true);
    await read(active.route,active.cookie).set("Range","bytes=1-3").expect(206);
    await read(failed.route,failed.cookie).set("Range","bytes=1-3").expect(206);
    await read(pending.route,pending.cookie).expect(200);
    await read(latest!.route,latest!.cookie).set("Range","bytes=1-3").expect(206);
  },20000);
  it("does not evict pending credentials to admit a new download",async()=>{
    for(let i=0;i<64;i++)await session();
    await prepare().expect(429);
    expect(reader["sessions"].size).toBe(64);
  },15000);
  it("does not retain an issued credential when its admission transaction fails",async()=>{
    const original=sharing.transact.bind(sharing);
    let transactions=0;
    const spy=jest.spyOn(sharing,"transact").mockImplementation(callback=>{
      transactions++;
      return transactions===2?original(async manager=>{await callback(manager);throw new Error("fixture commit failure");}):original(callback);
    });
    try{await expect(reader.prepare(actor(2),grantId,1,{purpose:"download"})).rejects.toThrow("fixture commit failure");}
    finally{spy.mockRestore();}
    expect(reader["sessions"].size).toBe(0);
    expect(reader["derivativeBytes"]).toBe(0);
  });
  it("discards a prepared session if the client disconnects before cookie delivery",async()=>{
    let announce!:()=>void,unblock!:()=>void;
    const ready=new Promise<void>(resolve=>{announce=resolve;});
    const held=new Promise<void>(resolve=>{unblock=resolve;});
    const original=reader.prepare.bind(reader);
    const spy=jest.spyOn(reader,"prepare").mockImplementation(async(...args)=>{const prepared=await original(...args);announce();await held;return prepared;});
    const outgoing=http.request(origin+prefix()+"/prepare",{method:"POST",headers:{Authorization:"2","Content-Type":"application/json"}});
    outgoing.on("error",()=>{});
    outgoing.end(JSON.stringify({purpose:"download"}));
    try{
      await ready;
      outgoing.destroy();
      await new Promise(resolve=>setTimeout(resolve,80));
      unblock();
      await new Promise(resolve=>setTimeout(resolve,80));
      expect(reader["sessions"].size).toBe(0);
    }finally{unblock();outgoing.destroy();spy.mockRestore();}
  },5000);
  it("expires cookie sessions fail closed and never resumes with a new backend instance",async()=>{
    const s=await session(),[id]=s.route.split("/").slice(-2);
    const token=s.cookie.split("=")[1];
    const capability=reader.credential(grantId,1,id,token);
    expect(capability.expires-performance.now()).toBeGreaterThan(7_190_000);
    const fresh=new PrivateReadService(sharing,storage);
    try{expect(()=>fresh.credential(grantId,1,id,token)).toThrow()}finally{fresh.onModuleDestroy();}
    capability.expires=performance.now()-1;
    await read(s.route,s.cookie).expect(404);
    await request(app.getHttpServer()).head(s.route).set("Cookie",s.cookie).expect(404);
  });
  it("holds native range slots until slow responses actually close",async()=>{
    const length=64*1024**2;
    fs.truncateSync(filename,length);
    await db.query('UPDATE files SET size=$1 WHERE id=1',[length]);
    const s=await session();
    const start=()=>new Promise<{request:http.ClientRequest,response:http.IncomingMessage}>((resolve,reject)=>{
      const outgoing=http.get(origin+s.route,{headers:{Cookie:s.cookie}},response=>{response.pause();resolve({request:outgoing,response});});
      outgoing.once("error",reject);
    });
    const first=await start(),second=await start();
    try{
      expect(first.response.statusCode).toBe(200);expect(second.response.statusCode).toBe(200);
      const refused=await request(app.getHttpServer()).head(s.route).set("Cookie",s.cookie).expect(429);
      expect(refused.status).toBe(429);
    }finally{
      first.request.destroy();second.request.destroy();
      first.response.destroy();second.response.destroy();
    }
    await new Promise(resolve=>setTimeout(resolve,150));
    await request(app.getHttpServer()).head(s.route).set("Cookie",s.cookie).expect(200);
  },10000);
  it("closes a live preview stream when grant revocation commits during transfer",async()=>{
    const length=32*1024**2;
    const prefix=Buffer.from("%PDF-1.7\nxref\n0 1\n0000000000 65535 f \ntrailer\n<< /Size 1 >>\n");
    const tail=Buffer.from("startxref\n9\n%%EOF\n");
    fs.truncateSync(filename,length);
    const fd=fs.openSync(filename,"r+");
    try{fs.writeSync(fd,prefix,0,prefix.length,0);fs.writeSync(fd,tail,0,tail.length,length-tail.length);}
    finally{fs.closeSync(fd);}
    await db.query('UPDATE files SET size=$1,"mimeType"=\'application/pdf\' WHERE id=1',[length]);
    const s=await session("preview");
    const pending=await new Promise<{request:http.ClientRequest,response:http.IncomingMessage}>((resolve,reject)=>{
      const outgoing=http.get(origin+s.route,{headers:{Cookie:s.cookie}},response=>{response.pause();resolve({request:outgoing,response});});
      outgoing.once("error",reject);
    });
    try{
      expect(pending.response.statusCode).toBe(200);
      await sharing.revoke(actor(1),grantId);
      // Wait for the canonical preview stream lease to re-check. Once resumed
      // the client must see only a partial response, not the original file.
      await new Promise(resolve=>setTimeout(resolve,2600));
      let received=0;
      const complete=await new Promise<boolean>(resolve=>{
        pending.response.on("data",chunk=>{received+=chunk.length;});
        pending.response.once("end",()=>resolve(true));
        pending.response.once("aborted",()=>resolve(false));
        pending.response.once("error",()=>resolve(false));
        pending.response.once("close",()=>resolve(pending.response.complete));
        pending.response.resume();
      });
      expect(complete).toBe(false);expect(received).toBeLessThan(length);
    }finally{pending.request.destroy();pending.response.destroy();}
  },10000);
  // An isolated-worker Unix socket is not provided by the standard backend
  // builder CI. This opt-in profile is explicitly run in the real renderer
  // fixture environment, with generated OOXML documents only.
  if(process.env.HOMECLOUD_PRIVATE_OFFICE_FIXTURES)it.each(["docx","xlsx","pptx"])("renders an actual %s over private read and revokes its derivative",async(ext)=>{
    const source=fs.readFileSync(path.join(process.env.HOMECLOUD_PRIVATE_OFFICE_FIXTURES!,"fixture."+ext));
    fs.writeFileSync(filename,source);
    await db.query('UPDATE files SET name=$1,size=$2 WHERE id=1',["fixture."+ext,source.length]);
    const s=await session("preview");
    const rendered=await read(s.route,s.cookie).expect(200);
    expect(rendered.headers["content-type"]).toBe("application/pdf");
    expect(Buffer.isBuffer(rendered.body)).toBe(true);
    expect(rendered.body.subarray(0,8).toString()).toMatch(/^%PDF-/);
    expect(rendered.body.toString("latin1")).toContain("/Subtype /Image");
    expect(rendered.body.length).toBeLessThanOrEqual(8*1024**2);
    await sharing.revoke(actor(1),grantId);await read(s.route,s.cookie).expect(404);
  },65000);
  it("rejects unsupported preview and never returns arbitrary content as HTML",async()=>{
    fs.writeFileSync(filename,"<html><script>alert(1)</script></html>");
    await db.query('UPDATE files SET "mimeType"=\'text/html\',size=$1 WHERE id=1',[fs.statSync(filename).size]);
    await prepare("preview").expect(415);
  });
});
