import { deflate, deflateSync, inflate } from "node:zlib";
import { promisify } from "node:util";
export const OFFICE_INPUT_LIMIT = 5 * 1024 ** 2;
export const OFFICE_OUTPUT_LIMIT = 8 * 1024 ** 2;
export const OFFICE_DEADLINE_MS = 45_000;
export const OFFICE_PAGE_LIMIT = 30;
const EDGE_LIMIT = 1600;
const PIXEL_LIMIT = 20_000_000;
const uncompress = promisify(inflate);
const compress = promisify(deflate);
export type OfficeKind = "docx" | "xlsx" | "pptx";
export type OfficePage = { width: number; height: number; pixels: Buffer };
const refuse = (): never => { throw new Error("Office preview unavailable"); };
export function officeKind(name: string): OfficeKind | undefined {
  const match = /\.(docx|xlsx|pptx)$/i.exec(name);
  return match?.[1].toLowerCase() as OfficeKind | undefined;
}
export function officeMagic(kind: OfficeKind) {
  return { docx:"HOD1", xlsx:"HOX1", pptx:"HOP1" }[kind];
}
export function officeKindFromMagic(magic: Buffer): OfficeKind | undefined {
  return (["docx","xlsx","pptx"] as const).find(kind => magic.equals(Buffer.from(officeMagic(kind))));
}
export function officeHeader(magic: string, length: number) {
  const bytes = Buffer.alloc(8); bytes.write(magic, 0, "ascii"); bytes.writeUInt32BE(length, 4); return bytes;
}
function dimensions(width: number, height: number) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width<1 || height<1 || width>EDGE_LIMIT || height>EDGE_LIMIT) refuse();
  return width * height;
}
export function parsePpm(data: Buffer): OfficePage {
  // pdftoppm emits precisely this plain P6 header. The byte stream is not a
  // document: every following byte is an RGB channel, unambiguously bounded.
  const header = /^P6\n([1-9][0-9]{0,3}) ([1-9][0-9]{0,3})\n255\n/.exec(data.subarray(0,40).toString("latin1"));
  if (!header) return refuse();
  const width = Number(header[1]), height = Number(header[2]);
  if (data.length !== header[0].length + 3*dimensions(width,height)) return refuse();
  return {width,height,pixels:deflateSync(data.subarray(header[0].length),{level:3})};
}
export function packOfficePages(pages: OfficePage[]): Buffer {
  if (!pages.length || pages.length>OFFICE_PAGE_LIMIT) refuse();
  const count=Buffer.alloc(4);count.writeUInt32BE(pages.length);
  const chunks: Buffer[]=[count];let pixels=0,size=4;
  for (const page of pages) {
    pixels+=dimensions(page.width,page.height);size+=12+page.pixels.length;
    if (pixels>PIXEL_LIMIT || size>OFFICE_OUTPUT_LIMIT-65536 || !page.pixels.length) refuse();
    const meta=Buffer.alloc(12);meta.writeUInt32BE(page.width);meta.writeUInt32BE(page.height,4);meta.writeUInt32BE(page.pixels.length,8);
    chunks.push(meta,page.pixels);
  }
  return Buffer.concat(chunks,size);
}
export async function buildOfficePdf(bundle: Buffer): Promise<Buffer> {
  if (bundle.length<4 || bundle.length>OFFICE_OUTPUT_LIMIT-65536) return refuse();
  const count=bundle.readUInt32BE();if (!count || count>OFFICE_PAGE_LIMIT) return refuse();
  const chunks:Buffer[]=[Buffer.from("%PDF-1.4\n%\xE2\xE3\xCF\xD3\n","latin1")];
  const offsets=[0];let length=chunks[0].length;
  function add(data: Buffer|string) {const chunk=Buffer.isBuffer(data)?data:Buffer.from(data,"ascii");length+=chunk.length;if(length>OFFICE_OUTPUT_LIMIT) refuse();chunks.push(chunk);}
  function object(id:number,body:string,stream?:Buffer) {
    offsets[id]=length;add(`${id} 0 obj\n${body}`);
    if(stream){add("\nstream\n");add(stream);add("\nendstream");}
    add("\nendobj\n");
  }
  object(1,"<< /Type /Catalog /Pages 2 0 R >>");
  object(2,`<< /Type /Pages /Count ${count} /Kids [${Array.from({length:count},(_,i)=>`${3+i*3} 0 R`).join(" ")}] >>`);
  let pos=4,pixelCount=0;
  for(let i=0;i<count;i++){
    if(pos+12>bundle.length)return refuse();
    const w=bundle.readUInt32BE(pos),h=bundle.readUInt32BE(pos+4),size=bundle.readUInt32BE(pos+8);pos+=12;
    const pixels=dimensions(w,h);pixelCount+=pixels;
    if(pixelCount>PIXEL_LIMIT || !size || size>bundle.length-pos)return refuse();
    const compressed=bundle.subarray(pos,pos+size);pos+=size;
    // In the main backend validate only bounded zlib bytes; never interpret
    // untrusted PDF objects. Async inflation leaves Node's event loop free.
    const decoded=await uncompress(compressed,{maxOutputLength:3*pixels});
    if(decoded.length!==3*pixels)return refuse();
    const verifiedPixels = await compress(decoded, {level: 3});
    const page=3+i*3,image=page+1,paint=page+2;
    object(page,`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w} ${h}] /Resources << /XObject << /Im ${image} 0 R >> >> /Contents ${paint} 0 R >>`);
    object(image,`<< /Type /XObject /Subtype /Image /Width ${w} /Height ${h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode /Length ${verifiedPixels.length} >>`,verifiedPixels);
    const cmd=Buffer.from(`q ${w} 0 0 ${h} 0 0 cm /Im Do Q\n`,"ascii");
    object(paint,`<< /Length ${cmd.length} >>`,cmd);
  }
  if(pos!==bundle.length)return refuse();
  const xref=length;add(`xref\n0 ${offsets.length}\n0000000000 65535 f \n`);
  for(const offset of offsets.slice(1))add(`${String(offset).padStart(10,"0")} 00000 n \n`);
  add(`trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  return Buffer.concat(chunks,length);
}
