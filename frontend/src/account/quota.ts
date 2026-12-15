const MB = 1024n ** 2n
const MAX_BYTES = BigInt(Number.MAX_SAFE_INTEGER)
const units = new Map<string, bigint>([
  ['б', 1n], ['b', 1n],
  ['к', 1024n], ['k', 1024n],
  ['м', MB], ['m', MB],
  ['г', MB * 1024n], ['g', MB * 1024n],
  ['т', MB * MB], ['t', MB * MB],
])

export function quotaBytes(input: string): string | null {
  const match = /^(0|[1-9]\d{0,15})(?:[.,](\d{1,20}))?\s*([кмгт]б?|[kmgt]b?|б|b)?$/i.exec(input.trim())
  if (!match) return null
  const [, whole, fraction = '', unit = 'м'] = match
  const multiplier = units.get(unit[0].toLowerCase())!
  const scale = 10n ** BigInt(fraction.length)
  const value = BigInt(whole + fraction) * multiplier
  if (value > MAX_BYTES * scale || (value > 0n && value < scale)) return null
  return ((value + scale / 2n) / scale).toString()
}

// Since one MB is 2^20 bytes, 20 decimal places preserve even a single byte.
export function quotaMegabytes(bytes: string): string {
  const value = BigInt(bytes)
  const fraction = ((value % MB) * 5n ** 20n).toString().padStart(20, '0').replace(/0+$/, '')
  return (value / MB).toString() + (fraction ? ',' + fraction : '')
}
