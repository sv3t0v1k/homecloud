import { describe, expect, it } from 'vitest'
import { canPreviewOwnedFile } from './previewCapability'
import { canPreviewLibraryFile } from '../external-libraries/libraryPreviewCapability'

describe('Preview affordance metadata contract', () => {
  it.each([
    ['raw.bin', 'application/octet-stream', 1024, false],
    ['snippet.bin', 'text/plain', 1024, true],
    ['notes.json', 'application/json', 1024, true],
    ['table.csv', 'text/csv', 1024, true],
    ['paper.pdf', 'application/octet-stream', 1024, true],
    ['paper.pdf', 'application/pdf', 257 * 1024 ** 2, false],
    ['image.png', 'image/png', 1024, true],
    ['animation.gif', 'image/gif', 33 * 1024 ** 2, false],
    ['photo.heic', 'image/heic', 1024, false],
    ['photo.svg', 'image/svg+xml', 1024, false],
    ['motion.mov', 'video/quicktime', 1024, false],
    ['motion.mp4', 'video/mp4', 5 * 1024 ** 3, true],
    ['sound.m4a', 'audio/x-m4a', 1024, true],
    ['sound.wav', 'audio/vnd.wave', 1024, true],
    ['sound.opus', 'audio/opus', 1024, true],
    ['motion.webm', 'video/webm', 0, false],
    ['slides.pptx', 'application/zip', 1024, true],
    ['big.xlsx', 'application/zip', 6 * 1024 ** 2, false],
    ['archive.zip', 'application/zip', 1024, false],
  ] as const)('owner %s (%s)', (name,mimeType,size,expected) => {
    expect(canPreviewOwnedFile({name,mimeType,size})).toBe(expected)
  })
  it.each([
    ['raw.bin','1024',false], ['notes.txt','0',true], ['text.csv','524289',false],
    ['paper.pdf','16777216',true], ['paper.pdf','16777217',false], ['image.png','12582913',false],
    ['table.xlsx','0',false], ['table.xlsx','5242881',false], ['table.xlsx','5242880',true],
    ['payload.constructor','1024',false], ['no-extension','1024',false], ['unknown.pdf',null,false],
  ] as const)('library %s (%s)', (name,bytes,expected) => {
    expect(canPreviewLibraryFile({name,bytes})).toBe(expected)
  })
})
