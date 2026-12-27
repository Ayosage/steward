import { describe, expect, it } from 'vitest'
import { tableName } from '../src/names.js'

// Same cases as launchName in both game clients: the hub matches people by the name the table shows.
describe('tableName', () => {
  it.each([
    [' Ana ', 'Ana'],
    ['a'.repeat(100), 'a'.repeat(20)],
    ['🎲'.repeat(30), '🎲'.repeat(20)],
    ['👨‍👩‍👧‍👦'.repeat(20), '👨‍👩‍👧‍👦'.repeat(5)],
    ['\u0000\u202e', ''],
    ['\u200b', ''],
    ['שלום 你好', 'שלום 你好'],
  ])('%j becomes %j', (from, to) => expect(tableName(from)).toBe(to))
})
