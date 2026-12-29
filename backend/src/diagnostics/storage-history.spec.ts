import { StorageTelemetry } from './storage-telemetry';
import { HistorySampler, historyPoints } from './storage-history';

describe('storage history',()=>{
  it('uses disjoint complete elapsed seconds with real coverage, not repeated rolling averages',()=>{
    let tick=0;
    const telemetry=new StorageTelemetry(()=>tick);
    const sampler=new HistorySampler(telemetry,()=>tick,()=>tick,()=>({user:tick*500,system:0}),()=>1000);
    sampler.sample(true);
    tick=1000;telemetry.bytes('intake',600);
    tick=60000;telemetry.bytes('intake',900); // current second is not yet complete
    expect(sampler.sample(true)).toMatchObject({minute:1,observedSeconds:60,intakeBytes:600,durableBytes:0,cpuPercent:50,rssBytes:1000});
    tick=120000;
    expect(sampler.sample(true)).toMatchObject({minute:2,observedSeconds:60,intakeBytes:900,durableBytes:0});
  });
  it('keeps elapsed coverage rather than capping the delayed sample to a wall minute',()=>{
    let tick=0;
    const telemetry=new StorageTelemetry(()=>tick);
    const sampler=new HistorySampler(telemetry,()=>tick,()=>tick,()=>({user:0,system:0}),()=>1000);
    sampler.sample(true);
    tick=75000;
    const sample=sampler.sample(true)!;
    expect(sample).toMatchObject({minute:1,observedSeconds:75});
    const result=historyPoints(1,1,1,[sample])[0];
    expect(result).toMatchObject({observedSeconds:75,transferSeconds:75,to:'1970-01-01T00:01:00.000Z'});
  });
  it('never fabricates missing history after start, clock reset, or sampling delay',()=>{
    let tick=10000,wall=10000;
    const sampler=new HistorySampler(new StorageTelemetry(()=>tick),()=>tick,()=>wall,()=>({user:0,system:0}),()=>1000);
    expect(sampler.sample(true)).toBeNull();
    tick+=60000;wall+=360000;expect(sampler.sample(true)).toBeNull();
    tick+=120000;wall+=120000;expect(sampler.sample(true)).toBeNull();
    tick+=60000;wall+=60000;expect(sampler.sample(false)).toMatchObject({intakeBytes:null,durableBytes:null});
  });
  it('weights observed seconds, emits explicit missing buckets and no fake zeros',()=>{
    const result=historyPoints(12,4,2,[{minute:9,observedSeconds:30,intakeBytes:300,durableBytes:0,cpuPercent:20,rssBytes:1000},{minute:10,observedSeconds:60,intakeBytes:900,durableBytes:0,cpuPercent:50,rssBytes:2000}]);
    expect(result).toHaveLength(2);
    expect(result[0]).toMatchObject({observedSeconds:90,transferSeconds:90,intakeBytesPerSecond:13,durableBytesPerSecond:0,cpuPercent:40});
    expect(result[1]).toMatchObject({observedSeconds:0,transferSeconds:0,intakeBytesPerSecond:null,durableBytesPerSecond:null,cpuPercent:null,rssBytes:null});
  });
});
