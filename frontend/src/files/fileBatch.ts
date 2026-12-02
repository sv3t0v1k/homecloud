export type FileTarget = { kind: 'file' | 'folder'; id: number }

type BatchOutcome<T> = {
  succeeded: T[]
  failed: { item: T; cause: unknown } | null
  notAttempted: T[]
}

export function fileTargetKey({ kind, id }: FileTarget): string {
  return `${kind}:${id}`
}

export async function runFileBatch<T extends FileTarget>(
  targets: T[],
  mutate: (item: T) => Promise<unknown>,
): Promise<BatchOutcome<T>> {
  const succeeded: T[] = []
  for (const [index, item] of targets.entries()) {
    try {
      await mutate(item)
      succeeded.push(item)
    } catch (cause) {
      return { succeeded, failed: { item, cause }, notAttempted: targets.slice(index + 1) }
    }
  }
  return { succeeded, failed: null, notAttempted: [] }
}

export function fileBatchMessage(label: string, outcome: BatchOutcome<FileTarget>): string {
  const succeeded = `${label}: ${outcome.succeeded.length}`
  return outcome.failed
    ? `${succeeded} · Не удалось: 1 · Без попытки: ${outcome.notAttempted.length}.`
    : succeeded
}
