import { describe, expect, it } from 'vitest'
import { classifyFileFormat } from './fileFormat'

describe('local file-format identification', () => {
  it.each([
    ['Отчёт.DOCX', null, 'document'],
    ['readme.md', 'text/plain', 'document'],
    ['Scan.PDF', 'application/octet-stream', 'pdf'],
    ['Смета.xlsx', null, 'spreadsheet'],
    ['budget.CSV', 'text/csv', 'spreadsheet'],
    ['показ.pptx', null, 'presentation'],
    ['archive.tar.gz', null, 'archive'],
    ['record.FLAC', null, 'audio'],
    ['clip.MOV', null, 'video'],
    ['raw.CR3', null, 'image'],
    ['drawing.svg', null, 'image'],
    ['script.TS', 'text/plain', 'code'],
    ['.gitignore', null, 'code'],
    ['Dockerfile', null, 'code'],
    ['Проект.vwx', 'application/octet-stream', 'cad'],
    ['layout.DWG', null, 'cad'],
    ['model.step', null, 'cad'],
    ['floorplan.IFC', null, 'cad'],
    ['without-extension', 'application/vnd.oasis.opendocument.text', 'document'],
    ['without-extension', 'application/pdf', 'pdf'],
    ['recording.data', 'Audio/WAV; codecs=1', 'audio'],
    ['video.ts', 'video/mp2t', 'video'],
    ['clip.ogg', 'video/ogg', 'video'],
    ['without-extension', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'spreadsheet'],
    ['without-extension', 'application/vnd.ms-powerpoint', 'presentation'],
    ['without-extension', 'application/x-rar-compressed', 'archive'],
    ['without-extension', 'image/heic', 'image'],
    ['without-extension', 'application/json', 'code'],
    ['without-extension', 'model/gltf-binary', 'cad'],
    ['README', null, 'document'],
    ['mystery', null, 'file'],
    ['unknown.constructor', 'application/octet-stream', 'file'],
    ['report.pdf.exe', 'application/octet-stream', 'file'],
    ['.pdf', null, 'file'],
    ['file.', null, 'file'],
    ['not-an-extension', 'application/octet-stream', 'file'],
  ] as const)('uses filename and MIME for %s (%s)', (name, mimeType, expected) => {
    expect(classifyFileFormat(name, mimeType)).toBe(expected)
  })

  it('only treats an explicit folder as a folder, regardless of its name', () => {
    expect(classifyFileFormat('Folder.PDF', null, true)).toBe('folder')
    expect(classifyFileFormat('folder', null)).toBe('file')
  })
})
