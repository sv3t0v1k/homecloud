/* Time budgets belong to isolated qualification only; no application policy change. */
"use strict";
const assert=require("node:assert/strict");
const HARD_MS=900_000, QUIET_MS=180_000;
function proofClock(now=()=>performance.now()) {
  const started=now();
  let advanced=started, maximum=[0,0,0], highTime=started;
  function monotonic() {
    const value=now();
    assert.ok(Number.isFinite(value)&&value>=highTime,"Fixture clock moved backwards");
    highTime=value;
    return value;
  }
  function evaluate() {
    const point=monotonic();
    return {elapsedSec:Math.floor((point-started)/1000),quietSec:Math.floor((point-advanced)/1000),
      stop:point-started>=HARD_MS?"deadline":point-advanced>=QUIET_MS?"no-progress":"none"};
  }
  function observe(files,sessions,chunks) {
    const counts=[files,sessions,chunks];
    for(const n of counts)assert.ok(Number.isSafeInteger(n)&&n>=0&&n<=1000);
    // Compare against high-water marks: transient/inconsistent lower samples,
    // successful polling, and replay ACKs cannot extend the rescue window.
    if(counts.some((n,index)=>n>maximum[index])) {
      advanced=monotonic();
      maximum=counts.map((n,index)=>Math.max(n,maximum[index]));
    }
    return evaluate();
  }
  return {observe,evaluate};
}
module.exports={proofClock,HARD_MS,QUIET_MS};
