import { cleanup,render,screen,fireEvent,within,waitFor } from '@testing-library/react'
import { afterEach,beforeEach,expect,it,vi } from 'vitest'
import { apiRequest } from '../api/client'
import { tokenStorage } from '../auth/tokenStorage'
import { NfsCaptureDiscoveryProvider } from './NfsCaptureDiscovery'
import { NfsCaptureCenter } from './NfsCaptureCenter'
import { rememberNfsCaptureTarget,readNfsCaptureTargets } from './nfsCaptureTargets'
vi.mock('../api/client',()=>({apiRequest:vi.fn()}))
const path='/external-libraries/11111111-1111-4111-8111-111111111111/folders/'+'a'.repeat(64)+'/nfs-append/capture'
const r={operationId:'22222222-2222-4222-8222-222222222222',name:'big.bin',size:String(2*1024**3),confirmedBytes:String(1024**3),state:'uploading',active:false,revision:'8'}
beforeEach(()=>{localStorage.clear();tokenStorage.set({accessToken:'test',refreshToken:'test'});vi.clearAllMocks()})
afterEach(()=>{cleanup();tokenStorage.clear();localStorage.clear()})
it('persists opaque targets only for the owner and displays server-confirmed bytes in a fresh transfer center',async()=>{
 rememberNfsCaptureTarget('21',path);expect(readNfsCaptureTargets('22')).toEqual([]);expect(readNfsCaptureTargets('21')).toEqual([path]);expect(JSON.stringify([...Array(localStorage.length)].map((_,i)=>localStorage.key(i)))).not.toContain('big.bin')
 vi.mocked(apiRequest).mockResolvedValue([r] as never)
 render(<NfsCaptureDiscoveryProvider ownerId="21"><NfsCaptureCenter ownerId="21" live={new Map()}/></NfsCaptureDiscoveryProvider>);const region=await screen.findByRole('region',{name:'Загрузки NAS'});expect(await within(region).findByText('big.bin')).toBeVisible();expect(within(region).getByText(/1 ГБ \/ 2 ГБ/)).toBeVisible();expect(vi.mocked(apiRequest).mock.calls.every(([c])=>!c.method)).toBe(true)
 fireEvent.click(within(region).getByRole('button',{name:'Открыть загрузки'}));await within(region).findByText(/Добавление нового файла на NAS/);expect(vi.mocked(apiRequest).mock.calls.every(([c])=>!c.method)).toBe(true)
})
it('does not request another owner’s target and never displays stale server details after session change',async()=>{
 rememberNfsCaptureTarget('21',path);vi.mocked(apiRequest).mockResolvedValue([r] as never)
 const v=render(<NfsCaptureDiscoveryProvider ownerId="22"><NfsCaptureCenter ownerId="22" live={new Map()}/></NfsCaptureDiscoveryProvider>);expect(apiRequest).not.toHaveBeenCalled();v.rerender(<NfsCaptureDiscoveryProvider key="21" ownerId="21"><NfsCaptureCenter ownerId="21" live={new Map()}/></NfsCaptureDiscoveryProvider>);await screen.findByText('big.bin');tokenStorage.clear();await waitFor(()=>expect(screen.queryByText('big.bin')).toBeNull())
})
