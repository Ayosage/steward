import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AddressInfo } from 'node:net'
import type http from 'node:http'
import type { Db } from '../src/db/index.js'
import { matches, seats, type MatchRow } from '../src/db/schema.js'
import { GameLaunchError, type createGameMatch, type LiveResult } from '../src/game-client.js'
import type { GameDef } from '../src/games.js'
import { createHubHandler, type HubDeps } from '../src/hub/routes.js'
import { createHubState } from '../src/hub/state.js'
import { HUB_LINK_MS, signHubToken, type HubIdentity } from '../src/hub/token.js'
import { launchMatch } from '../src/matches.js'
import { createWebhookServer } from '../src/webhook-server.js'
import { countingDb, testDb } from './helpers/db.js'

const ORIGIN = 'https://hub.example'
const ANA: HubIdentity = { userId: 'ana', userName: 'Ana', guildId: 'g1', guildName: 'Game Night', channelId: 'c1' }
const LOU: HubIdentity = { ...ANA, userId: 'lou', userName: 'Lou' }

let server: http.Server | undefined
afterEach(() => server?.close())

async function setup(raw?: Db, over: Partial<HubDeps> = {}) {
  const base = raw ?? (await testDb())
  const { db, calls } = countingDb(base)
  let n = 0
  const createMatch = vi.fn<typeof createGameMatch>(async () => {
    n++
    return { code: `R${n}`, joinUrl: `http://play.example/?join=R${n}`, expiresAt: new Date(Date.now() + 1800_000).toISOString() }
  })
  const live = vi.fn(async (_g: GameDef, _c: string): Promise<LiveResult> => ({
    kind: 'ok', table: { phase: 'waiting', capacity: 4, humans: 0, names: [] },
  }))
  const announce = vi.fn(async (_m: MatchRow) => undefined)
  const state = createHubState({ db, live, health: async () => true })
  // the limits stand still, so a slow machine cannot refill them mid-test
  const frozen = Date.now()
  const hub = createHubHandler({
    db, state, live, announce, member: async () => true, secret: 'secret', origin: ORIGIN, publicBaseUrl: 'http://steward.example', limitClock: () => frozen,
    launch: (args) => launchMatch({ ...args, createMatch }), ...over,
  })
  server = createWebhookServer({ db, onResult: async () => undefined, isGatewayReady: () => true, hub })
  await new Promise<void>((r) => server!.listen(0, r))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const call = async (method: string, path: string, opts: { as?: HubIdentity; token?: string; body?: unknown; headers?: Record<string, string> } = {}) => {
    const token = opts.token ?? (opts.as ? signHubToken(opts.as, 'secret') : undefined)
    const res = await fetch(url + path, {
      method,
      headers: { origin: ORIGIN, ...(token ? { authorization: `Bearer ${token}` } : {}), ...opts.headers },
      ...(opts.body === undefined ? {} : { body: typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body) }),
    })
    const text = await res.text()
    return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : null }
  }
  const start = (as = ANA, game = 'catan') => call('POST', '/hub/matches', { as, body: { game } })
  const join = (id: number | string, as = LOU) => call('POST', `/hub/matches/${id}/join`, { as })
  return { db: base, calls, createMatch, live, announce, call, start, join, url }
}

describe('GET /hub', () => {
  it('shows the server the link was made in', async () => {
    const { call } = await setup()
    const res = await call('GET', '/hub', { as: ANA })
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ server: 'Game Night', you: 'Ana', games: [{ slug: 'catan' }, { slug: 'wordy' }, { slug: 'tak' }, { slug: 'sneak' }] })
    expect(res.headers.get('cache-control')).toBe('no-store')
  })

  it('refuses bad links without touching the database', async () => {
    const { call, calls } = await setup()
    const good = signHubToken(ANA, 'secret')
    const old = signHubToken(ANA, 'secret', Date.now() - HUB_LINK_MS - 1000)
    expect(await call('GET', '/hub')).toMatchObject({ status: 401, body: { error: 'invalid' } })
    expect(await call('GET', '/hub', { token: signHubToken(ANA, 'forged') })).toMatchObject({ status: 401, body: { error: 'invalid' } })
    expect(await call('GET', '/hub', { token: good.replace('v1.', 'v1.A') })).toMatchObject({ status: 401, body: { error: 'invalid' } })
    expect(await call('GET', '/hub', { token: old })).toMatchObject({ status: 401, body: { error: 'expired' } })
    expect(await call('POST', '/hub/matches', { token: old, body: { game: 'catan' } })).toMatchObject({ status: 401 })
    expect(calls).toEqual([])
  })
})

