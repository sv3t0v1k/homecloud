import { apiRequest } from '../api/client'

export interface ShareTarget {
  fileId: number
  name: string
  isFolder: boolean
  folderId?: number
}

export interface OwnerShare {
  id: number
  token: string
  fileId: number
  isFolder: boolean
  allowUpload?: boolean
  isActive: boolean
  expiresAt: string | null
  downloadCount: string | number
  maxDownloads: string | number | null
  createdAt: string
  updatedAt: string
  file?: { id: number; name: string; isFolder: boolean; folderId: number | null }
}

export interface CreateShareInput {
  fileId: number
  isFolder: boolean
  allowUpload?: boolean
  password?: string
  expiresInDays?: number
  maxDownloads?: number
  coverImage?: string
  showcase?: boolean
  showcaseIntro?: string
  showcaseFeaturedFileId?: number
}

export type ShareCoverPreset = 'bay' | 'night-city' | 'graphite'
export interface ShareAppearance { defaultCover: ShareCoverPreset }

export function getShareAppearance(signal?: AbortSignal) {
  return apiRequest<ShareAppearance>({ method: 'GET', url: '/sharing/appearance', signal })
}

export function updateShareAppearance(defaultCover: ShareCoverPreset, signal?: AbortSignal) {
  return apiRequest<ShareAppearance>({ method: 'PATCH', url: '/sharing/appearance', data: { defaultCover }, signal })
}

export function listShares(signal?: AbortSignal) {
  return apiRequest<OwnerShare[]>({ method: 'GET', url: '/sharing', signal })
}

export function createShare(input: CreateShareInput) {
  return apiRequest<OwnerShare>({ method: 'POST', url: '/sharing', data: input })
}

export function revokeShare(id: number) {
  return apiRequest<{ message: string }>({ method: 'DELETE', url: `/sharing/${id}` })
}

export function publicShareUrl(token: string): string {
  return new URL(`/share/${encodeURIComponent(token)}`, window.location.origin).toString()
}
