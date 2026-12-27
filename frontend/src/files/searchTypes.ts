export interface SearchFile {
  id: number
  name: string
  parentId: number | null
  size: string | number
  mimeType: string | null
  previewVersion?: string | null
  isStarred: boolean
  createdAt: string
  updatedAt: string
}

export interface SearchFolder {
  id: number
  name: string
  parentId: number | null
  shareFileId: number
  createdAt: string
  updatedAt: string
}

export interface SearchPage {
  files: SearchFile[]
  folders: SearchFolder[]
  limit: number
  offset: number
  hasMore: boolean
}

export type SearchType = 'document' | 'image' | 'video' | 'audio' | 'archive' | 'code' | 'cad' | 'folder'
export interface SearchFilters {
  type?: SearchType
  ext?: string
  minBytes?: string
  maxBytes?: string
  modifiedFrom?: string
  modifiedBefore?: string
}
export interface SearchLocation {
  query: string | null
  offset: number
  filters?: SearchFilters
}