describe('POST /hub/matches', () => {
  it('starts a match in the link\'s server and channel, announces it, and returns the seat', async () => {
    const { db, start, announce, createMatch } = await setup()
    const res = await start()
    expect(res.status).toBe(201)
    const [m] = await db.select().from(matches)
    const [seat] = await db.select().from(seats)
    expect(m).toMatchObject({ guildId: 'g1', channelId: 'c1', gameSlug: 'catan', createdByDiscordId: 'ana', players: 4, bots: 0 })
    expect(res.body.url).toBe(`http://play.example/?join=R1&seat=${seat!.seatToken}&name=Ana`)
    expect(announce).toHaveBeenCalledTimes(1)
    expect(createMatch.mock.calls[0]![1].callback.url).toBe('http://steward.example/webhooks/results')
  })

  it('opens one match for ten clicks at once', async () => {
    const { db, start, announce } = await setup()
    const all = await Promise.all(Array.from({ length: 10 }, () => start()))
    expect(new Set(all.map((r) => r.body.url)).size).toBe(1)
    expect(all.every((r) => r.status === 201 || r.status === 200)).toBe(true)
    expect(await db.select().from(matches)).toHaveLength(1)
    expect(announce).toHaveBeenCalledTimes(1)
  })

  it('reopens the match you already host, as often as you like', async () => {
    const { start } = await setup()
    const first = await start()
    for (let i = 0; i < 8; i++) expect(await start()).toMatchObject({ status: 200, body: { url: first.body.url } })
  })

  it('allows five new matches in ten minutes per person', async () => {
    const { start, live } = await setup()
    live.mockResolvedValue({ kind: 'ok', table: { phase: 'playing', capacity: 4, humans: 4, names: [] } })
    for (let i = 0; i < 5; i++) expect((await start()).status).toBe(201)
    const refused = await start()
    expect(refused).toMatchObject({ status: 429, body: { error: 'slow_down' } })
    expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0)
    expect((await start(LOU)).status).toBe(201)
  })

  it.each([['an unknown game', { game: 'chess' }], ['no game', {}], ['not JSON', '{'], ['a list', '[]']])('refuses %s', async (_w, body) => {
    const { call, createMatch } = await setup()
    expect(await call('POST', '/hub/matches', { as: ANA, body })).toMatchObject({ status: 422, body: { error: 'bad_request' } })
    expect(createMatch).not.toHaveBeenCalled()
  })

  it('refuses a body over 1 KB', async () => {
    const { call } = await setup()
    expect(await call('POST', '/hub/matches', { as: ANA, body: { game: 'catan', pad: 'x'.repeat(2000) } })).toMatchObject({ status: 413 })
  })

  it('says the game is down when it cannot launch, and lets you try again', async () => {
    const { start, createMatch } = await setup()
    createMatch.mockRejectedValueOnce(new GameLaunchError('could not reach the game server'))
    expect(await start()).toMatchObject({ status: 502, body: { error: 'game_down' } })
    expect((await start()).status).toBe(201)
  })

  it('starts a new one when the match you hosted finished a moment ago', async () => {
    const db = await testDb()
    const [done] = await db.insert(matches).values({
      guildId: 'g1', channelId: 'c1', gameSlug: 'catan', code: 'DONE', joinUrl: 'http://play.example/?join=DONE',
      callbackToken: 'cb_done', createdByDiscordId: 'ana', players: 4, bots: 0, status: 'completed',
    }).returning()
    const { start } = await setup(db, { state: { view: async () => { throw new Error('unused') }, hosted: async () => ({ match: { ...done!, status: 'pending' as const }, table: { phase: 'waiting' as const, capacity: 4, humans: 0, names: [] } }) } })
    expect((await start()).status).toBe(201)
  })

  it('still opens the match when Discord will not take the message', async () => {
    const { start, announce } = await setup()
    announce.mockRejectedValueOnce(new Error('Missing Access'))
    expect((await start()).status).toBe(201)
  })
})

describe('POST /hub/matches/:id/join', () => {
  it('takes a seat, and gives the same one back next time', async () => {
    const { db, start, join } = await setup()
    await start()
    const first = await join(1)
    expect(first.status).toBe(200)
    expect(first.body.url).toMatch(/^http:\/\/play\.example\/\?join=R1&seat=st_[\w-]+&name=Lou$/)
    expect((await join(1)).body.url).toBe(first.body.url)
    expect(await db.select().from(seats)).toHaveLength(2)
  })

  it('answers the same for another server\'s match and one that never was', async () => {
    const { db, start, join } = await setup()
    await start({ ...ANA, guildId: 'g2' })
    const other = await join(1), none = await join(999)
    expect(other).toMatchObject({ status: 404, body: { error: 'gone' } })
    expect(none.body).toEqual(other.body)
    expect(none.status).toBe(404)
    for (const odd of ['0', '-1', '1.5', 'x', '99999999999999']) expect((await join(odd)).status).toBe(404)
    expect(await db.select().from(seats)).toHaveLength(1)
  })

  it.each([
    ['full', 409, { kind: 'ok', table: { phase: 'waiting', capacity: 3, humans: 3, names: [] } }],
    ['started', 409, { kind: 'ok', table: { phase: 'playing', capacity: 4, humans: 2, names: [] } }],
    ['gone', 404, { kind: 'gone' }],
    ['game_down', 502, { kind: 'unreachable' }],
  ] as [string, number, LiveResult][])('says %s', async (error, status, result) => {
    const { start, join, live } = await setup()
    await start()
    live.mockResolvedValue(result)
    expect(await join(1)).toMatchObject({ status, body: { error } })
  })
})

