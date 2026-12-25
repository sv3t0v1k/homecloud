import { deflateSync } from 'node:zlib';
import { buildOfficePdf, officeKind, parsePpm, packOfficePages } from './office-contract';

describe('Office raster contract', () => {
  it('only admits the three intended extensions', () => {
    expect(['a.DOCX','a.xlsx','a.pptx','a.docm','a.doc','a.xlsx.zip','xlsx'].map(officeKind))
      .toEqual(['docx','xlsx','pptx',undefined,undefined,undefined,undefined]);
  });
  it('converts only exact bounded P6 pixel stream into inert PDF', async () => {
    const page = parsePpm(Buffer.concat([Buffer.from('P6\n2 1\n255\n'),Buffer.from([1,2,3,4,5,6])]));
    expect(page.width).toBe(2);
    const pdf = await buildOfficePdf(packOfficePages([page]));
    expect(pdf.toString('latin1')).toContain('/Subtype /Image');
    expect(pdf.toString('latin1')).not.toMatch(/\/JS\b|\/OpenAction|\/URI|\/Annots/);
    expect(pdf.subarray(0,8).toString()).toBe('%PDF-1.4');
  });
  it('rejects dimensions, truncation, surplus and malformed compression', async () => {
    for (const data of ['P6\n1601 1\n255\n','P6\n1 1\n255\nxx','P6\n1 1\n255\nxxxx']) {
      expect(() => parsePpm(Buffer.from(data))).toThrow();
    }
    await expect(buildOfficePdf(packOfficePages([{width:1,height:1,pixels:deflateSync(Buffer.alloc(100))}]))).rejects.toThrow();
    await expect(buildOfficePdf(Buffer.from('not a bundle'))).rejects.toThrow();
    expect(() => packOfficePages(Array.from({length:31},()=>({width:1,height:1,pixels:deflateSync(Buffer.alloc(3))})))).toThrow();
  });
});
