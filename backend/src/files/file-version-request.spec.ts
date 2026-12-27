import { EventEmitter } from "node:events";
import type { Request, Response } from "express";
import { assertVersionRequestActive, versionRequestLifetime } from "./file-version-request";

describe("Version request lifetime",()=>{
  const request=()=>Object.assign(new EventEmitter(),{aborted:false}) as unknown as Request;
  const response=()=>Object.assign(new EventEmitter(),{writableEnded:false,destroyed:false}) as unknown as Response;
  it("ignores normal incoming body close but stops on actual premature response close",()=>{
    const req=request(),res=response(),lifetime=versionRequestLifetime(req,res);
    try{req.emit("close");expect(lifetime.signal.aborted).toBe(false);res.emit("close");expect(lifetime.signal.aborted).toBe(true);expect(()=>assertVersionRequestActive(lifetime.signal)).toThrow();}
    finally{lifetime.close();}
    expect(req.listenerCount("aborted")).toBe(0);expect(res.listenerCount("close")).toBe(0);
  });
  it("does not stop a normally ended response, and bounds the proof deadline",()=>{
    jest.useFakeTimers();
    const req=request(),res=response(),lifetime=versionRequestLifetime(req,res,50);
    try{Object.assign(res,{writableEnded:true});res.emit("close");expect(lifetime.signal.aborted).toBe(false);jest.advanceTimersByTime(50);expect(lifetime.signal.aborted).toBe(true);}
    finally{lifetime.close();jest.useRealTimers();}
  });
});
