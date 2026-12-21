/* Test-fixture only: forward real transient failures without calling them ACKs. */
"use strict";
const expected = new Map([["root-mkdir",201],["primary-session",201],["primary-complete",200]]);
const transient = new Set([429,503]);
function upstreamVerdict(route,status) {
  if(!expected.has(route)||!Number.isInteger(status)||status<100||status>599)
    throw Error("Unexpected fixture route or status shape");
  if(status===expected.get(route)) return "ack";
  return transient.has(status)?"transient":"fatal";
}
async function observeUpstream(route,label,remember) {
  if(!expected.has(label))throw Error("Unknown fixture upstream route");
  const response=await route.fetch({maxRedirects:0,timeout:90_000});
  const status=response.status();
  const verdict=upstreamVerdict(label,status);
  if(verdict!=="ack") remember({route:label,status});
  return {response,verdict};
}
module.exports={observeUpstream,upstreamVerdict};
