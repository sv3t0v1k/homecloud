const idPattern=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

/** Exact reserved edge alias; no user filename, bearer or arbitrary URI. */
export function privateReadTransportPath(grantId:string,fileId:number,sessionId:string):string {
  if(!idPattern.test(grantId)||!idPattern.test(sessionId)||!Number.isSafeInteger(fileId)||fileId<=0||fileId>2147483647)throw new TypeError('Invalid private read scope')
  return `/uploads/session/hc-private-v1-${grantId}.${fileId}.${sessionId}`
}
