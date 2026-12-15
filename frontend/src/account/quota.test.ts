import { describe, expect, it } from 'vitest'
import { quotaBytes, quotaMegabytes } from './quota'

describe('admin quota', () => {
  it.each([
    ['0', '0'], ['512', '536870912'], [' 10 г ', '10737418240'],
    ['1.5GB', '1610612736'], ['1,5 ТБ', '1649267441664'], ['2m', '2097152'],
    ['12 КБ', '12288'], ['0.1 MB', '104858'], ['1tb', '1099511627776'],
  ])('converts %s to bytes', (input, bytes) => expect(quotaBytes(input)).toBe(bytes))

  it.each(['', '01', '-1', '1e3', '1.2.3', '2 PB', '8192 TB', '0.1 B', '9007199254740992 Б'])(
    'rejects %s', input => expect(quotaBytes(input)).toBeNull(),
  )

  it.each(['0', '1', '1048575', '10737418240', '9007199254740991'])(
    'preserves %s bytes on edit', bytes => expect(quotaBytes(quotaMegabytes(bytes))).toBe(bytes),
  )
})
