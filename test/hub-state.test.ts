import { describe, expect, it, vi } from 'vitest'
import type { Db } from '../src/db/index.js'
import { matches, seats, type MatchRow } from '../src/db/schema.js'
import type { LiveResult, LiveTable } from '../src/game-client.js'
import { getGame, type GameDef } from '../src/games.js'
import { guildChanged } from '../src/guild-changes.js'
import { createHubState } from '../src/hub/state.js'
import type { HubIdentity } from '../src/hub/token.js'
import { launchMatch, mintSeat } from '../src/matches.js'
import { processResult } from '../src/results.js'
import { countingDb, testDb } from './helpers/db.js'

const ANA: HubIdentity = { userId: 'ana', userName: 'Ana', guildId: 'g1', guildName: 'Game Night', channelId: 'c1' }
const LOU: HubIdentity = { ...ANA, userId: 'lou', userName: 'Lou' }

let n = 0
async function add(db: Db, over: Partial<typeof matches.$inferInsert> = {}, people: [string, string][] = [['ana', 'Ana']]): Promise<MatchRow> {
  n++
  const [m] = await db
    .insert(matches)
    .values({
      guildId: 'g1', channelId: 'c1', gameSlug: 'catan', code: `M${n}`, joinUrl: `http://play.example/?join=M${n}`,
      callbackToken: `cb_${n}`, createdByDiscordId: 'ana', players: 4, bots: 0,
      expiresAt: new Date(Date.now() + 1800_000), ...over,
    })
    .returning()
  for (const [id, name] of people) await db.insert(seats).values({ matchId: m!.id, seatToken: `st_${n}_${id}`, discordUserId: id, displayName: name })
  return m!
}

const waiting = (over: Partial<LiveTable> = {}): LiveResult => ({
  kind: 'ok', table: { phase: 'waiting', capacity: 4, humans: 1, names: ['Ana'], ...over },
})

function setup(db: Db, answers: Record<string, LiveResult> = {}) {
  const clock = { now: Date.now() }
  const live = vi.fn(async (_g: GameDef, code: string): Promise<LiveResult> => answers[code] ?? waiting())
  const health = vi.fn(async (_g: GameDef) => true)
  const state = createHubState({ db, live, health, now: () => clock.now })
  const catan = async (id = ANA) => (await state.view(id)).games.find((g) => g.slug === 'catan')!
  return { state, live, health, clock, catan, answers }
}

describe('hub view: open matches', () => {
  it('names the server, the person and every game, even with nothing open', async () => {
    const { state } = setup(await testDb())
    expect(await state.view(ANA)).toEqual({
      server: 'Game Night', you: 'Ana',
      games: [{ slug: 'catan', up: true, matches: [], wins: [] }, { slug: 'wordy', up: true, matches: [], wins: [] }, { slug: 'tak', up: true, matches: [], wins: [] }, { slug: 'sneak', up: true, matches: [], wins: [] }],
    })
  })

  it('lists a waiting match with who is in and what is free', async () => {
    const db = await testDb()
    const m = await add(db, {}, [['ana', 'Ana'], ['kit', 'Kit']])
    const { catan } = setup(db)
    expect((await catan(LOU)).matches).toEqual([{ id: m.id, host: 'Ana', names: ['Ana', 'Kit'], free: 2, size: 4, mine: false }])
  })

  it('shows only this server', async () => {
    const db = await testDb()
    await add(db, { guildId: 'g2' })
    const { catan, live } = setup(db)
    expect((await catan()).matches).toEqual([])
    expect(live).not.toHaveBeenCalled()
  })

  it('leaves out started, ended, vanished, finished and expired matches', async () => {
    const db = await testDb()
    const a = await add(db), b = await add(db), c = await add(db)
    await add(db, { status: 'completed' })
    await add(db, { expiresAt: new Date(Date.now() - 25 * 3600_000) })
    const { catan, live } = setup(db, {
      [a.code]: waiting({ phase: 'playing' }), [b.code]: waiting({ phase: 'ended' }), [c.code]: { kind: 'gone' },
    })
    expect((await catan()).matches).toEqual([])
    expect(live).toHaveBeenCalledTimes(3)
  })

  it('hides a full match, except from someone with a seat in it', async () => {
    const db = await testDb()
    const m = await add(db)
    const { catan } = setup(db, { [m.code]: waiting({ capacity: 3, humans: 5, names: ['Ana', 'B', 'C', 'D', 'E'] }) })
    expect((await catan(LOU)).matches).toEqual([])
    expect((await catan(ANA)).matches).toMatchObject([{ free: 0, mine: true }])
  })

  it('counts a person who came in by code', async () => {
    const db = await testDb()
    const m = await add(db)
    const { catan } = setup(db, { [m.code]: waiting({ humans: 3, names: ['Ana', '', 'Zed'] }) })
    expect((await catan(LOU)).matches[0]).toMatchObject({ names: ['Ana', 'Player', 'Zed'], free: 1 })
  })
})

