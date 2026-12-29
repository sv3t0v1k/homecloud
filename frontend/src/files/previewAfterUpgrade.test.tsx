import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PreviewModal } from './PreviewModal'
import { LibraryPreviewDialog } from '../external-libraries/LibraryPreviewDialog'
import { fetchLibraryPreview } from '../external-libraries/libraryContent'

vi.mock('./pdfRuntime', () => { throw new TypeError('Failed to fetch dynamically imported module') })
vi.mock('../external-libraries/libraryContent', () => ({ fetchLibraryPreview: vi.fn(), downloadLibraryFile: vi.fn() }))

const current='/assets/index-OldBuild123.js'
const next='/assets/index-NewBuild456.js'
const file={id:1,name:'office.docx',mimeType:'application/vnd.openxmlformats-officedocument.wordprocessingml.document',size:1024}
const reply=(entry:string)=>new Response(`<html><head><script type="module" src="${entry}"></script></head></html>`,{status:200,headers:{'content-type':'text/html'}})

beforeEach(()=>{
  const script=document.createElement('script')
  script.type='module';script.src=current;script.dataset.testEntry='true';document.head.append(script)
  vi.mocked(fetchLibraryPreview).mockResolvedValue({kind:'pdf',value:new Uint8Array([1,2,3])})
})
afterEach(()=>{cleanup();document.querySelector('[data-test-entry]')?.remove();vi.unstubAllGlobals();vi.clearAllMocks()})

describe('PDF module missing after application update',()=>{
  it('explains changed build rather than attributing Office failure to document limits',async()=>{
    vi.stubGlobal('fetch',vi.fn().mockResolvedValue(reply(next)))
    render(<PreviewModal file={file} onClose={()=>undefined}/>)
    expect(await screen.findByRole('alert')).toHaveTextContent(/HomeCloud обновился.*Обновите страницу/)
    expect(screen.queryByText(/до 5 МиБ/)).not.toBeInTheDocument()
  })
  it('explains changed build rather than attributing library failure to permissions',async()=>{
    vi.stubGlobal('fetch',vi.fn().mockResolvedValue(reply(next)))
    render(<LibraryPreviewDialog libraryId="lib" node={{id:'file',name:'table.xlsx',bytes:'1024'}} onClose={()=>undefined}/>)
    expect(await screen.findByRole('alert')).toHaveTextContent(/HomeCloud обновился.*Обновите страницу/)
    expect(screen.queryByText(/права доступа/)).not.toBeInTheDocument()
  })
  it('does not claim an update when the loaded entry is still current',async()=>{
    vi.stubGlobal('fetch',vi.fn().mockResolvedValue(reply(current)))
    render(<PreviewModal file={file} onClose={()=>undefined}/>)
    expect(await screen.findByRole('alert')).toHaveTextContent(/Не удалось подготовить документ/)
    expect(screen.queryByText(/HomeCloud обновился/)).not.toBeInTheDocument()
  })
  it('does not assume an update if rechecking the entry fails',async()=>{
    vi.stubGlobal('fetch',vi.fn().mockRejectedValue(new TypeError('offline')))
    render(<LibraryPreviewDialog libraryId="lib" node={{id:'file',name:'table.xlsx',bytes:'1024'}} onClose={()=>undefined}/>)
    expect(await screen.findByRole('alert')).toHaveTextContent(/Не удалось открыть файл/)
    expect(screen.queryByText(/HomeCloud обновился/)).not.toBeInTheDocument()
  })
})
