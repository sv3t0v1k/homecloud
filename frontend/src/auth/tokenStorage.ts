import type { Tokens } from '../types/auth'
import { BROWSER_SESSION_MARKER, readBrowserFamily, removeBrowserFamily, validBrowserFamily, writeBrowserFamily } from './browserSession'
import { publishSessionExpired } from './sessionEvents'

const REFRESH_TOKEN_KEY = 'homecloud.refreshToken'
let accessToken: string | null = null
let browserFamily: string | null = null
let restoreAttempted = false
let sessionEpoch = 0
let ownerGeneration = 0
const ownerListeners = new Set<() => void>()

// A stale browser tab must never obtain another session's access token.
function clearLocal() {
  ownerGeneration += 1
  sessionEpoch += 1
  accessToken = null
  browserFamily = null
  sessionStorage.removeItem(REFRESH_TOKEN_KEY)
  for (const listener of [...ownerListeners]) listener()
}
function verifyBrowserOwner(): boolean {
  if(browserFamily!==null && readBrowserFamily()!==browserFamily){
    clearLocal()
    publishSessionExpired()
    return false
  }
  return true
}
if(typeof window!=='undefined') {
  window.addEventListener('storage',event=>{
    if(event.key===BROWSER_SESSION_MARKER||event.key===null)verifyBrowserOwner()
  })
  window.addEventListener('focus',()=>{verifyBrowserOwner()})
}

export const tokenStorage = {
  onOwnerChange(listener: () => void) {
    ownerListeners.add(listener)
    return () => { ownerListeners.delete(listener) }
  },
  getAccessToken: () => accessToken,
  getRefreshToken: () => sessionStorage.getItem(REFRESH_TOKEN_KEY),
  getBrowserSessionId: () => browserFamily,
  hasRefreshCredential: () => browserFamily!==null || Boolean(sessionStorage.getItem(REFRESH_TOKEN_KEY)),
  restoreBrowserSession() {
    // Existing legacy tabs retain their original per-tab credential. Only a
    // clean document may adopt the persisted current browser family.
    if(restoreAttempted)return
    restoreAttempted=true
    if(!accessToken&&!sessionStorage.getItem(REFRESH_TOKEN_KEY)) browserFamily=readBrowserFamily()
  },
  verifyBrowserOwner,
  getEpoch: () => sessionEpoch,
  getOwnerGeneration: () => ownerGeneration,
  set(tokens: Tokens) {
    restoreAttempted=true
    if (validBrowserFamily(tokens.browserSessionId)) {
      writeBrowserFamily(tokens.browserSessionId)
      browserFamily=tokens.browserSessionId
      sessionStorage.removeItem(REFRESH_TOKEN_KEY)
    } else {
      if(!tokens.refreshToken)throw new Error('Missing refresh credential')
      if(browserFamily)removeBrowserFamily(browserFamily)
      browserFamily=null
      sessionStorage.setItem(REFRESH_TOKEN_KEY, tokens.refreshToken)
    }
    ownerGeneration += 1
    sessionEpoch += 1
    accessToken = tokens.accessToken
    for (const listener of [...ownerListeners]) listener()
  },
  setIfCurrent(tokens: Tokens, expectedEpoch: number) {
    if (!verifyBrowserOwner() || sessionEpoch !== expectedEpoch) return false
    if(browserFamily!==null){
      if(tokens.browserSessionId!==browserFamily)return false
    }else{
      if(tokens.browserSessionId||!tokens.refreshToken)return false
      sessionStorage.setItem(REFRESH_TOKEN_KEY, tokens.refreshToken)
    }
    // A token rotation stays within the same authenticated owner boundary.
    sessionEpoch += 1
    accessToken = tokens.accessToken
    return true
  },
  clear() {
    if(browserFamily)removeBrowserFamily(browserFamily)
    clearLocal()
  },
}
