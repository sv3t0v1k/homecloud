import { parentPort, workerData } from 'node:worker_threads';
import { readFileSync, statfsSync } from 'node:fs';
import { StorageMountRegistry, linuxMountIdentity } from '../storage/storage-mount-registry';
import { capacityFromStat, unknownCapacity, type CapacityAuthority } from './storage-capacity';
const {binding,fingerprint}=workerData as CapacityAuthority;
function measure(){
  // Production roots must be exact local filesystem mounts. Never even stat a
  // path if mountinfo indicates missing/foreign/network or a nested mount.
  if(binding.requireMount){
    const text=readFileSync('/proc/self/mountinfo','utf8');
    const mount=linuxMountIdentity(binding.root,text,binding.expectedMount);
    if(!mount)return unknownCapacity('unavailable');
    const parts=JSON.parse(mount.fingerprint) as unknown[];
    if(typeof parts[5]!=='string'||!['ext4','xfs','btrfs','zfs','f2fs'].includes(parts[5]))return unknownCapacity('unavailable');
  }
  const registry=new StorageMountRegistry([binding],{id:binding.id,fingerprint});
  try{
    const before=registry.inspect(binding.id,false);
    if(!before.capabilities.read)return unknownCapacity('unavailable');
    const capacity=capacityFromStat(statfsSync(binding.root,{bigint:true}));
    const after=registry.inspect(binding.id,false);
    if(!after.capabilities.read||after.state!==before.state)return unknownCapacity('unavailable');
    return {state:after.capabilities.write?'online':'read-only',...capacity,observedAt:new Date().toISOString()};
  }finally{registry.close();}
}
try{parentPort?.postMessage(measure());}catch{parentPort?.postMessage(unknownCapacity('unavailable'));}
