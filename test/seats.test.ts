import { describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import type { Db } from '../src/db/index.js'
import { matches, type MatchRow } from '../src/db/schema.js'
import { MatchClosedError, MatchFullError, MatchStartedError, mintSeat, personalJoinUrl } from '../src/matches.js'
import { testDb } from './helpers/db.js'

async function seedMatch(db: Db, overrides: Partial<typeof matches.$inferInsert> = {}): Promise<MatchRow> {
  const [m] = await db
    .insert(matches)
    .values({
      guildId: 'g1', channelId: 'c1', gameSlug: 'catan', code: 'ABCD',
      joinUrl: 'http://play.example/?join=ABCD', callbackToken: `cb_${Math.random()}`,
      createdByDiscordId: 'u1', players: 3, bots: 1,
      ...overrides,
    })
    .returning()
  return m!
}

describe('personalJoinUrl', () => {
  it('appends the seat token to an URL that already has a query', () => {
    expect(personalJoinUrl('http://play.example/?join=ABCD', 'st_x')).toBe('http://play.example/?join=ABCD&seat=st_x')
  })

  it('carries the player name so the game can show it', () => {
    const u = new URL(personalJoinUrl('http://play.example/?join=ABCD', 'st_x', 'Ana & Lou 🎲'))
    expect(u.searchParams.get('name')).toBe('Ana & Lou 🎲')
    expect(u.searchParams.get('seat')).toBe('st_x')
  })
})

describe('mintSeat', () => {
  it('mints a seat bound to the discord user and activates a pending match', async () => {
    const db = await testDb()
    const m = await seedMatch(db)
    const minted = await mintSeat(db, m, { id: 'u2', displayName: 'Alice' })
    expect(minted.reused).toBe(false)
    expect(minted.seat.seatToken).toMatch(/^st_/)
    expect(minted.seat.discordUserId).toBe('u2')
    expect(minted.personalUrl).toContain(`seat=${minted.seat.seatToken}`)
    const [after] = await db.select().from(matches).where(eq(matches.id, m.id))
    expect(after!.status).toBe('active')
  })

  it('returns the same link on a second click, not a second seat', async () => {
    const db = await testDb()
    const m = await seedMatch(db)
    const first = await mintSeat(db, m, { id: 'u2', displayName: 'Alice' })
    const second = await mintSeat(db, m, { id: 'u2', displayName: 'Alice' })
    expect(second.reused).toBe(true)
    expect(second.seat.seatToken).toBe(first.seat.seatToken)
  })

  it('rejects when all human seats are taken (players - bots)', async () => {
    const db = await testDb()
    const m = await seedMatch(db) // 3 players, 1 bot → 2 human seats
    await mintSeat(db, m, { id: 'u2', displayName: 'Alice' })
    await mintSeat(db, m, { id: 'u3', displayName: 'Bob' })
    await expect(mintSeat(db, m, { id: 'u4', displayName: 'Cara' })).rejects.toThrow(MatchFullError)
  })

  it('rejects joins on a closed match', async () => {
    const db = await testDb()
    const m = await seedMatch(db, { status: 'expired' })
    await expect(mintSeat(db, m, { id: 'u2', displayName: 'Alice' })).rejects.toThrow(MatchClosedError)
  })
})

describe('mintSeat expiry at read time', () => {
  const NOW = new Date('2026-08-27T12:00:00Z')
  const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3600_000)

  it('refuses a pending match past its expiry even before any sweep has run', async () => {
    const db = await testDb()
    const m = await seedMatch(db, { expiresAt: hoursAgo(1) })
    await expect(mintSeat(db, m, { id: 'u2', displayName: 'Alice' }, NOW)).rejects.toBeInstanceOf(MatchClosedError)
  })

  it('still seats an active match inside the 24h grace the sweep allows', async () => {
    const db = await testDb()
    const m = await seedMatch(db, { status: 'active', expiresAt: hoursAgo(2) })
    const minted = await mintSeat(db, m, { id: 'u2', displayName: 'Alice' }, NOW)
    expect(minted.reused).toBe(false)
  })

  it('refuses an active match more than 24h past expiry', async () => {
    const db = await testDb()
    const m = await seedMatch(db, { status: 'active', expiresAt: hoursAgo(25) })
    await expect(mintSeat(db, m, { id: 'u2', displayName: 'Alice' }, NOW)).rejects.toBeInstanceOf(MatchClosedError)
  })
})

