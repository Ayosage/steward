import { describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import type { Db } from '../src/db/index.js'
import { matches, seats } from '../src/db/schema.js'
import { leaderboard, playerStats, topWinners } from '../src/stats.js'
import { testDb } from './helpers/db.js'

let nextCode = 0
async function finishedMatch(
  db: Db,
  guildId: string,
  results: Array<{ user: string | null; winner: boolean }>,
  status: 'completed' | 'abandoned' = 'completed',
  gameSlug = 'catan',
) {
  const code = `M${nextCode++}`
  const [m] = await db
    .insert(matches)
    .values({
      guildId, channelId: 'c1', gameSlug, code, joinUrl: `http://p.example/?join=${code}`,
      callbackToken: `cb_${code}`, createdByDiscordId: 'u0',
      players: results.length, bots: 0, status, finishedAt: new Date(),
    })
    .returning()
  await db.insert(seats).values(
    results.map((r, i) => ({
      matchId: m!.id, seatToken: `st_${code}_${i}`, discordUserId: r.user,
      displayName: r.user ?? 'Anon', placement: i + 1, winner: r.winner,
    })),
  )
}

describe('playerStats', () => {
  it('computes games, wins, and win rate per game, excluding abandoned matches', async () => {
    const db = await testDb()
    await finishedMatch(db, 'g1', [{ user: 'u1', winner: true }, { user: 'u2', winner: false }])
    await finishedMatch(db, 'g1', [{ user: 'u1', winner: false }, { user: 'u2', winner: true }])
    await finishedMatch(db, 'g1', [{ user: 'u1', winner: false }, { user: 'u2', winner: true }])
    await finishedMatch(db, 'g1', [{ user: 'u1', winner: true }], 'abandoned')
    const rows = await playerStats(db, 'g1', 'u1')
    expect(rows).toEqual([{ gameSlug: 'catan', games: 3, wins: 1, winRate: 1 / 3 }])
  })

  it('scopes to the guild', async () => {
    const db = await testDb()
    await finishedMatch(db, 'g1', [{ user: 'u1', winner: true }, { user: 'u2', winner: false }])
    await finishedMatch(db, 'g2', [{ user: 'u1', winner: true }, { user: 'u2', winner: false }])
    const rows = await playerStats(db, 'g1', 'u1')
    expect(rows[0]!.games).toBe(1)
  })
})

describe('leaderboard', () => {
  it('ranks by wins then win rate and skips anonymous seats', async () => {
    const db = await testDb()
    // u1: 2 wins / 4 games (50%); u2: 2 wins / 2 games (100%) → tiebreak on rate; u3: 0 wins; one anonymous seat
    await finishedMatch(db, 'g1', [{ user: 'u1', winner: true }, { user: 'u3', winner: false }, { user: null, winner: false }])
    await finishedMatch(db, 'g1', [{ user: 'u1', winner: true }, { user: 'u3', winner: false }])
    await finishedMatch(db, 'g1', [{ user: 'u1', winner: false }, { user: 'u2', winner: true }])
    await finishedMatch(db, 'g1', [{ user: 'u1', winner: false }, { user: 'u2', winner: true }])
    const rows = await leaderboard(db, 'g1', 'catan')
    expect(rows.map((r) => r.discordUserId)).toEqual(['u2', 'u1', 'u3'])
    expect(rows[0]).toEqual({ discordUserId: 'u2', games: 2, wins: 2, winRate: 1 })
  })
})

describe('what counts', () => {
  it('ignores wins over bots, over guests and over yourself', async () => {
    const db = await testDb()
    for (let i = 0; i < 5; i++) await finishedMatch(db, 'g1', [{ user: 'u1', winner: true }, { user: null, winner: false }])
    expect(await playerStats(db, 'g1', 'u1')).toEqual([])
    expect(await leaderboard(db, 'g1', 'catan')).toEqual([])
    expect(await topWinners(db, 'g1', 'catan', 5)).toEqual([])
  })

  it('does not count a game against someone who gave their seat up, or for the one left alone', async () => {
    const db = await testDb()
    await finishedMatch(db, 'g1', [{ user: 'u1', winner: true }, { user: 'u2', winner: false }, { user: 'u3', winner: false }])
    await db.update(seats).set({ placement: null }).where(eq(seats.discordUserId, 'u3'))
    expect(await playerStats(db, 'g1', 'u3')).toEqual([])
    expect((await playerStats(db, 'g1', 'u1'))[0]).toMatchObject({ games: 1, wins: 1 })
    await db.update(seats).set({ placement: null }).where(eq(seats.discordUserId, 'u2'))
    expect(await playerStats(db, 'g1', 'u1')).toEqual([])
  })
})

describe('topWinners', () => {
  it('ranks winners of completed matches in this server by wins, under their latest name', async () => {
    const db = await testDb()
    let k = 0
    const play = async (over: Partial<typeof matches.$inferInsert>, people: [string | null, string | null, boolean][]) => {
      k++
      const [m] = await db.insert(matches).values({
        guildId: 'g1', channelId: 'c1', gameSlug: 'catan', code: `T${k}`, joinUrl: 'http://p/', callbackToken: `cb_top${k}`,
        createdByDiscordId: 'a', players: 4, bots: 0, status: 'completed', ...over,
      }).returning()
      for (const [id, name, winner] of people)
        await db.insert(seats).values({ matchId: m!.id, seatToken: `st_top${k}_${id}_${name}`, discordUserId: id, displayName: name, winner, placement: winner ? 1 : 2 })
    }
    await play({}, [['a', 'Old Ana', true], ['b', 'Bo', false]])
    await play({}, [['a', 'Ana', true], ['c', null, false]])
    await play({}, [['c', null, true], ['b', 'Bo', false], [null, 'Guest', false]])
    await play({}, [[null, 'Guest', true]])
    await play({ status: 'abandoned' }, [['b', 'Bo', true], ['a', 'Ana', false]])
    await play({ guildId: 'g2' }, [['b', 'Bo', true], ['a', 'Ana', false]])
    await play({ gameSlug: 'wordy' }, [['b', 'Bo', true], ['a', 'Ana', false]])
    expect(await topWinners(db, 'g1', 'catan', 5)).toEqual([{ name: 'Ana', wins: 2 }, { name: 'Player', wins: 1 }])
    expect(await topWinners(db, 'g1', 'catan', 1)).toHaveLength(1)
  })
})