describe('hub view: cost', () => {
  it('reads the database once and each match once for twenty refreshes in five seconds', async () => {
    const raw = await testDb()
    await add(raw)
    const { db, calls } = countingDb(raw)
    const { state, live } = setup(db)
    await state.view(ANA)
    const loaded = calls.length
    expect(loaded).toBeGreaterThan(0)
    await Promise.all(Array.from({ length: 19 }, (_, i) => state.view(i % 2 ? ANA : LOU)))
    expect(calls).toHaveLength(loaded)
    expect(live).toHaveBeenCalledTimes(1)
  })

  it('asks the game again after five seconds, still without the database', async () => {
    const raw = await testDb()
    await add(raw)
    const { db, calls } = countingDb(raw)
    const { state, live, clock } = setup(db)
    await state.view(ANA)
    const loaded = calls.length
    clock.now += 5_001
    await state.view(ANA)
    expect(live).toHaveBeenCalledTimes(2)
    expect(calls).toHaveLength(loaded)
  })

  it('never asks again about a match that is gone, and asks less about one under way', async () => {
    const db = await testDb()
    const a = await add(db), b = await add(db)
    const { state, live, clock } = setup(db, { [a.code]: waiting({ phase: 'playing' }), [b.code]: { kind: 'gone' } })
    await state.view(ANA)
    clock.now += 20_000
    guildChanged('g1')
    await state.view(ANA)
    expect(live).toHaveBeenCalledTimes(2)
    clock.now += 20_000
    await state.view(ANA)
    expect(live.mock.calls.map((c) => c[1]).sort()).toEqual([a.code, a.code, b.code].sort())
  })

  it('looks at the 30 newest matches and no more', async () => {
    const db = await testDb()
    for (let i = 0; i < 32; i++) await add(db, {}, [])
    const { catan, live } = setup(db)
    expect((await catan()).matches).toHaveLength(30)
    expect(live).toHaveBeenCalledTimes(30)
    expect(live.mock.calls.map((c) => c[1])).not.toContain('M' + (n - 31))
  })
})

