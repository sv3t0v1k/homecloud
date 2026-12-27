import { describe, expect, it, vi } from 'vitest'
import { apiRequest } from '../api/client'
import { restoreFileVersion, type FileVersions } from './fileVersionsApi'

vi.mock('../api/client', () => ({ apiRequest: vi.fn() }))
vi.mock('../account/storageChanges', () => ({notifyStorageChanged: vi.fn()}))

describe('version restore transport', () => {
  it('uses the existing signed edge completion route without changing the owner proof payload', async () => {
    const history: FileVersions = { fileId: 123, name: 'fixture.bin', parentId: null, generation: 'generation', size: 7, limit: 3, busy: false, versions: [] }
    vi.mocked(apiRequest).mockResolvedValue({ id: 'request', generation: 'next' })
    await restoreFileVersion(history, 'version', 'request', 42)
    expect(apiRequest).toHaveBeenCalledExactlyOnceWith({ method: 'POST', url: '/uploads/session/version-restore-123/complete', data: { versionId: 'version', requestId: 'request', expectedGeneration: 'generation' }, ownerGenerationUsed: 42, timeout: 900_000 })
  })
})
