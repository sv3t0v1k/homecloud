// The sole persistent browser value is a non-secret identifier bound to the
// server's existing revocable authentication family. Refresh secrets are
// HttpOnly cookies and access tokens are held in memory.
export const BROWSER_SESSION_MARKER = 'homecloud.browserSessionId'
export const BROWSER_AUTH_HEADERS = {'X-Requested-With':'HomeCloudBrowserAuth'} as const
const familyPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
export function validBrowserFamily(value: unknown): value is string {
  return typeof value === 'string' && familyPattern.test(value)
}
export function readBrowserFamily(): string|null {
  try {const value=localStorage.getItem(BROWSER_SESSION_MARKER);return validBrowserFamily(value)?value:null}catch{return null}
}
export function writeBrowserFamily(family:string) {
  if(!validBrowserFamily(family))throw new Error('Invalid browser authentication family')
  localStorage.setItem(BROWSER_SESSION_MARKER,family)
}
export function removeBrowserFamily(family:string) {
  // Compare-and-remove under the same cross-tab lock as login/refresh.
  // Local logout is immediate, but an older tab must not erase a newer marker.
  const remove=async()=>{if(readBrowserFamily()===family)localStorage.removeItem(BROWSER_SESSION_MARKER)}
  if(typeof navigator.locks?.request==='function')void withBrowserAuthLock(remove).catch(()=>undefined)
  else void remove().catch(()=>undefined)
}
export function canUseBrowserAuth(apiBase = import.meta.env.VITE_API_URL?.trim() || '/api/v1'): boolean {
  try {
    if(location.protocol!=='https:' || typeof navigator.locks?.request!=='function' || new URL(apiBase,location.href).origin!==location.origin)return false
    // Verify that the non-secret marker can be persisted before issuing a cookie.
    const key=BROWSER_SESSION_MARKER+'.probe';localStorage.setItem(key,'1');localStorage.removeItem(key);return true
  } catch {return false}
}
export function withBrowserAuthLock<T>(callback:()=>Promise<T>):Promise<T> {
  if(typeof navigator.locks?.request!=='function')return Promise.reject(new Error('Browser session coordination unavailable'))
  return navigator.locks.request('homecloud.browser-auth.v1',{mode:'exclusive'},callback)
}