describe('hub view: staying current', () => {
  it('sees a launch, a new seat and a result on the next refresh', async () => {
    const db = await testDb()
    const { catan } = setup(db)
    expect((await catan()).matches).toHaveLength(0)
    const { match, hostSeat } = await launchMatch({
      db, game: getGame('catan')!, players: 4, bots: 0, guildId: 'g1', channelId: 'c1',
      host: { id: 'ana', displayName: 'Ana' }, publicBaseUrl: 'http://s.example',
      createMatch: async () => ({ code: 'NEWW', joinUrl: 'http://play.example/?join=NEWW', expiresAt: new Date(Date.now() + 1800_000).toISOString() }),
    })
    expect((await catan()).matches[0]).toMatchObject({ free: 3 })
    const { seat } = await mintSeat(db, match, { id: 'lou', displayName: 'Lou' })
    expect((await catan(LOU)).matches[0]).toMatchObject({ free: 2, mine: true, names: ['Ana', 'Lou'] })
    await processResult(db, match.callbackToken, { code: 'NEWW', status: 'completed', seats: [{ seatToken: seat.seatToken, placement: 1, winner: true }, { seatToken: hostSeat.seatToken, placement: 2 }] })
    expect(await catan()).toMatchObject({ matches: [], wins: [{ name: 'Lou', wins: 1 }] })
  })

  it('does not lose a change that lands while it is loading', async () => {
    const raw = await testDb()
    let once = true
    const db = new Proxy(raw as object, {
      get(t, p, r) {
        const v = Reflect.get(t, p, r)
        if (p !== 'select') return v
        return (...a: unknown[]) => {
          if (once) {
            once = false
            guildChanged('g1')
          }
          return (v as (...x: unknown[]) => unknown).apply(t, a)
        }
      },
    }) as Db
    const { catan } = setup(db)
    await catan()
    await add(raw)
    expect((await catan()).matches).toHaveLength(1)
  })

  it('recovers when a load fails', async () => {
    const raw = await testDb()
    let fail = true
    const db = new Proxy(raw as object, {
      get(t, p, r) {
        if (p === 'select' && fail) return () => { throw new Error('connection terminated') }
        return Reflect.get(t, p, r)
      },
    }) as Db
    const { state } = setup(db)
    await expect(state.view(ANA)).rejects.toThrow('connection terminated')
    fail = false
    expect((await state.view(ANA)).games).toHaveLength(4)
  })
})

describe('hub view: a game that is down', () => {
  it('marks that game and leaves the other alone, checking at most every 30 seconds', async () => {
    const { state, health, clock } = setup(await testDb())
    health.mockImplementation(async (g) => g.slug !== 'catan')
    const up = async () => (await state.view(ANA)).games.map((g) => [g.slug, g.up])
    expect(await up()).toEqual([['catan', false], ['wordy', true], ['tak', true], ['sneak', true]])
    clock.now += 29_000
    await up()
    expect(health).toHaveBeenCalledTimes(4)
    health.mockResolvedValue(true)
    clock.now += 2_000
    expect(await up()).toEqual([['catan', true], ['wordy', true], ['tak', true], ['sneak', true]])
  })

  it('stays up when one of its rooms will not answer, and leaves that room out', async () => {
    const db = await testDb()
    const bad = await add(db), good = await add(db)
    const { catan } = setup(db, { [bad.code]: { kind: 'unreachable' } })
    const game = await catan()
    expect(game.up).toBe(true)
    expect(game.matches.map((m) => m.id)).toEqual([good.id])
  })
})

describe('hub view: names', () => {
  it('knows a long Discord name by the short one the table shows', async () => {
    const db = await testDb()
    const m = await add(db, {}, [['ana', 'Alexandra the Magnificent'], ['lou', 'Lou']])
    const { catan } = setup(db, { [m.code]: waiting({ names: ['Alexandra the Magnif'] }) })
    expect((await catan()).matches[0]!.names).toEqual(['Alexandra the Magnif', 'Lou'])
  })

  it('keeps two people with the same name', async () => {
    const db = await testDb()
    const m = await add(db, {}, [['ana', 'Sam'], ['lou', 'Sam']])
    const { catan } = setup(db, { [m.code]: waiting({ names: ['Sam'] }) })
    expect((await catan()).matches[0]!.names).toEqual(['Sam', 'Sam'])
  })
})