describe('mintSeat with the live table', () => {
  const NOW = new Date()
  const live = (over = {}) => ({ phase: 'waiting' as const, capacity: 6, humans: 0, names: [], ...over })
  const user = (n: number) => ({ id: `u${n}`, displayName: `P${n}` })

  it('seats a fifth player once the host has made the table bigger', async () => {
    const db = await testDb()
    const m = await seedMatch(db, { players: 4, bots: 0 })
    for (const n of [1, 2, 3, 4]) await mintSeat(db, m, user(n))
    await expect(mintSeat(db, m, user(5))).rejects.toThrow(MatchFullError)
    const fifth = await mintSeat(db, m, user(5), NOW, live())
    expect(fifth.reused).toBe(false)
    expect(fifth.personalUrl).toContain('name=P5')
  })

  it('is full when the live table is, counting people who came in by code', async () => {
    const db = await testDb()
    const m = await seedMatch(db, { players: 4, bots: 0 })
    await expect(mintSeat(db, m, user(1), NOW, live({ capacity: 3, humans: 3 }))).rejects.toThrow(MatchFullError)
  })

  it('is full when the host has made the table smaller', async () => {
    const db = await testDb()
    const m = await seedMatch(db, { players: 4, bots: 0 })
    for (const n of [1, 2, 3]) await mintSeat(db, m, user(n))
    await expect(mintSeat(db, m, user(4), NOW, live({ capacity: 3, humans: 1 }))).rejects.toThrow(MatchFullError)
  })

  it('turns newcomers away once play has begun, but gives a seated player their link back', async () => {
    const db = await testDb()
    const m = await seedMatch(db, { players: 4, bots: 0 })
    const first = await mintSeat(db, m, user(1), NOW, live())
    const playing = live({ phase: 'playing', humans: 1 })
    await expect(mintSeat(db, m, user(2), NOW, playing)).rejects.toThrow(MatchStartedError)
    expect((await mintSeat(db, m, user(1), NOW, playing)).seat.id).toBe(first.seat.id)
  })

  it('calls a match that ended closed, not started', async () => {
    const db = await testDb()
    const m = await seedMatch(db)
    await expect(mintSeat(db, m, user(2), NOW, live({ phase: 'ended' }))).rejects.toThrow(MatchClosedError)
  })

  it('does not reopen a match whose result landed while the game was being asked', async () => {
    const db = await testDb()
    const stale = await seedMatch(db)
    await db.update(matches).set({ status: 'completed' }).where(eq(matches.id, stale.id))
    await expect(mintSeat(db, stale, user(2))).rejects.toThrow(MatchClosedError)
    const [after] = await db.select().from(matches).where(eq(matches.id, stale.id))
    expect(after!.status).toBe('completed')
  })

  it('keeps a match open for as long as the game says the room is waiting', async () => {
    const db = await testDb()
    const m = await seedMatch(db, { expiresAt: new Date(NOW.getTime() - 60_000) })
    await expect(mintSeat(db, m, user(2), NOW)).rejects.toThrow(MatchClosedError)
    await mintSeat(db, m, user(2), NOW, live())
    const [after] = await db.select().from(matches).where(eq(matches.id, m.id))
    expect(after!.expiresAt!.getTime()).toBeGreaterThan(NOW.getTime())
  })

  it('gives the seat of someone who never came to the next person, and holds it again if they ask again', async () => {
    const db = await testDb()
    const m = await seedMatch(db, { players: 2, bots: 0, createdByDiscordId: 'u1' })
    const at = (min: number) => new Date(NOW.getTime() + min * 60_000)
    const table = live({ capacity: 2, humans: 1, names: ['P1'] })
    await mintSeat(db, m, user(1), NOW, live({ capacity: 2 }))
    await mintSeat(db, m, user(2), NOW, table)
    await expect(mintSeat(db, m, user(3), at(4), table)).rejects.toThrow(MatchFullError)
    expect((await mintSeat(db, m, user(2), at(6), table)).reused).toBe(true)
    await expect(mintSeat(db, m, user(3), at(7), table)).rejects.toThrow(MatchFullError)
    expect((await mintSeat(db, m, user(3), at(12), table)).reused).toBe(false)
  })

  it('gives the host no longer than anyone else to arrive', async () => {
    const db = await testDb()
    const m = await seedMatch(db, { players: 2, bots: 0, createdByDiscordId: 'u1' })
    await mintSeat(db, m, user(1), NOW, live({ capacity: 2, tokens: [] }))
    const table = live({ capacity: 2, humans: 1, names: ['P2'], tokens: [] })
    await expect(mintSeat(db, m, user(3), new Date(NOW.getTime() + 4 * 60_000), table)).rejects.toThrow(MatchFullError)
    expect((await mintSeat(db, m, user(3), new Date(NOW.getTime() + 6 * 60_000), table)).reused).toBe(false)
  })
})
