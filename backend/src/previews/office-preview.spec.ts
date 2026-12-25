import { captureLibraryOffice, recheckLibraryOffice, OfficePreviewBroker } from "./office-preview";
describe("Office preview admission",()=>{
  it("rechecks every cached result and keys by generation",async()=>{
    let renders=0,rechecks=0,identity="A",allowed=true;
    const broker=new OfficePreviewBroker(async()=>{renders++;return Buffer.from("pdf");});
    const capture=async()=>({key:[1,identity],name:"x.docx",data:Buffer.from("source")});
    const recheck=async()=>{rechecks++;if(!allowed)throw new Error("revoked");};
    await broker.get(capture,recheck);await broker.get(capture,recheck);
    expect([renders,rechecks]).toEqual([1,2]);
    allowed=false;await expect(broker.get(capture,recheck)).rejects.toThrow("revoked");
    allowed=true;identity="B";await broker.get(capture,recheck);expect(renders).toBe(2);
  });
  it("refuses legacy input before sending to converter",async()=>{
    let renders=0;const broker=new OfficePreviewBroker(async()=>{renders++;return Buffer.from("pdf");});
    await expect(broker.get(async()=>({key:[1],name:"x.docm",data:Buffer.from("source")}),async()=>{})).rejects.toThrow();
    expect(renders).toBe(0);
  });
});

describe("Office external source",()=>{
  it("uses the current NFS binding and rechecks every cached result after bytes change",async()=>{
    let version="current",data=Buffer.from("one"),closed=0;
    const open=async()=>({name:"table.xlsx",size:data.length,identity:"inode",nfs:{version,read:async(offset:number,length:number)=>data.subarray(offset,offset+length),close:()=>{closed++;}}});
    const signal=new AbortController().signal;
    const scope=["actor","lib","node"];
    const first=await captureLibraryOffice(open,scope,signal);
    await recheckLibraryOffice(first,open,scope,signal);
    data=Buffer.from("two");
    await expect(recheckLibraryOffice(first,open,scope,signal)).rejects.toThrow("Office source changed");
    data=Buffer.from("one");version="replacement";
    await expect(recheckLibraryOffice(first,open,scope,signal)).rejects.toThrow("Office source changed");
    expect(closed).toBe(4);
  });
});
