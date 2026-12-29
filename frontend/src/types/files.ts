export interface FileItem {
  id: number
  name: string
  size: string | number
  mimeType: string | null
  previewVersion?: string | null
  isDeleted: boolean
  isStarred: boolean
  parentId: number | null
  updatedAt: string
  deletedAt?: string | null
}

export interface FolderItem {
  id: number
  shareFileId: number
  name: string
  isDeleted: boolean
  parentId: number | null
  updatedAt: string
  deletedAt?: string | null
}

export interface TrashMetadata {
  trashGeneration: string
  originalParentPath: string[] | null
}

export type TrashFile = FileItem & TrashMetadata
export type TrashFolder = Omit<FolderItem, 'shareFileId'> & TrashMetadata & { size: string | number | null }
export interface TrashContents {
  files: TrashFile[]
  folders: TrashFolder[]
  snapshotToken: string
}

export interface TrashRestoreResult {
  message: string
  name: string
  parentId: number | null
  parentPath: string[]
}

export interface FolderContents {
  files: FileItem[]
  folders: FolderItem[]
}
