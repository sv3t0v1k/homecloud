import { cleanup,render,screen,waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach,describe,expect,it } from 'vitest'
import { apiClient } from '../api/client'
import { tokenStorage } from '../auth/tokenStorage'
import { StorageAnalyzerSection,AdminStorageDistribution } from './StorageAnalyzerSection'

const usage={count:'2',bytes:'1024'}
const zero={count:'0',bytes:'0'}
const aggregate={sampledAt:'2026-12-27T00:00:00Z',active:usage,trash:zero,unclassified:zero,categories:[{category:'images',...usage}],history:null}
const summary={...aggregate,quota:{limit:'4096',used:'1024',reserved:'10',available:'3062'},verified:{count:'1',bytes:'512'},unknown:{count:'1',bytes:'512'},duplicateExtraBytes:'512'}
const file={id:1,name:'Holiday image.png',parentId:null,parentName:null,size:'512',mimeType:'image/png',updatedAt:'2026-12-26T00:00:00Z'}
afterEach(()=>{cleanup();apiClient.defaults.adapter=undefined})
describe('Storage analyzer',()=>{
  it('shows verified/unknown honestly, loads paginated large files and scoped duplicate group members using GET only',async()=>{
    const calls:string[]=[]
    apiClient.defaults.adapter=async config=>{
      calls.push(`${config.method}:${config.url}`)
      let data:unknown=summary
      if(config.url==='/storage-analyzer/large')data=config.params?.afterId?{items:[{...file,id:2,name:'Second file.png'}],next:null}:{items:[file],next:{afterId:1,afterSize:'512'}}
      if(config.url==='/storage-analyzer/duplicates')data={items:[{representativeId:1,size:'512',count:'2',extraBytes:'512'}],next:null}
      if(config.url==='/storage-analyzer/duplicates/1/members')data={items:[file],next:null}
      return {data:{success:true,data},status:200,statusText:'OK',headers:{},config}
    }
    render(<StorageAnalyzerSection/>)
    expect(await screen.findByText('Хеш не подтверждён')).toBeInTheDocument()
    expect(screen.getByText('История версий: нет данных')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button',{name:'Крупные'}))
    expect(await screen.findByText(file.name)).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button',{name:'Показать ещё'}))
    expect(await screen.findByText('Second file.png')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button',{name:'Дубликаты'}))
    await userEvent.click(await screen.findByRole('button',{name:'Показать файлы'}))
    expect(await screen.findByText(file.name)).toBeInTheDocument()
    expect(calls.every(call=>call.startsWith('get:'))).toBe(true)
    expect(screen.queryByRole('button',{name:/удалить/i})).not.toBeInTheDocument()
    tokenStorage.clear()
    await waitFor(()=>expect(screen.queryByText(file.name)).not.toBeInTheDocument())
  })
  it('server distribution uses aggregates only, with explicit NAS exclusion',async()=>{
    const calls:string[]=[]
    apiClient.defaults.adapter=async config=>{calls.push(`${config.method}:${config.url}`);return {data:{success:true,data:{...aggregate,locations:[{locationId:'location',label:'Основное хранилище',state:'active',...usage}],moreLocations:false}},status:200,statusText:'OK',headers:{},config}}
    render(<AdminStorageDistribution/>)
    expect(await screen.findByText('Основное хранилище')).toBeInTheDocument()
    expect(screen.getByText(/Внешние библиотеки/)).toBeInTheDocument()
    expect(calls).toEqual(['get:/admin/storage-analyzer/summary'])
  })
})
