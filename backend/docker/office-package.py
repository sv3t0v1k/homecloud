"""Conservative Office package admission inside the decoder sandbox.
Never extracts an archive or returns attacker-controlled strings to the server.
"""
import io
import posixpath
import re
import stat
import sys
import unicodedata
import xml.etree.ElementTree as ET
import zipfile

MIB = 1024 ** 2
LIMIT = 5 * MIB
EXPANDED = 32 * MIB
PART = 8 * MIB
ENTRIES = 1024
TYPES = {
    "docx": ("word/document.xml", "wordprocessingml.document.main+xml"),
    "xlsx": ("xl/workbook.xml", "spreadsheetml.sheet.main+xml"),
    "pptx": ("ppt/presentation.xml", "presentationml.presentation.main+xml"),
}
CT = "{http://schemas.openxmlformats.org/package/2006/content-types}"
REL = "{http://schemas.openxmlformats.org/package/2006/relationships}"
OFFICE_REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument"
ACTIVE = re.compile(r"(?:macroenabled|vbaproject|vbaData|activex|oleobject|embeddings|externallinks|customui|webextensions|script|attachedtemplate)", re.I)
EXTERNAL_EXPR = re.compile(r"(?:\b(?:DDEAUTO|DDE|INCLUDETEXT|INCLUDEPICTURE|LINK|IMPORT|WEBSERVICE|RTD|HYPERLINK|REGISTER\.ID|CALL|CUBE\w*|FILTERXML|INDIRECT)\s*\(|\b(?:DDEAUTO|DDE|INCLUDETEXT|INCLUDEPICTURE|LINK|IMPORT|DATABASE)\b|(?:https?|file|ftp):|\||\[[^]]+\][^!]*!)",re.I)
ROOTS = {
    "docx": "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}document",
    "xlsx": "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}workbook",
    "pptx": "{http://schemas.openxmlformats.org/presentationml/2006/main}presentation",
}
PRINTER = re.compile(r"(word|xl|ppt)/printerSettings/printerSettings[0-9]+\.bin\Z")
CELL = re.compile(r"([A-Z]{1,3})([1-9][0-9]{0,6})\Z")
def deny():
    raise ValueError("Office format or resource limit")

def safe_name(name):
    if (not name or len(name.encode("utf-8")) > 512 or name != unicodedata.normalize("NFC",name)
        or any(ord(c)<32 or ord(c)==127 for c in name) or re.search(r"[:\\%?#]", name)
        or name.endswith("//") or any(part in ("",".","..") for part in name.rstrip("/").split("/"))):
        deny()

def cell_limit(ref):
    for value in ref.split(":"):
        m=CELL.fullmatch(value)
        if not m: deny()
        column=0
        for c in m[1]: column=column*26+ord(c)-64
        if column>24 or int(m[2])>120: deny()

def xml_part(raw):
    # OOXML written in UTF-8 is supported; reject all DTDs/entities, even
    # internal, before a parser receives them. No alternate encodings.
    text=raw.decode("utf-8-sig",errors="strict")
    if "\x00" in text or re.search(r"<!\s*(?:DOCTYPE|ENTITY)",text,re.I): deny()
    match=re.match(r"\s*<\?xml[^?]*encoding\s*=\s*['\"]([^'\"]+)['\"]",text,re.I)
    if match and match[1].lower() not in ("utf-8","utf8"): deny()
    depth=count=0
    root=None
    for event,node in ET.iterparse(io.StringIO(text),events=("start","end")):
        if event=="start":
            depth+=1;count+=1
            if depth>64 or count>100_000 or len(node.attrib)>128: deny()
            if root is None: root=node
        else:depth-=1
    if root is None or depth: deny()
    return root,count

