import importlib.util
import io
import unittest
import zipfile
from pathlib import Path

def package(kind, extra=()):
    main, content = {
        'docx': ('word/document.xml','wordprocessingml.document.main+xml'),
        'xlsx': ('xl/workbook.xml','spreadsheetml.sheet.main+xml'),
        'pptx': ('ppt/presentation.xml','presentationml.presentation.main+xml'),
    }[kind]
    types = f'<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/{main}" ContentType="application/vnd.openxmlformats-officedocument.{content}"/></Types>'
    rels=f'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="{main}"/></Relationships>'
    roots={
        'docx':'<document xmlns="http://schemas.openxmlformats.org/wordprocessingml/2006/main"/>',
        'xlsx':'<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheets><sheet name="Sheet1"/></sheets></workbook>',
        'pptx':'<presentation xmlns="http://schemas.openxmlformats.org/presentationml/2006/main"/>',
    }
    if kind=='xlsx' and not any(name.startswith('xl/worksheets/') for name,_ in extra):
        extra=[*extra,('xl/worksheets/sheet1.xml','<worksheet/>')]
    outputs = [('[Content_Types].xml',types),('_rels/.rels',rels),(main,roots[kind]), *extra]
    data=io.BytesIO()
    with zipfile.ZipFile(data,'w',compression=zipfile.ZIP_DEFLATED) as z:
        for name,value in outputs: z.writestr(name,value)
    return data.getvalue()

def inspect(data, kind):
    spec=importlib.util.spec_from_file_location('office_package',Path(__file__).parents[1]/'docker'/'office-package.py')
    module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module)
    return module.validate(data,kind)

class OfficePackageTests(unittest.TestCase):
    def test_valid_document_types(self):
        for kind in ('docx','xlsx','pptx'):
            self.assertEqual(inspect(package(kind),kind),kind)
    def test_real_synthetic_documents(self):
        root=Path(__file__).parent/"fixtures"/"office"
        for name in ("document.docx","table.xlsx","slides.pptx"):
            file=root/name
            self.assertEqual(inspect(file.read_bytes(),file.suffix[1:]),file.suffix[1:])
        with self.assertRaises(ValueError): inspect((root/"external.docx").read_bytes(),"docx")
    def test_wrong_kind_malformed_and_legacy(self):
        for data,kind in [(package('pptx'),'docx'),(b'not zip','xlsx'),(package('docx'),'doc')]:
            with self.assertRaises(ValueError): inspect(data,kind)
    def test_active_external_and_ambiguous_parts(self):
        external='<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId2" Type="x" TargetMode="External" Target="https://invalid.example"/></Relationships>'
        cases=[('word/vbaProject.bin',b'vba'),('word/embeddings/oleObject1.bin',b'ole'),('word/_rels/document.xml.rels',external),('../escape.xml','<x/>'),('WORD/document.xml','<root/>'),('word/custom.xml','<!DOCTYPE x [<!ENTITY e "x">]><x>&e;</x>')]
        for item in cases:
            with self.subTest(item=item[0]),self.assertRaises(ValueError):inspect(package('docx',[item]),'docx')
    def test_large_sheet_refused(self):
        for xml in ['<worksheet><dimension ref="A1:XFD1048576"/></worksheet>','<worksheet><sheetData><row r="121"><c r="A121"/></row></sheetData></worksheet>']:
            with self.assertRaises(ValueError): inspect(package('xlsx',[('xl/worksheets/sheet1.xml',xml)]),'xlsx')
    def test_large_expansion_refused(self):
        with self.assertRaises(ValueError): inspect(package('docx',[('word/media/too-big.png',b'x'*(8*1024**2+1))]),'docx')
if __name__=='__main__':unittest.main()
