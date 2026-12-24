/**
 * Оценка скорости загрузки и оставшегося времени по скользящему окну сэмплов.
 * Сэмпл — пара (время, новый измеренный прогресс полезной нагрузки). Чистый модуль без React,
 * чтобы логику можно было проверять unit-тестами.
 */

export interface UploadSpeedReading {
  bytesPerSecond: number
  /** null, если до конца осталось так мало, что оценка уже бессмысленна */
  etaSeconds: number | null
}

interface SpeedSample {
  at: number
  bytes: number
}

const WINDOW_MS = 10_000
const MIN_SAMPLES = 2
/** ETA меньше этого порога не показываем — остались считанные секунды */
const MIN_ETA_SECONDS = 5

export class UploadSpeedTracker {
  private samples: SpeedSample[] = []

  /** Фиксирует новые измеренные байты. Падение счётчика (перезапуск сессии) сбрасывает окно. */
  record(bytes: number, at: number): void {
    const last = this.samples[this.samples.length - 1]
    if (last && bytes < last.bytes) this.samples = []
    if (last && at <= last.at && bytes === last.bytes) return
    this.samples.push({ at, bytes })
    const cutoff = at - WINDOW_MS
    // Two parallel requests can finish almost together after a long transfer.
    // Keep an earlier reference until the remaining samples span a full second.
    while (this.samples.length > MIN_SAMPLES && this.samples[0].at < cutoff &&
      at - this.samples[1].at >= 1000) this.samples.shift()
  }

  /** Возвращает оценку или null, если данных пока недостаточно либо скорость нулевая. */
  read(totalBytes: number): UploadSpeedReading | null {
    if (this.samples.length < MIN_SAMPLES) return null
    const first = this.samples[0]
    const last = this.samples[this.samples.length - 1]
    const elapsedMs = last.at - first.at
    if (elapsedMs <= 0) return null
    const bytesPerSecond = (last.bytes - first.bytes) / (elapsedMs / 1000)
    if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) return null
    const remaining = Math.max(0, totalBytes - last.bytes)
    const etaSeconds = remaining / bytesPerSecond
    return { bytesPerSecond, etaSeconds: etaSeconds >= MIN_ETA_SECONDS ? etaSeconds : null }
  }

  reset(): void {
    this.samples = []
  }
}

const megabitFormat = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 })

export function formatUploadSpeed(bytesPerSecond: number): string {
  const megabits = bytesPerSecond * 8 / 1_000_000
  if (megabits > 0 && megabits < 0.1) return '< 0,1 Мбит/с'
  return `${megabitFormat.format(megabits)} Мбит/с`
}

/** Человекочитаемое оставшееся время: «≈ 45 с», «≈ 3 мин», «≈ 1 ч 5 мин». */
export function formatEta(seconds: number): string {
  if (seconds < 60) return `≈ ${Math.max(1, Math.round(seconds))} с`
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `≈ ${minutes} мин`
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return rest ? `≈ ${hours} ч ${rest} мин` : `≈ ${hours} ч`
}

type Transfer = Pick<import('./uploadQueue').UploadQueueItem, 'id' | 'state' | 'size' | 'committedBytes' | 'liveBytes' | 'measuredBytes'>

// Count only new payload progress, never bytes recovered from earlier sessions.
export function liveUploadBytes(item: Pick<Transfer,'size'|'committedBytes'|'liveBytes'>) {
  return Math.max(0, Math.min(item.size, item.liveBytes ?? item.committedBytes))
}

export function uploadTotals(items: readonly Pick<Transfer,'state'|'size'|'committedBytes'|'liveBytes'>[]) {
  let complete = true, size = 0n, sent = 0n, received = 0n
  for (const item of items) {
    if (item.state === 'cancelled' || item.state === 'unavailable' || !Number.isSafeInteger(item.size) || item.size <= 0) continue
    size += BigInt(item.size)
    sent += BigInt(liveUploadBytes(item))
    received += BigInt(Math.max(0, Math.min(item.size, item.committedBytes)))
    complete &&= item.state === 'completed'
  }
  return {size, sent, received, percent:size>0n ? (complete ? 100 : Math.min(99, Number(100n*sent/size))) : null}
}

export class QueueEta {
  private tracker = new UploadSpeedTracker()
  private active = new Map<string, number>()
  private transferred = 0

  update(items: readonly Transfer[], at: number): UploadSpeedReading | null {
    const next = new Map<string, number>()
    let remaining = 0
    for (const item of items) {
      if (['queued', 'preparing', 'hashing', 'uploading', 'retrying'].includes(item.state)) {
        remaining += Math.max(0, item.size - liveUploadBytes(item))
      }
      const measured = item.measuredBytes ?? item.committedBytes
      const previous = this.active.get(item.id)
      if (previous !== undefined) this.transferred += Math.max(0, measured - previous)
      if (item.state === 'uploading') next.set(item.id, measured)
    }
    this.active = next
    if (!next.size) {
      this.tracker.reset()
      this.transferred = 0
      return null
    }
    this.tracker.record(this.transferred, at)
    return this.tracker.read(this.transferred + remaining)
  }
}
