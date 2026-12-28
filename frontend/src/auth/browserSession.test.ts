import { afterEach, describe, expect, it, vi } from 'vitest'
import { tokenStorage } from './tokenStorage'
import { refreshSession, sessionClient } from '../api/client'
import type { Tokens } from '../types/auth'
import { AxiosHeaders } from 'axios'
const family='11111111-1111-4111-8111-111111111111'
const other='22222222-2222-4222-8222-222222222222'
const marker='homecloud.browserSessionId'
const credentials={accessToken:'access',browserSessionId:family} as unknown as Tokens
function lockMock(){Object.defineProperty(navigator,'locks',{configurable:true,value:{request:vi.fn(async(_name:string,_options:unknown,work:()=>Promise<unknown>)=>work())}})}
afterEach(()=>{tokenStorage.clear();localStorage.clear();vi.restoreAllMocks();Reflect.deleteProperty(navigator,'locks')})
describe('browser session persistence',()=>{
  it('stores only non-secret family marker, not access or refresh credentials',()=>{
    tokenStorage.set(credentials)
    expect(localStorage.getItem(marker)).toBe(family)
    expect(sessionStorage.getItem('homecloud.refreshToken')).toBeNull()
    expect(JSON.stringify(localStorage)).not.toContain('access')
    expect(tokenStorage.getAccessToken()).toBe('access')
  })
  it('rotates cookie-only credentials using origin lock and expected family',async()=>{
    lockMock();tokenStorage.set(credentials)
    sessionClient.defaults.adapter=async config=>{
      expect(config.url).toBe('/auth/browser/refresh')
      expect(JSON.parse(String(config.data))).toEqual({familyId:family})
      expect(config.headers.get('X-Requested-With')).toBe('HomeCloudBrowserAuth')
      return {config,status:200,statusText:'OK',headers:new AxiosHeaders(),data:{success:true,data:{accessToken:'rotated',browserSessionId:family}}}
    }
    await refreshSession()
    expect(navigator.locks.request).toHaveBeenCalledTimes(1)
    expect(tokenStorage.getAccessToken()).toBe('rotated')
    expect(localStorage.getItem(marker)).toBe(family)
  })
  it('drops stale tab without removing the new owner marker',()=>{
    tokenStorage.set(credentials)
    const generation=tokenStorage.getOwnerGeneration()
    localStorage.setItem(marker,other)
    window.dispatchEvent(new StorageEvent('storage',{key:marker,oldValue:family,newValue:other,storageArea:localStorage}))
    expect(tokenStorage.getAccessToken()).toBeNull()
    expect(tokenStorage.getOwnerGeneration()).toBeGreaterThan(generation)
    expect(localStorage.getItem(marker)).toBe(other)
  })
})
