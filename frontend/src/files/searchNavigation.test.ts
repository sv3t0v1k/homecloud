import { describe, expect, it } from 'vitest'
import { searchOrigin } from './searchNavigation'

describe('canonical search origin', () => {
  it.each([
    ['/files/home', {}, '/files/home'],
    ['/files/personal', {}, '/files/personal'],
    ['/files/folders/7', {}, '/files/folders/7'],
    ['/files/search', {returnTo:'/files'}, '/files/personal'],
    ['/files/search', {returnTo:'/files/home'}, '/files/home'],
    ['/files/search', {returnTo:'/files/folders/7'}, '/files/folders/7'],
    ['/files/search', {returnTo:'//untrusted.example'}, '/files/personal'],
    ['/files/search', {returnTo:'/files/folders/0'}, '/files/personal'],
    ['/files/search', {returnTo:'/files/personal/../../other'}, '/files/personal'],
  ])('normalizes %s return origin without opening a different route', (path, state, expected) => {
    expect(searchOrigin(path,state)).toBe(expected)
  })
})