def validate(data, kind, *, count_pages=False):
    try:
        if kind not in TYPES or not 1<=len(data)<=LIMIT or not data.startswith(b"PK\x03\x04"): deny()
        main,content=TYPES[kind]
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            infos=archive.infolist()
            if not 1<=len(infos)<=ENTRIES or archive.comment: deny()
            names=set(); folded=set(); expanded=0
            for part in infos:
                name=part.filename
                safe_name(name)
                mode=(part.external_attr>>16)&0xffff
                filetype=stat.S_IFMT(mode)
                if (name!=part.orig_filename or name.rstrip("/").casefold() in folded or ACTIVE.search(name)
                    or (name.lower().endswith(".bin") and not PRINTER.fullmatch(name))
                    or name.lower().endswith((".exe",".dll",".js",".vbs",".odf",".odt",".ods",".odp",".svg",".html",".htm",".xhtml",".mht",".mhtml",".xsl",".xslt",".vml"))
                    or filetype not in (0,stat.S_IFREG,stat.S_IFDIR)
                    or (filetype==stat.S_IFDIR and not part.is_dir()) or part.flag_bits & 1
                    or part.compress_type not in (zipfile.ZIP_STORED,zipfile.ZIP_DEFLATED)
                    or not 0<=part.file_size<=PART): deny()
                folded.add(name.rstrip("/").casefold())
                if not part.is_dir():names.add(name)
                expanded+=part.file_size
                if expanded>EXPANDED:deny()
            if not {"[Content_Types].xml","_rels/.rels",main}<=names:deny()
            files_folded={n.casefold() for n in names}
            for name in names:
                components=name.casefold().split("/")
                if any("/".join(components[:i]) in files_folded for i in range(1,len(components))):deny()
            # A package containing multiple Office family roots is ambiguous.
            if any(other!=main and other in names for other,_ in TYPES.values()):deny()
            element_count=0;worksheet_count=0;sheet_count=0;root_office=False;main_type=False;typed_printers=set();linked_printers=set()
            for part in infos:
                if part.is_dir():continue
                with archive.open(part,"r") as stream:
                    raw=stream.read(PART+1)
                    if len(raw)!=part.file_size or stream.read(1):deny()
                name=part.filename
                if not name.lower().endswith((".xml",".rels")):continue
                root,n=xml_part(raw);element_count+=n
                if element_count>250_000:deny()
                if name==main:
                    if root.tag!=ROOTS[kind]:deny()
                    if kind=="xlsx":
                        for node in root.iter():
                            if node.tag.rsplit("}",1)[-1]=="sheet":
                                sheet_count+=1
                                if node.get("state","visible")!="visible" or sheet_count>12:deny()
                if name=="[Content_Types].xml":
                    if root.tag!=CT+"Types":deny()
                    for child in root:
                        mime=child.get("ContentType","")
                        if ACTIVE.search(mime) or "encrypted" in mime.lower():deny()
                        if child.tag==CT+"Default" and child.get("Extension","").lower()=="bin":
                            expected="application/vnd.openxmlformats-officedocument."+content.split(".",1)[0]+".printerSettings"
                            if mime!=expected:deny()
                            typed_printers.update(n for n in names if PRINTER.fullmatch(n))
                        elif child.tag==CT+"Override" and PRINTER.fullmatch(child.get("PartName","").lstrip("/")):
                            expected="application/vnd.openxmlformats-officedocument."+content.split(".",1)[0]+".printerSettings"
                            if mime!=expected:deny()
                            typed_printers.add(child.get("PartName","").lstrip("/"))
                        if child.tag==CT+"Override" and child.get("PartName")=="/"+main:
                            if main_type or mime!="application/vnd.openxmlformats-officedocument."+content:deny()
                            main_type=True
                elif name.lower().endswith(".rels"):
                    if root.tag != REL+"Relationships":deny()
                    ids=set()
                    origin="" if name=="_rels/.rels" else posixpath.dirname(posixpath.dirname(name))
                    if name!="_rels/.rels" and (posixpath.basename(posixpath.dirname(name))!="_rels" or
                        posixpath.join(origin,posixpath.basename(name)[:-5]) not in names):deny()
                    for child in root:
                        target=child.get("Target","")
                        typ=child.get("Type","")
                        identifier=child.get("Id","")
                        if (child.tag!=REL+"Relationship" or not identifier or identifier in ids
                            or child.get("TargetMode","Internal")!="Internal" or ACTIVE.search(typ) or typ.lower().endswith("/package")
                            or not target or re.search(r"[:\\%?#]",target) or target.startswith("//")):deny()
                        ids.add(identifier)
                        resolved=posixpath.normpath(target.lstrip("/") if target.startswith("/") else posixpath.join(origin,target))
                        if resolved not in names:deny()
                        if PRINTER.fullmatch(resolved):
                            if typ!="http://schemas.openxmlformats.org/officeDocument/2006/relationships/printerSettings":deny()
                            linked_printers.add(resolved)
                        if name=="_rels/.rels" and typ==OFFICE_REL:
                            if root_office or resolved!=main:deny()
                            root_office=True
                worksheet=kind=="xlsx" and re.fullmatch(r"xl/worksheets/[^/]+\.xml",name)
                if worksheet:
                    worksheet_count+=1
                    if worksheet_count>12:deny()
                instructions=[]
                for node in root.iter():
                    tag=node.tag.rsplit("}",1)[-1]
                    if tag.lower() in {"oleobject","object","altchunk","control","dde","externalreference","externalreferences","querytable","connection"}:deny()
                    if tag=="instrText":instructions.append(node.text or "")
                    if tag in {"f","instrText","fldSimple"}:
                        value=(node.text or "")+" "+ " ".join(node.attrib.values())
                        if EXTERNAL_EXPR.search(value):deny()
                    if worksheet:
                        if tag=="dimension":cell_limit(node.get("ref",""))
                        elif tag=="c":cell_limit(node.get("r",""))
                        elif tag=="row":
                            row=node.get("r","")
                            if not row.isascii() or not row.isdigit() or not 1<=int(row)<=120:deny()
                        elif tag=="mergeCell":cell_limit(node.get("ref",""))
                        elif tag=="col":
                            for attr in ("min","max"):
                                value=node.get(attr,"")
                                if not value.isascii() or not value.isdigit() or not 1<=int(value)<=24:deny()
                if EXTERNAL_EXPR.search("".join(instructions)):deny()
            if not root_office or not main_type:deny()
            if {n for n in names if PRINTER.fullmatch(n)}!=typed_printers or typed_printers!=linked_printers:deny()
            if kind=="xlsx" and not 1<=sheet_count==worksheet_count<=12:deny()
            return sheet_count if count_pages and kind=="xlsx" else 0 if count_pages else kind
    except (OSError,RuntimeError,zipfile.BadZipFile,ET.ParseError,UnicodeError,OverflowError,NotImplementedError,KeyError,ValueError):
        deny()

if __name__=="__main__":
    try:
        if len(sys.argv)!=3:deny()
        with open(sys.argv[2],"rb") as source: data=source.read(LIMIT+1)
        print(validate(data,sys.argv[1],count_pages=True))
    except ValueError:
        sys.exit(2)
