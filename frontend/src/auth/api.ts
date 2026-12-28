import { apiRequest, refreshSession } from '../api/client'
import { BROWSER_AUTH_HEADERS, canUseBrowserAuth, validBrowserFamily, withBrowserAuthLock } from './browserSession'
import { tokenStorage } from './tokenStorage'
import type { LoginDto, Tokens } from '../types/auth'

export async function login(credentials: LoginDto) {
  if(canUseBrowserAuth())return withBrowserAuthLock(async()=>{
    const tokens=await apiRequest<Tokens>({method:'POST',url:'/auth/browser/login',data:credentials,headers:BROWSER_AUTH_HEADERS,skipAuth:true})
    if(!validBrowserFamily(tokens.browserSessionId)||!tokens.accessToken||tokens.refreshToken!==undefined)throw new Error('Invalid browser session response')
    tokenStorage.set(tokens)
    return tokens
  })
  const tokens=await apiRequest<Tokens>({
    method: 'POST',
    url: '/auth/login',
    data: credentials,
    skipAuth: true,
  })
  tokenStorage.set(tokens)
  return tokens
}

export async function logout() {
  const family=tokenStorage.getBrowserSessionId()
  if(family)return withBrowserAuthLock(async()=>{
    if(!tokenStorage.verifyBrowserOwner() || tokenStorage.getBrowserSessionId()!==family)return
    await apiRequest<void>({method:'POST',url:'/auth/browser/logout',data:{familyId:family},headers:BROWSER_AUTH_HEADERS,skipAuth:true,skipRefresh:true})
    tokenStorage.clear()
  })
  // Rotate first so the logout request uses a matching, currently valid
  // access/refresh pair. Automatic 401 refresh is disabled for the final call
  // because replaying its old body after rotation would leave the new token live.
  const tokens = await refreshSession()
  if(!tokens.refreshToken)throw new Error('Missing legacy refresh token')
  await apiRequest<void>({
    method: 'POST',
    url: '/auth/logout',
    data: { refreshToken: tokens.refreshToken },
    skipRefresh: true,
  })
}
