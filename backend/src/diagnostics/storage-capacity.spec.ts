import { capacityFromStat, CapacityLane, unknownCapacity } from './storage-capacity';
import { EventEmitter } from 'node:events';
const binding = { id:'test', root:'/private-synthetic' } as any;
class StubWorker extends EventEmitter { unref=jest.fn(); terminate=jest.fn(async()=>0); }
describe('read-only capacity lane',()=>{
  it('calculates total/used/available accurately including reserved blocks',()=>{
    expect(capacityFromStat({bsize:4096n,blocks:100n,bfree:30n,bavail:20n})).toEqual({totalBytes:'409600',usedBytes:'286720',availableBytes:'81920'});
    expect(()=>capacityFromStat({bsize:4096n,blocks:100n,bfree:101n,bavail:20n})).toThrow();
  });
  it('coalesces reads and never respawns a still blocked worker after timeout',async()=>{
    jest.useFakeTimers();try{
      const worker=new StubWorker();const create=jest.fn(()=>worker as any);const lane=new CapacityLane(create);
      const a=lane.read({binding,fingerprint:'pin'}),b=lane.read({binding,fingerprint:'pin'});
      expect(create).toHaveBeenCalledTimes(1);expect(a).toBe(b);
      await jest.advanceTimersByTimeAsync(1500);
      expect(await a).toEqual(unknownCapacity('unavailable'));
      await jest.advanceTimersByTimeAsync(20_000);
      expect(await lane.read({binding,fingerprint:'pin'})).toEqual(unknownCapacity('unavailable'));
      expect(create).toHaveBeenCalledTimes(1);
      worker.emit('exit',0);
    }finally{jest.useRealTimers();}
  });
});