describe('hub view: memory', () => {
  it('forgets the server nobody has looked at longest, past 500', async () => {
    const { db, calls } = countingDb(await testDb())
    const { state } = setup(db)
    const look = async (n: number) => {
      const before = calls.length
      await state.view({ ...ANA, guildId: `s${n}` })
      return calls.length > before
    }
    for (let n = 0; n < 500; n++) await look(n)
    expect(await look(0)).toBe(false)
    await look(500)
    expect(await look(0)).toBe(false)
    expect(await look(1)).toBe(true)
  })

  it('gives up on a database that hangs, and tries again next time', async () => {
    vi.useFakeTimers()
    try {
      const stuck = { select: () => ({ from: () => ({ where: () => ({ orderBy: () => new Promise(() => undefined) }) }) }) } as never as Db
      const { state } = setup(stuck)
      const first = expect(state.view(ANA)).rejects.toThrow('timed out')
      await vi.advanceTimersByTimeAsync(10_000)
      await first
      const second = expect(state.view(ANA)).rejects.toThrow('timed out')
      await vi.advanceTimersByTimeAsync(10_000)
      await second
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('hub view: seats and time', () => {
  const MIN = 60_000

  it('gives back the seat of someone who never arrived, after five minutes', async () => {
    const db = await testDb()
    const m = await add(db, {}, [['ana', 'Ana'], ['kit', 'Kit']])
    const { catan, clock } = setup(db, { [m.code]: waiting() })
    expect((await catan(LOU)).matches[0]).toMatchObject({ free: 2, names: ['Ana', 'Kit'] })
    clock.now += 6 * MIN
    expect((await catan(LOU)).matches[0]).toMatchObject({ free: 3, names: ['Ana'] })
  })

  it('trusts the seats the game names over the names at the table', async () => {
    const db = await testDb()
    const m = await add(db, {}, [['ana', 'Ana'], ['kit', 'Kit'], ['lou', 'Lou']])
    const token = (id: string) => `st_${n}_${id}`
    const { catan, clock } = setup(db, { [m.code]: waiting({ capacity: 2, humans: 2, names: ['Queen Ana', 'Lou'], tokens: [token('ana'), token('lou')] }) })
    clock.now += 6 * MIN
    expect((await catan(LOU)).matches[0]).toMatchObject({ free: 0, mine: true, names: ['Queen Ana', 'Lou'] })
    expect((await catan({ ...ANA, userId: 'kit' })).matches).toEqual([])
  })

  it('keeps listing a room that is still waiting after its half hour', async () => {
    const db = await testDb()
    const m = await add(db)
    const { catan, clock } = setup(db)
    clock.now += 45 * MIN
    expect((await catan(LOU)).matches.map((x) => x.id)).toEqual([m.id])
  })

  it('lists a room again when it goes back to waiting', async () => {
    const db = await testDb()
    const m = await add(db)
    const { catan, clock, answers } = setup(db, { [m.code]: waiting({ phase: 'playing' }) })
    expect((await catan(LOU)).matches).toEqual([])
    answers[m.code] = waiting()
    clock.now += 31_000
    expect((await catan(LOU)).matches).toHaveLength(1)
  })

  it('does not let rooms that are gone crowd out the ones that are not', async () => {
    const db = await testDb()
    const keep = await add(db)
    const gone: Record<string, LiveResult> = {}
    for (let i = 0; i < 30; i++) gone[(await add(db)).code] = { kind: 'gone' }
    const { catan } = setup(db, gone)
    expect((await catan(LOU)).matches).toEqual([])
    guildChanged('g1')
    expect((await catan(LOU)).matches.map((x) => x.id)).toEqual([keep.id])
  })
})

describe('hosted', () => {
  it('finds the waiting match this person already hosts, for that game only', async () => {
    const db = await testDb()
    const m = await add(db)
    const { state } = setup(db)
    expect((await state.hosted(ANA, 'catan'))?.match.id).toBe(m.id)
    expect(await state.hosted(ANA, 'wordy')).toBeNull()
    expect(await state.hosted(LOU, 'catan')).toBeNull()
    expect(await state.hosted({ ...ANA, guildId: 'g2' }, 'catan')).toBeNull()
  })

  it('ignores one that has started', async () => {
    const db = await testDb()
    const m = await add(db)
    const { state } = setup(db, { [m.code]: waiting({ phase: 'playing' }) })
    expect(await state.hosted(ANA, 'catan')).toBeNull()
  })
})
