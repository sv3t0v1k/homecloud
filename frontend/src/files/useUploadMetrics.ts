import { useEffect, useState } from 'react'
import { QueueEta, UploadSpeedTracker, liveUploadBytes } from './uploadSpeed'
import type { UploadQueueItem } from './uploadQueue'

export function useQueueUploadSpeed(items: readonly UploadQueueItem[]) {
  const [estimate] = useState(() => new QueueEta())
  const [reading, setReading] = useState<ReturnType<QueueEta['update']>>(null)
  const tracking = items.some(item => item.state === 'uploading')
  useEffect(() => {
    const update = () => setReading(estimate.update(items, Date.now()))
    update()
    if (!tracking) return
    const timer = window.setInterval(update, 1000)
    return () => window.clearInterval(timer)
  }, [estimate,items,tracking])
  return tracking ? reading : null
}

export function useFileUploadSpeed(item: UploadQueueItem) {
  const [tracker] = useState(() => new UploadSpeedTracker())
  const [reading, setReading] = useState<ReturnType<UploadSpeedTracker['read']>>(null)
  const tracking = item.state === 'uploading'
  const measured = item.measuredBytes ?? item.committedBytes
  const remaining = item.size - liveUploadBytes(item)
  useEffect(() => {
    if (!tracking) { tracker.reset(); setReading(null); return }
    const update = () => {
      tracker.record(measured, Date.now())
      setReading(tracker.read(measured + remaining))
    }
    update()
    const timer = window.setInterval(update, 1000)
    return () => window.clearInterval(timer)
  }, [tracker,tracking,measured,remaining])
  return tracking ? reading : null
}
