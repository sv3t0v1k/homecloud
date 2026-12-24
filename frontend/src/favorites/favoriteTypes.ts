export type Favorite = {
  key: string; source: 'owner' | 'external'; kind: 'file' | 'folder'; name: string
  fileId?: number; folderId?: number; parentId?: number | null
  libraryId?: string; nodeId?: string; pinVersion?: string; parentNodeId?: string | null
  size: string | null; mimeType?: string | null; updatedAt?: string
}
export const ownFavoriteKey = (fileId: number) => `f-${fileId}`
export const libraryFavoriteKey = (library: string, node: string) => `l-${library}-${node}`
