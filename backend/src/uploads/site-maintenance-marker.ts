import { constants, promises as fs, type Stats } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';

// The signed host creates exactly this sticky directory inside the existing
// update inbox. Only the independent edge mounts it (read-only). The backend
// never receives the host's automatic READY capability or writes AVAILABLE.
const INSTALLED_INBOX='/run/homecloud-update/inbox';
export const SITE_MANUAL_OPEN='homecloud-site-manual-open-v1\n';
export const SITE_MANUAL_AVAILABLE='homecloud-site-manual-available-v1\n';
interface Ownership { rootUid:number;rootGid:number;backendUid:number;backendGid:number }
interface DirectoryIdentity { dev:number;ino:number }
export interface SiteMaintenanceMarkerState { available:boolean;closed:boolean;directory?:DirectoryIdentity }
const OWNERS:Ownership={rootUid:0,rootGid:0,backendUid:1001,backendGid:65533};
const missing=(error:unknown)=>(error as {code?:string})?.code==='ENOENT';
const identity=(stat:Stats):DirectoryIdentity=>({dev:stat.dev,ino:stat.ino});
const same=(a:DirectoryIdentity|undefined,b:DirectoryIdentity|undefined)=>!!a&&!!b&&a.dev===b.dev&&a.ino===b.ino;

export class SiteMaintenanceMarkerStore {
  private readonly directory:string;
  constructor(private readonly inbox:string,private readonly owners:Ownership=OWNERS){this.directory=join(inbox,'site-maintenance');}

  private async qualifiedDirectory():Promise<DirectoryIdentity|undefined>{
    const inbox=await fs.lstat(this.inbox);
    if(!inbox.isDirectory()||inbox.uid!==this.owners.rootUid||inbox.gid!==this.owners.backendGid||
       (inbox.mode&0o7777)!==0o770||await fs.realpath(this.inbox)!==this.inbox)throw Error('invalid site maintenance inbox');
    let state:Stats;
    try{state=await fs.lstat(this.directory);}catch(error){if(missing(error))return undefined;throw error;}
    if(!state.isDirectory()||state.uid!==this.owners.rootUid||state.gid!==this.owners.backendGid||
       (state.mode&0o7777)!==0o1775||await fs.realpath(this.directory)!==this.directory||
       !same(identity(inbox),identity(await fs.lstat(this.inbox))))throw Error('invalid site maintenance directory');
    return identity(state);
  }

  private async readMarker(name:'AVAILABLE'|'OPEN',content:string,uid:number,gid:number):Promise<boolean>{
    const path=join(this.directory,name);let visible:Stats;
    try{visible=await fs.lstat(path);}catch(error){if(missing(error))return false;throw error;}
    const valid=(stat:Stats)=>stat.isFile()&&stat.uid===uid&&stat.gid===gid&&(stat.mode&0o7777)===0o644&&
        stat.nlink===1&&stat.size===Buffer.byteLength(content)&&same(identity(stat),identity(visible));
    if(!valid(visible))throw Error('invalid site maintenance marker');
    const handle=await fs.open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    try {
      if(!valid(await handle.stat()))throw Error('site maintenance marker changed');
      const buffer=Buffer.alloc(Buffer.byteLength(content)+1);
      const read=await handle.read(buffer,0,buffer.length,0);
      if(read.bytesRead!==Buffer.byteLength(content)||buffer.subarray(0,read.bytesRead).toString('utf8')!==content||
         !valid(await handle.stat())||!valid(await fs.lstat(path)))throw Error('site maintenance marker changed');
      return true;
    } finally {await handle.close();}
  }

  async status():Promise<SiteMaintenanceMarkerState>{
    const directory=await this.qualifiedDirectory();
    if(!directory)return {available:false,closed:false};
    const available=await this.readMarker('AVAILABLE',SITE_MANUAL_AVAILABLE,this.owners.rootUid,this.owners.rootGid);
    if(!available)return {available:false,closed:false}; // the first legacy→edge enrollment is not ACTIVE yet
    const opened=await this.readMarker('OPEN',SITE_MANUAL_OPEN,this.owners.backendUid,this.owners.backendGid);
    if(!same(directory,await this.qualifiedDirectory()))throw Error('site maintenance directory changed');
    return {available:true,closed:!opened,directory};
  }

  // Caller must hold the existing exclusive PostgreSQL admission transaction.
  // The marker is the durable manual authority (no DB flag can be rolled back
  // out of sync). Opening uses atomic rename only after file fsync; closing
  // removes only the positively verified regular OPEN marker and fsyncs parent.
  async setClosed(expected:SiteMaintenanceMarkerState,closed:boolean):Promise<SiteMaintenanceMarkerState>{
    const current=await this.status();
    if(!current.available||!expected.available||current.closed!==expected.closed||!same(current.directory,expected.directory))
      throw Error('site maintenance authority changed');
    if(current.closed===closed)return current;
    const dir=await fs.open(this.directory,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
    try {
      if(!same(current.directory,identity(await dir.stat())))throw Error('site maintenance directory changed');
      const path=join(this.directory,'OPEN');
      if(closed){
        if(!await this.readMarker('OPEN',SITE_MANUAL_OPEN,this.owners.backendUid,this.owners.backendGid))throw Error('site maintenance OPEN changed');
        await fs.unlink(path);
      } else {
        const temporary=join(this.directory,'.open-'+randomBytes(16).toString('hex'));
        let written=false;
        try {
          const handle=await fs.open(temporary,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
          written=true;
          try {
            await handle.writeFile(SITE_MANUAL_OPEN);await handle.chmod(0o644);await handle.sync();
            const st=await handle.stat();if(st.uid!==this.owners.backendUid||st.gid!==this.owners.backendGid||st.nlink!==1)throw Error('invalid site maintenance OPEN owner');
          } finally {await handle.close();}
          const before=await this.status();
          if(!before.available||!before.closed||!same(before.directory,current.directory))throw Error('site maintenance OPEN changed');
          await fs.rename(temporary,path);written=false;
        } finally {if(written)await fs.unlink(temporary).catch(()=>undefined);}
      }
      await dir.sync();
      const after=await this.status();
      if(!after.available||after.closed!==closed||!same(after.directory,current.directory))throw Error('site maintenance state not confirmed');
      return after;
    } finally {await dir.close();}
  }
}

function installedStore():SiteMaintenanceMarkerStore|undefined {
  // Standalone/stock installs have no active edge. Never accept a supplied
  // alternate path or mistake a corrupt installed marker for open authority.
  const required=process.env.HOMECLOUD_MAINTENANCE_REQUIRED;
  const inbox=process.env.UPDATE_REQUEST_INBOX;
  if(required===undefined||inbox===undefined)return undefined;
  if(required!=='1'||inbox!==INSTALLED_INBOX)throw Error('invalid site maintenance configuration');
  return new SiteMaintenanceMarkerStore(INSTALLED_INBOX);
}
export async function readInstalledSiteMaintenance():Promise<SiteMaintenanceMarkerState>{
  return (await installedStore()?.status())??{available:false,closed:false};
}
export async function setInstalledSiteMaintenance(expected:SiteMaintenanceMarkerState,closed:boolean):Promise<SiteMaintenanceMarkerState>{
  const store=installedStore();if(!store)throw Error('site maintenance unavailable');return store.setClosed(expected,closed);
}
