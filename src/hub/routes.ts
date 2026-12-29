import type { IncomingMessage, ServerResponse } from 'node:http'
import { and, eq } from 'drizzle-orm'
import { z } from 'zod'
import type { Db } from '../db/index.js'
import { matches, type MatchRow } from '../db/schema.js'
import { GameLaunchError, type LiveResult } from '../game-client.js'
import { games, getGame, type GameDef } from '../games.js'
import { clientKey, lingerClose, readBody } from '../http.js'
import { MatchClosedError, MatchFullError, MatchStartedError, mintSeat, type LaunchMatchArgs, type LaunchedMatch } from '../matches.js'
import { createWindowLimiter } from '../rate-limit.js'
import type { HubState } from './state.js'
import { verifyHubToken, type HubIdentity } from './token.js'
import { explain } from '../log.js'

export interface HubDeps {
  db: Db
  state: HubState
  secret: string
  /** The hub page's origin: the only one a browser may read these answers from. */
  origin: string
  publicBaseUrl: string
  launch: (args: LaunchMatchArgs) => Promise<LaunchedMatch>
  live: (game: GameDef, code: string) => Promise<LiveResult>
  /** Still in the server the link was made in? A link outlives a kick or a ban by up to a week. Throws when nobody can say. */
  member: (guildId: string, userId: string) => Promise<boolean>
  /** Best effort. A channel Steward cannot post in never costs anyone their match. */
  announce: (match: MatchRow) => Promise<void>
  /** The limits' clock, for tests. */
  limitClock?: () => number
}

interface Reply {
  status: number
  body?: unknown
  headers?: Record<string, string>
}

const MAX_BODY_BYTES = 1024
const JOIN_ROUTE = /^\/hub\/matches\/([1-9]\d{0,9})\/join$/
const MAX_ID = 2 ** 31 - 1

const startSchema = z.object({ game: z.enum(games.map((g) => g.slug) as [string, ...string[]]) })

const fail = (status: number, error: string, headers: Record<string, string> = {}): Reply => ({ status, body: { error }, headers })
const slowDown = (retryAfter: number): Reply => fail(429, 'slow_down', { 'retry-after': String(retryAfter) })

