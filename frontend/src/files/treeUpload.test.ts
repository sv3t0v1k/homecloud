import { afterEach, describe, expect, it, vi } from 'vitest'
import { createFolder } from './api'
import { enqueueTree } from './treeUpload'
import type { UploadQueue } from './uploadQueue'
vi.mock('./api', () => ({ createFolder: vi.fn() }))
afterEach(() => { vi.mocked(createFolder).mockReset(); vi.unstubAllGlobals() })
const file = new File(['content'], 'leaf.txt')
function queue() { return { enqueue: vi.fn() } as unknown as UploadQueue }
describe('private folder upload through the existing queue', () => {
  it('creates empty folders and nested parents before queuing bytes into their actual IDs', async () => {
    const q = queue()
    vi.mocked(createFolder).mockResolvedValueOnce({ id: 300, folderId: 30 } as never).mockResolvedValueOnce({ id: 310, folderId: 31 } as never)
    await enqueueTree([{ kind: 'folder', path: 'root/empty' }, { kind: 'file', path: 'root/leaf.txt', file }], q, 9, undefined, undefined, 'Мои файлы / Архив')
    expect(createFolder).toHaveBeenNthCalledWith(1, 'root', 9)
    expect(createFolder).toHaveBeenNthCalledWith(2, 'empty', 30)
    expect(q.enqueue).toHaveBeenCalledExactlyOnceWith([file], 30, true, 'Мои файлы / Архив / root')
  })
  it('does not flatten the tree or automatically retry an ambiguous mkdir error', async () => {
    const q = queue()
    vi.mocked(createFolder).mockResolvedValueOnce({ id: 300, folderId: 30 } as never).mockRejectedValueOnce(new Error('lost response'))
    await expect(enqueueTree([{ kind: 'file', path: 'root/child/leaf.txt', file }], q)).rejects.toThrow('lost response')
    expect(createFolder).toHaveBeenCalledTimes(2)
    expect(q.enqueue).not.toHaveBeenCalled()
  })
  it('reselects an interrupted folder with the same mkdir/file keys and skips completed files', async () => {
    const ledger = new Map<string, string>()
    const q = {
      enqueue: vi.fn(),
      ownerTreeLedger: async () => ({ get: (name: string) => ledger.get(name), set: (name: string, value: string) => { ledger.set(name, value) }, remove: (name: string) => { ledger.delete(name) } }),
      continueTreeFile: vi.fn(async (_file: File, _parent: number | undefined, _path: string | undefined, _key: string) => 'pending'),
      trackTreeFile: vi.fn(),
    }
    let key = 0
    vi.stubGlobal('crypto', { randomUUID: () => `102cd6df-74fe-40ea-ac74-${String(++key).padStart(12, '0')}`, subtle: { digest: async () => new Uint8Array(32).buffer } })
    const entries = [{ kind: 'file' as const, path: 'root/child/leaf.txt', file }]
    vi.mocked(createFolder).mockResolvedValueOnce({ id: 300, folderId: 30 } as never).mockRejectedValueOnce(new Error('interrupted'))
    await expect(enqueueTree(entries, q as unknown as UploadQueue, 9)).rejects.toThrow('interrupted')
    vi.mocked(createFolder).mockResolvedValueOnce({ id: 300, folderId: 30 } as never).mockResolvedValueOnce({ id: 310, folderId: 31 } as never)
    await enqueueTree(entries, q as unknown as UploadQueue, 9)
    const calls = vi.mocked(createFolder).mock.calls as unknown[][]
    expect(typeof calls[0][2]).toBe('string')
    expect(calls[0]).toEqual(calls[2])
    expect(calls[1]).toEqual(calls[3])
    expect(q.continueTreeFile).toHaveBeenCalledWith(file, 31, undefined, expect.any(String))
    expect(q.trackTreeFile).toHaveBeenCalledTimes(1)
  })
  it('requires explicit abandonment of an expired ledger before creating a new batch', async () => {
    let count = 0
    vi.stubGlobal('crypto', { randomUUID: () => `102cd6df-74fe-40ea-ac74-${String(++count).padStart(12, '0')}`, subtle: { digest: async () => new Uint8Array(32).buffer } })
    const old = `${Date.now() - 24 * 60 * 60_000}.102cd6df-74fe-40ea-ac74-000000000001`
    let saved: string | undefined = JSON.stringify({ keys: [old, old], done: [true, false] })
    const q = {
      ownerTreeLedger: async () => ({ get: () => saved, set: (_name: string, value: string) => { saved = value; return true }, remove: () => { saved = undefined } }),
      continueTreeFile: vi.fn(async () => 'file'),
      trackTreeFile: vi.fn(),
      offerTreeRecovery: vi.fn<(recovery: unknown) => void>(),
    }
    const entries = [{ kind: 'file' as const, path: 'root/leaf.txt', file }]
    await expect(enqueueTree(entries, q as unknown as UploadQueue, 9)).rejects.toThrow('Срок безопасного продолжения')
    expect(createFolder).not.toHaveBeenCalled()
    const recovery = q.offerTreeRecovery.mock.calls[0]?.[0] as unknown as { run: () => Promise<void>; label: string }
    expect(recovery?.label).toContain('новую')
    vi.mocked(createFolder).mockResolvedValueOnce({ folderId: 31 } as never)
    await recovery.run()
    expect(createFolder).toHaveBeenCalledTimes(1)
    expect(vi.mocked(createFolder).mock.calls[0][2]).not.toBe(old)
    expect(q.continueTreeFile).toHaveBeenCalledTimes(1)
  })
  it('rejects a recovery click from folder A after navigation to folder B', async () => {
    let count = 0
    vi.stubGlobal('crypto', { randomUUID: () => `102cd6df-74fe-40ea-ac74-${String(++count).padStart(12, '0')}`, subtle: { digest: async () => new Uint8Array(32).buffer } })
    const old = `${Date.now() - 24 * 60 * 60_000}.102cd6df-74fe-40ea-ac74-000000000001`
    let saved: string | undefined = JSON.stringify({ keys: [old, old], done: [true, false] })
    let openFolder = 9
    const q = {
      ownerTreeLedger: async () => ({ get: () => saved, set: (_name: string, value: string) => { saved = value; return true }, remove: () => { saved = undefined } }),
      continueTreeFile: vi.fn(),
      trackTreeFile: vi.fn(),
      offerTreeRecovery: vi.fn<(recovery: unknown) => void>(),
    }
    const entries = [{ kind: 'file' as const, path: 'root/leaf.txt', file }]
    await expect(enqueueTree(entries, q as unknown as UploadQueue, 9, undefined, undefined, 'Мои файлы / А', { scopeIsCurrent: () => openFolder === 9 })).rejects.toThrow('Срок безопасного продолжения')
    const recovery = q.offerTreeRecovery.mock.calls[0][0] as unknown as { run: () => Promise<void>; destination: string }
    vi.mocked(createFolder).mockResolvedValueOnce({ folderId: 31 } as never)
    openFolder = 10
    await expect(recovery.run()).rejects.toThrow('Папка назначения уже не открыта')
    expect(recovery.destination).toBe('Мои файлы / А')
    expect(createFolder).not.toHaveBeenCalled()
  })
  it('warns before any folder writes without persistent storage and uses the same keys after explicit approval', async () => {
    let count = 0
    vi.stubGlobal('crypto', { randomUUID: () => `102cd6df-74fe-40ea-ac74-${String(++count).padStart(12, '0')}`, subtle: { digest: async () => new Uint8Array(32).buffer } })
    let saved: string | undefined
    const q = {
      ownerTreeLedger: async () => ({ get: () => saved, set: (_name: string, value: string) => { saved = value; return false }, remove: () => { saved = undefined } }),
      continueTreeFile: vi.fn(async () => 'file'),
      trackTreeFile: vi.fn(),
      offerTreeRecovery: vi.fn<(recovery: unknown) => void>(),
      warnTreeDurability: vi.fn(),
    }
    const entries = [{ kind: 'file' as const, path: 'root/leaf.txt', file }]
    await expect(enqueueTree(entries, q as unknown as UploadQueue, 9)).rejects.toThrow('Браузер не может сохранить')
    expect(createFolder).not.toHaveBeenCalled()
    const key = JSON.parse(saved!).keys[0]
    const recovery = q.offerTreeRecovery.mock.calls[0]?.[0] as unknown as { run: () => Promise<void> }
    vi.mocked(createFolder).mockResolvedValueOnce({ folderId: 31 } as never)
    await recovery.run()
    expect(createFolder).toHaveBeenCalledWith('root', 9, key)
    expect(q.warnTreeDurability).toHaveBeenCalled()
  })
  it('never uses a mirror file ID when a folder response is missing folderId', async () => {
    const q = queue()
    vi.mocked(createFolder).mockResolvedValueOnce({ id: 300 } as never)
    await expect(enqueueTree([{ kind: 'file', path: 'root/leaf.txt', file }], q)).rejects.toThrow('не подтвердил папку')
    expect(q.enqueue).not.toHaveBeenCalled()
  })
  it('stops further writes when the authenticated workspace is disposed', async () => {
    const q = queue()
    await enqueueTree([{ kind: 'file', path: 'leaf.txt', file }], q, 9, () => false)
    expect(q.enqueue).not.toHaveBeenCalled()
  })
})
