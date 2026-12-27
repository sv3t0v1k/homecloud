import { RequestTimeoutException } from "@nestjs/common";
import type { Request, Response } from "express";

// Deliberate total server-side proof budget, shorter than both proxy timeouts
// and the explicit version-operation client timeout. Database work must also
// recheck this signal; a disconnected client is not authority for a new write.
export const VERSION_REQUEST_TIMEOUT_MS=870_000;
export function assertVersionRequestActive(signal?:AbortSignal):void {
  if(signal?.aborted) throw new RequestTimeoutException({code:"FILE_VERSION_REQUEST_ABORTED",message:"Version verification was stopped before publication"});
}
export function versionRequestLifetime(req:Request,res?:Response,timeoutMs=VERSION_REQUEST_TIMEOUT_MS) {
  const controller=new AbortController();
  const abort=()=>controller.abort();
  const close=()=>{if(!res?.writableEnded)abort();};
  // IncomingMessage 'close' also fires after a normally consumed request body;
  // only aborted request or *response* closing before its end is disconnect.
  req.on?.("aborted",abort);
  res?.on("close",close);
  if(req.aborted || (res?.destroyed&&!res.writableEnded)) abort();
  const deadline=setTimeout(abort,timeoutMs);deadline.unref();
  return {signal:controller.signal,close:()=>{clearTimeout(deadline);req.off?.("aborted",abort);res?.off("close",close);}};
}
