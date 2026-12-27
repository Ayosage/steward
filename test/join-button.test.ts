import { describe, expect, it, vi } from 'vitest'
import { matches, seats } from '../src/db/schema.js'
import { handleJoinButton, isJoinButton } from '../src/interactions/join.js'
import type { LiveResult } from '../src/game-client.js'
import { countingDb, testDb } from './helpers/db.js'

async function seed(db: Awaited<ReturnType<typeof testDb>>, status = 'pending' as const) {
  const [m] = await db
    .insert(matches)
    .values({
      guildId: 'g1', channelId: 'c1', gameSlug: 'catan', code: 'ABCD',
      joinUrl: 'http://play.example/?join=ABCD', callbackToken: 'cb_x',
      createdByDiscordId: 'u1', players: 4, bots: 0, status,
    })
    .returning()
  return m!
}

function fakeButton(customId: string) {
  return {
    customId,
    user: { id: 'u2', displayName: 'Alice' },
    deferReply: vi.fn(async (_opts: { flags?: number }) => undefined),
    editReply: vi.fn(async (_opts: { content: string }) => undefined),
  }
}

const answer = (result: LiveResult) => vi.fn(async () => result)
const unreachable = answer({ kind: 'unreachable' })

describe('join button', () => {
  it('recognizes only join customIds', () => {
    expect(isJoinButton('join:7')).toBe(true)
    expect(isJoinButton('roles:pick')).toBe(false)
  })

  it('replies ephemerally with a personal seat link', async () => {
    const db = await testDb()
    const m = await seed(db)
    const i = fakeButton(`join:${m.id}`)
    await handleJoinButton(i as never, db, unreachable)
    expect(i.deferReply.mock.calls[0]![0].flags).toBeTruthy()
    expect(i.editReply.mock.calls[0]![0].content).toContain('seat=st_')
    expect(await db.select().from(seats)).toHaveLength(1)
  })

  it('tells the user when the match is closed', async () => {
    const db = await testDb()
    const m = await seed(db, 'expired' as never)
    const i = fakeButton(`join:${m.id}`)
    await handleJoinButton(i as never, db, unreachable)
    expect(i.editReply.mock.calls[0]![0].content).toContain('closed')
  })

  it('handles a vanished match without throwing', async () => {
    const db = await testDb()
    const i = fakeButton('join:999')
    await handleJoinButton(i as never, db, unreachable)
    expect(i.editReply.mock.calls[0]![0].content).toContain('no longer exists')
  })

  it('answers Discord before it touches the database or the game', async () => {
    const raw = await testDb()
    const m = await seed(raw)
    const { db, calls } = countingDb(raw)
    const i = fakeButton(`join:${m.id}`)
    const live = vi.fn(async (): Promise<LiveResult> => ({ kind: 'unreachable' }))
    const before: number[] = []
    i.deferReply.mockImplementation(async () => void before.push(calls.length, live.mock.calls.length))
    await handleJoinButton(i as never, db, live)
    expect(before).toEqual([0, 0])
    expect(live).toHaveBeenCalledTimes(1)
  })

  it('uses the live table size', async () => {
    const db = await testDb()
    const m = await seed(db)
    const i = fakeButton(`join:${m.id}`)
    await handleJoinButton(i as never, db, answer({ kind: 'ok', table: { phase: 'waiting', capacity: 2, humans: 2, names: [] } }))
    expect(i.editReply.mock.calls[0]![0].content).toBe('All seats are taken.')
  })

  it('says so when the match has started, and when the game no longer has it', async () => {
    const db = await testDb()
    const m = await seed(db)
    const started = fakeButton(`join:${m.id}`)
    await handleJoinButton(started as never, db, answer({ kind: 'ok', table: { phase: 'playing', capacity: 4, humans: 2, names: [] } }))
    expect(started.editReply.mock.calls[0]![0].content).toBe('That match has already started.')
    const gone = fakeButton(`join:${m.id}`)
    await handleJoinButton(gone as never, db, answer({ kind: 'gone' }))
    expect(gone.editReply.mock.calls[0]![0].content).toBe('This match is closed.')
    expect(await db.select().from(seats)).toHaveLength(0)
  })
})
