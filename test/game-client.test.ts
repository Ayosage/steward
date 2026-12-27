import { describe, expect, it, vi } from 'vitest'
import { createGameMatch, fetchLiveTable, GameLaunchError } from '../src/game-client.js'
import type { GameDef } from '../src/games.js'

const GAME: GameDef = {
  slug: 'catan', name: 'CATAN (Meridian)', launchUrl: 'http://game.example',
  tokenEnvVar: 'TEST_LAUNCH_TOKEN', minPlayers: 3, maxPlayers: 8, maxBots: 7, defaultPlayers: 4,
}
const BODY = { players: 4, bots: 1, callback: { url: 'http://steward.example/webhooks/results', token: 'cb_t' } }

function okFetch(body: unknown, status = 201) {
  return vi.fn(async () => new Response(JSON.stringify(body), { status }))
}

describe('createGameMatch', () => {
  it('POSTs the v1 body with the bearer token from the game env var', async () => {
    process.env.TEST_LAUNCH_TOKEN = 'sekrit'
    const fetchFn = okFetch({ code: 'ABCD', joinUrl: 'http://play.example/?join=ABCD', expiresAt: '2026-08-27T12:00:00Z' })
    const match = await createGameMatch(GAME, BODY, fetchFn)
    expect(match.code).toBe('ABCD')
    expect(fetchFn).toHaveBeenCalledWith('http://game.example/matches', {
      method: 'POST',
      headers: { authorization: 'Bearer sekrit', 'content-type': 'application/json' },
      body: JSON.stringify(BODY),
      signal: expect.any(AbortSignal),
    })
  })

  it('throws GameLaunchError carrying the server message on non-201', async () => {
    const fetchFn = okFetch({ error: 'players must be 3..8' }, 422)
    await expect(createGameMatch(GAME, BODY, fetchFn)).rejects.toThrow(GameLaunchError)
    await expect(createGameMatch(GAME, BODY, fetchFn)).rejects.toThrow(/players must be 3\.\.8/)
  })

  it.each([['not JSON', '<html>'], ['the wrong shape', '{"code":"ABCD"}']])('throws GameLaunchError when the 201 is %s', async (_w, body) => {
    await expect(createGameMatch(GAME, BODY, async () => new Response(body, { status: 201 }))).rejects.toThrow(GameLaunchError)
  })

  it('gives up on a game that never answers', async () => {
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => AbortSignal.abort())
    const silent = (async (_u: unknown, init?: RequestInit) => {
      init!.signal!.throwIfAborted()
      return new Promise(() => undefined)
    }) as typeof fetch
    await expect(createGameMatch(GAME, BODY, silent)).rejects.toThrow(GameLaunchError)
    expect(AbortSignal.timeout).toHaveBeenCalledWith(5_000)
    vi.restoreAllMocks()
  })

  it('wraps network failures in GameLaunchError', async () => {
    const fetchFn = vi.fn(async () => {
      throw new Error('ECONNREFUSED')
    })
    await expect(createGameMatch(GAME, BODY, fetchFn)).rejects.toThrow(GameLaunchError)
  })
})

describe('fetchLiveTable', () => {
  const LOBBY = {
    phase: 'waiting', seats: ['seat-0', 'seat-1', 'bot-2'], connected: [true, false, true],
    targetPlayers: 6, botCount: 1, seatNames: ['Ana', 'Lou', 'Bot'],
  }

  it('asks for the room with the launch token and counts people, not bots', async () => {
    process.env.TEST_LAUNCH_TOKEN = 'sekrit'
    const fetchFn = vi.fn<typeof fetch>(async () => Response.json(LOBBY))
    expect(await fetchLiveTable(GAME, 'ABCD', fetchFn)).toEqual({
      kind: 'ok',
      table: { phase: 'waiting', capacity: 5, humans: 2, names: ['Ana', 'Lou'] },
    })
    const [url, init] = fetchFn.mock.calls[0]!
    expect(url).toBe('http://game.example/matches/ABCD')
    expect(init!.headers).toEqual({ authorization: 'Bearer sekrit' })
  })

  it('says gone when the game has no such room', async () => {
    expect(await fetchLiveTable(GAME, 'ABCD', async () => new Response('no such match', { status: 404 }))).toEqual({ kind: 'gone' })
  })

  it.each([
    ['a server error', async () => new Response('x', { status: 500 })],
    ['malformed JSON', async () => new Response('<html>', { status: 200 })],
    ['the wrong shape', async () => Response.json({ phase: 'waiting' })],
    ['a network error', async () => { throw new Error('ECONNREFUSED') }],
  ])('says unreachable on %s', async (_what, fetchFn) => {
    expect(await fetchLiveTable(GAME, 'ABCD', fetchFn as typeof fetch)).toEqual({ kind: 'unreachable' })
  })

  it('gives up on a silent game after 1500 ms', async () => {
    const silent = ((_url: unknown, init?: RequestInit) =>
      new Promise((_, reject) => init!.signal!.addEventListener('abort', () => reject(new Error('aborted'))))) as typeof fetch
    const started = Date.now()
    expect(await fetchLiveTable(GAME, 'ABCD', silent)).toEqual({ kind: 'unreachable' })
    expect(Date.now() - started).toBeGreaterThanOrEqual(1400)
  })
})
