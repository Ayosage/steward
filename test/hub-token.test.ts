import { describe, expect, it } from 'vitest'
import { HUB_LINK_MS, signHubToken, verifyHubToken, type HubIdentity } from '../src/hub/token.js'

const ID: HubIdentity = { userId: 'u1', userName: 'Ana 🎲 שלום 你好', guildId: 'g1', guildName: 'Game Night 夜', channelId: 'c1' }
const NOW = Date.parse('2026-12-27T12:00:00Z')
const INVALID = { ok: false, reason: 'invalid' }

describe('hub token', () => {
  it('round-trips who and where, in any script', () => {
    expect(verifyHubToken(signHubToken(ID, 'secret', NOW), 'secret', NOW)).toEqual({ ok: true, id: ID })
  })

  it('is safe to put in a link', () => {
    expect(signHubToken(ID, 'secret', NOW)).toMatch(/^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/)
  })

  it('refuses a changed payload', () => {
    const [v, , sig] = signHubToken(ID, 'secret', NOW).split('.')
    const [, other] = signHubToken({ ...ID, guildId: 'g2' }, 'secret', NOW).split('.')
    expect(verifyHubToken(`${v}.${other}.${sig}`, 'secret', NOW)).toEqual(INVALID)
  })

  it.each([
    ['a changed signature', (t: string) => t.slice(0, -2) + (t.endsWith('AA') ? 'BB' : 'AA')],
    ['a missing signature', (t: string) => t.split('.').slice(0, 2).join('.')],
    ['an extra part', (t: string) => `${t}.x`],
    ['another version', (t: string) => t.replace('v1.', 'v2.')],
    ['an empty string', () => ''],
    ['something enormous', (t: string) => t + 'A'.repeat(2048)],
  ])('refuses %s', (_what, change) => {
    expect(verifyHubToken(change(signHubToken(ID, 'secret', NOW)), 'secret', NOW)).toEqual(INVALID)
  })

  it('refuses one signed with another secret', () => {
    expect(verifyHubToken(signHubToken(ID, 'old', NOW), 'secret', NOW)).toEqual(INVALID)
  })

  it('lasts seven days and not a millisecond more', () => {
    const token = signHubToken(ID, 'secret', NOW)
    expect(HUB_LINK_MS).toBe(7 * 24 * 60 * 60 * 1000)
    expect(verifyHubToken(token, 'secret', NOW + HUB_LINK_MS).ok).toBe(true)
    expect(verifyHubToken(token, 'secret', NOW + HUB_LINK_MS + 1)).toEqual({ ok: false, reason: 'expired' })
  })

  it('will not work with an empty secret', () => {
    expect(() => signHubToken(ID, '', NOW)).toThrow()
    expect(() => verifyHubToken('v1.a.b', '', NOW)).toThrow()
  })
})