describe('leaving the server', () => {
  it('ends the link of somebody who is no longer in the server, before any other work', async () => {
    const member = vi.fn(async (_g: string, u: string) => u !== 'ana')
    const { call, start, join, calls, createMatch } = await setup(undefined, { member })
    expect(await call('GET', '/hub', { as: ANA })).toMatchObject({ status: 401, body: { error: 'invalid' } })
    expect((await start()).status).toBe(401)
    expect((await join(1, ANA)).status).toBe(401)
    expect(calls).toEqual([])
    expect(createMatch).not.toHaveBeenCalled()
    expect((await call('GET', '/hub', { as: LOU })).status).toBe(200)
    expect(member).toHaveBeenCalledWith('g1', 'ana')
  })

  it('does not guess when Discord cannot say, and does not end the link either', async () => {
    const { call } = await setup(undefined, { member: async () => { throw new Error('Discord is down') } })
    expect((await call('GET', '/hub', { as: ANA })).status).toBe(500)
  })
})

describe('the edges', () => {
  it('names the hub as the only origin on every answer, whoever asks', async () => {
    const { call } = await setup()
    const evil = { headers: { origin: 'https://evil.example' } }
    const answers = [
      await call('GET', '/hub', { as: ANA, ...evil }),
      await call('GET', '/hub', evil),
      await call('GET', '/hub/nope', { as: ANA, ...evil }),
      await call('POST', '/hub/matches/9/join', { as: ANA, ...evil }),
    ]
    expect(answers.map((a) => a.status)).toEqual([200, 401, 404, 404])
    for (const a of answers) expect(a.headers.get('access-control-allow-origin')).toBe(ORIGIN)
  })

  it('answers a preflight', async () => {
    const { call } = await setup()
    const res = await call('OPTIONS', '/hub/matches')
    expect(res.status).toBe(204)
    expect(res.headers.get('access-control-allow-origin')).toBe(ORIGIN)
    expect(res.headers.get('access-control-allow-headers')).toBe('authorization, content-type')
    expect(res.headers.get('access-control-allow-methods')).toBe('GET, POST, OPTIONS')
  })

  it('allows a person 60 requests a minute', async () => {
    const { call } = await setup()
    const codes: number[] = []
    for (let i = 0; i < 62; i++) codes.push((await call('GET', '/hub', { as: ANA })).status)
    expect(codes.slice(0, 60).every((c) => c === 200)).toBe(true)
    expect(codes.slice(60)).toEqual([429, 429])
    expect((await call('GET', '/hub', { as: LOU })).status).toBe(200)
  })

  it('limits an address before looking at its token, and leaves the results webhook alone', async () => {
    const { call, url } = await setup()
    const codes: number[] = []
    for (let i = 0; i < 123; i++) codes.push((await call('GET', '/hub', { token: 'junk' })).status)
    expect(codes[119]).toBe(401)
    expect(codes.slice(120)).toEqual([429, 429, 429])
    const refused = await call('GET', '/hub', { as: ANA })
    expect(refused.status).toBe(429)
    expect(refused.headers.get('access-control-allow-origin')).toBe(ORIGIN)
    expect((await fetch(`${url}/webhooks/results`, { method: 'POST' })).status).toBe(401)
  })

  it('is not there at all without a hub', async () => {
    const db = await testDb()
    server = createWebhookServer({ db, onResult: async () => undefined, isGatewayReady: () => true })
    await new Promise<void>((r) => server!.listen(0, r))
    const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/hub`)
    expect(res.status).toBe(404)
  })

  it('answers 500 with the hub origin when something breaks inside', async () => {
    const { call } = await setup(undefined, { state: { view: async () => { throw new Error('boom') }, hosted: async () => null } })
    const res = await call('GET', '/hub', { as: ANA })
    expect(res.status).toBe(500)
    expect(res.headers.get('access-control-allow-origin')).toBe(ORIGIN)
  })
})