export function createHubHandler(deps: HubDeps): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const clock = deps.limitClock ? { now: deps.limitClock } : {}
  const perAddress = createWindowLimiter({ limit: 120, windowMs: 60_000, ...clock })
  const perPerson = createWindowLimiter({ limit: 60, windowMs: 60_000, ...clock })
  const newMatches = createWindowLimiter({ limit: 5, windowMs: 600_000, ...clock })
  /** Start requests under way, so ten fast clicks share one launch. */
  const starting = new Map<string, Promise<Reply>>()

  /** Cheapest check first: the address, then the signature, then the person, then whether they are still in the server, and only then any real work. */
  async function answer(req: IncomingMessage): Promise<Reply> {
    if (req.method === 'OPTIONS') return { status: 204 }
    const address = perAddress.take(clientKey(req))
    if (!address.allowed) {
      console.warn(`[hub] rate-limited address ${clientKey(req)}`)
      return slowDown(address.retryAfter)
    }
    const auth = req.headers.authorization ?? ''
    const token = verifyHubToken(auth.startsWith('Bearer ') ? auth.slice('Bearer '.length) : '', deps.secret)
    if (!token.ok) return fail(401, token.reason)
    const person = perPerson.take(token.id.userId)
    if (!person.allowed) return slowDown(person.retryAfter)

    if (!(await deps.member(token.id.guildId, token.id.userId))) return fail(401, 'invalid')

    const path = (req.url ?? '').split('?')[0]!
    if (req.method === 'GET' && path === '/hub') return { status: 200, body: await deps.state.view(token.id) }
    if (req.method === 'POST' && path === '/hub/matches') return start(req, token.id)
    const join = JOIN_ROUTE.exec(path)
    if (req.method === 'POST' && join) return takeSeat(Number(join[1]), token.id)
    return fail(404, req.method === 'POST' && path.endsWith('/join') ? 'gone' : 'not_found')
  }

  async function start(req: IncomingMessage, id: HubIdentity): Promise<Reply> {
    const body = await readBody(req, MAX_BODY_BYTES)
    if (!body.ok) return body.reason === 'too-large' ? fail(413, 'too_large') : fail(422, 'bad_request')
    let slug: string
    try {
      slug = startSchema.parse(JSON.parse(body.raw)).game
    } catch {
      return fail(422, 'bad_request')
    }
    const key = `${id.guildId}:${id.userId}:${slug}`
    const pending = starting.get(key)
    if (pending) return pending
    const work = open(id, getGame(slug)!).finally(() => starting.delete(key))
    starting.set(key, work)
    return work
  }

  async function open(id: HubIdentity, game: GameDef): Promise<Reply> {
    const host = { id: id.userId, displayName: id.userName }
    const hosted = await deps.state.hosted(id, game.slug)
    if (hosted) {
      try {
        return { status: 200, body: { url: (await mintSeat(deps.db, hosted.match, host, new Date(), hosted.table)).personalUrl } }
      } catch (e) {
        // It finished in the moment since we asked: carry on and open a new one.
        if (!(e instanceof MatchClosedError)) throw e
      }
    }
    const allowed = newMatches.take(id.userId)
    if (!allowed.allowed) return slowDown(allowed.retryAfter)
    try {
      const { match, personalUrl } = await deps.launch({
        db: deps.db,
        game,
        players: game.defaultPlayers,
        bots: 0,
        guildId: id.guildId,
        channelId: id.channelId,
        host,
        publicBaseUrl: deps.publicBaseUrl,
      })
      deps.announce(match).catch((e) => console.error(`[hub] could not announce match ${match.id}:`, explain(e)))
      return { status: 201, body: { url: personalUrl } }
    } catch (e) {
      if (!(e instanceof GameLaunchError)) throw e
      console.error(`[hub] could not launch ${game.slug}:`, e.message)
      return fail(502, 'game_down')
    }
  }

  async function takeSeat(matchId: number, id: HubIdentity): Promise<Reply> {
    if (matchId > MAX_ID) return fail(404, 'gone')
    // The server is part of the lookup, so a match elsewhere is indistinguishable from no match.
    const [match] = await deps.db
      .select()
      .from(matches)
      .where(and(eq(matches.id, matchId), eq(matches.guildId, id.guildId)))
    const game = match && getGame(match.gameSlug)
    if (!match || !game) return fail(404, 'gone')
    const live = await deps.live(game, match.code)
    if (live.kind === 'gone') return fail(404, 'gone')
    if (live.kind === 'unreachable') return fail(502, 'game_down')
    try {
      const seat = await mintSeat(deps.db, match, { id: id.userId, displayName: id.userName }, new Date(), live.table)
      return { status: 200, body: { url: seat.personalUrl } }
    } catch (e) {
      if (e instanceof MatchClosedError) return fail(404, 'gone')
      if (e instanceof MatchFullError) return fail(409, 'full')
      if (e instanceof MatchStartedError) return fail(409, 'started')
      throw e
    }
  }

  return async (req, res) => {
    const reply = await answer(req).catch((e): Reply => {
      console.error('[hub] handler crashed:', explain(e))
      return fail(500, 'internal')
    })
    const headers: Record<string, string> = {
      'access-control-allow-origin': deps.origin,
      'cache-control': 'no-store',
      vary: 'origin',
      ...reply.headers,
    }
    if (reply.status === 204) {
      headers['access-control-allow-headers'] = 'authorization, content-type'
      headers['access-control-allow-methods'] = 'GET, POST, OPTIONS'
      headers['access-control-max-age'] = '7200'
    }
    if (reply.body !== undefined) headers['content-type'] = 'application/json'
    res.writeHead(reply.status, headers)
    res.end(reply.body === undefined ? undefined : JSON.stringify(reply.body))
    lingerClose(req)
  }
}
