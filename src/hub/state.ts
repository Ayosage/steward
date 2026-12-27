import { and, desc, eq, gt, inArray, isNull, or } from 'drizzle-orm'
import type { Db } from '../db/index.js'
import { matches, seats, type MatchRow, type SeatRow } from '../db/schema.js'
import { fetchLiveTable, type LiveResult } from '../game-client.js'
import { games, type GameDef } from '../games.js'
import { onGuildChange } from '../guild-changes.js'
import { ACTIVE_GRACE_MS, isExpired } from '../matches.js'
import { tableName } from '../names.js'
import { topWinners } from '../stats.js'
import type { HubIdentity } from './token.js'

export interface HubMatch {
  id: number
  host: string
  /** Everyone holding a seat, whether or not they have opened the game yet. */
  names: string[]
  free: number
  size: number
  /** The viewer already has a seat here. */
  mine: boolean
}

export interface HubGame {
  slug: string
  up: boolean
  matches: HubMatch[]
  wins: { name: string; wins: number }[]
}

export interface HubView {
  server: string
  you: string
  games: HubGame[]
}

export interface HubState {
  view(id: HubIdentity): Promise<HubView>
  /** The waiting match of this game that this person already hosts, if any. */
  hosted(id: HubIdentity, slug: string): Promise<MatchRow | null>
}

export interface HubStateDeps {
  db: Db
  live?: (game: GameDef, code: string) => Promise<LiveResult>
  health?: (game: GameDef) => Promise<boolean>
  now?: () => number
}

const LIVE_MS = 5_000
const HEALTH_MS = 30_000
const HEALTH_TIMEOUT_MS = 1_500
const LOAD_TIMEOUT_MS = 10_000
const MAX_MATCHES = 30
const MAX_GUILDS = 500
const TOP = 5

interface OpenRow {
  match: MatchRow
  seats: SeatRow[]
}

interface Loaded {
  rows: OpenRow[]
  wins: Map<string, { name: string; wins: number }[]>
}

/** What is remembered per server, so an open tab costs no database time and Neon can sleep. */
interface Guild {
  /** Bumped by every change; a load only counts if it started at the current version. */
  version: number
  load?: { version: number; data: Promise<Loaded> }
  live: Map<number, { at: number; result: Promise<LiveResult> }>
  /** Matches that have begun or gone. They never wait again, so nobody asks again. */
  closed: Set<number>
}

async function answersHealthz(game: GameDef): Promise<boolean> {
  try {
    return (await fetch(`${game.launchUrl}/healthz`, { signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) })).ok
  } catch {
    return false
  }
}

/** The database pool waits for ever, and a load that never settles would be remembered for ever. */
function within<T>(ms: number, work: Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('hub load timed out')), ms)
    work.then(resolve, reject).finally(() => clearTimeout(timer))
  })
}

export function createHubState(deps: HubStateDeps): HubState {
  const { db } = deps
  const askGame = deps.live ?? fetchLiveTable
  const askHealth = deps.health ?? answersHealthz
  const now = deps.now ?? Date.now
  const guilds = new Map<string, Guild>()
  const health = new Map<string, { at: number; up: Promise<boolean> }>()

  onGuildChange((guildId) => {
    const guild = guilds.get(guildId)
    if (guild) guild.version++
  })

  /** Most recently used last, so the one dropped at the cap is the one nobody has looked at. */
  function guildFor(guildId: string): Guild {
    const guild = guilds.get(guildId) ?? { version: 0, live: new Map(), closed: new Set() }
    guilds.delete(guildId)
    guilds.set(guildId, guild)
    if (guilds.size > MAX_GUILDS) guilds.delete(guilds.keys().next().value!)
    return guild
  }

  async function read(guildId: string): Promise<Loaded> {
    const cutoff = new Date(now() - ACTIVE_GRACE_MS)
    const open = await db
      .select()
      .from(matches)
      .where(
        and(
          eq(matches.guildId, guildId),
          inArray(matches.status, ['pending', 'active']),
          or(isNull(matches.expiresAt), gt(matches.expiresAt, cutoff)),
        ),
      )
      .orderBy(desc(matches.id))
    const newest = open.filter((m) => !isExpired(m, new Date(now()))).slice(0, MAX_MATCHES)
    const taken = newest.length
      ? await db.select().from(seats).where(inArray(seats.matchId, newest.map((m) => m.id))).orderBy(seats.id)
      : []
    const wins = new Map<string, { name: string; wins: number }[]>()
    for (const game of games) wins.set(game.slug, await topWinners(db, guildId, game.slug, TOP))
    return { rows: newest.map((match) => ({ match, seats: taken.filter((s) => s.matchId === match.id) })), wins }
  }

  function load(guildId: string, guild: Guild): Promise<Loaded> {
    if (guild.load?.version === guild.version) return guild.load.data
    const entry = { version: guild.version, data: within(LOAD_TIMEOUT_MS, read(guildId)) }
    guild.load = entry
    entry.data.then(
      ({ rows }) => {
        const known = new Set(rows.map((r) => r.match.id))
        for (const id of guild.live.keys()) if (!known.has(id)) guild.live.delete(id)
        for (const id of guild.closed) if (!known.has(id)) guild.closed.delete(id)
      },
      () => {
        // a failed read is not an answer: the next refresh tries again
        if (guild.load === entry) delete guild.load
      },
    )
    return entry.data
  }

  function liveTable(guild: Guild, match: MatchRow, game: GameDef): Promise<LiveResult> {
    const kept = guild.live.get(match.id)
    if (kept && now() - kept.at < LIVE_MS) return kept.result
    const result = askGame(game, match.code).then((r) => {
      if (r.kind === 'gone' || (r.kind === 'ok' && r.table.phase !== 'waiting')) guild.closed.add(match.id)
      return r
    })
    guild.live.set(match.id, { at: now(), result })
    return result
  }

  /** Every match of this game that has not begun, with the game's answer about it. */
  function askAll(guild: Guild, rows: OpenRow[], game: GameDef): Promise<{ row: OpenRow; result: LiveResult }[]> {
    const current = rows.filter(
      ({ match }) => match.gameSlug === game.slug && !guild.closed.has(match.id) && !isExpired(match, new Date(now())),
    )
    return Promise.all(current.map(async (row) => ({ row, result: await liveTable(guild, row.match, game) })))
  }

  function isUp(game: GameDef): Promise<boolean> {
    const kept = health.get(game.slug)
    if (kept && now() - kept.at < HEALTH_MS) return kept.up
    const up = askHealth(game)
    health.set(game.slug, { at: now(), up })
    return up
  }

  return {
    async view(id) {
      const guild = guildFor(id.guildId)
      const { rows, wins } = await load(id.guildId, guild)
      const shown = await Promise.all(
        games.map(async (game): Promise<HubGame> => {
          const [up, asked] = await Promise.all([isUp(game), askAll(guild, rows, game)])
          const open = asked.flatMap(({ row, result }) => (result.kind === 'ok' ? (describe(row, result.table, id) ?? []) : []))
          return {
            slug: game.slug,
            up,
            matches: open,
            wins: wins.get(game.slug) ?? [],
          }
        }),
      )
      return { server: id.guildName, you: id.userName, games: shown }
    },

    async hosted(id, slug) {
      const game = games.find((g) => g.slug === slug)
      if (!game) return null
      const guild = guildFor(id.guildId)
      const { rows } = await load(id.guildId, guild)
      const own = rows.filter(({ match }) => match.createdByDiscordId === id.userId)
      const asked = await askAll(guild, own, game)
      return asked.find(({ result }) => result.kind === 'ok' && result.table.phase === 'waiting')?.row.match ?? null
    },
  }
}

type Table = Extract<LiveResult, { kind: 'ok' }>['table']

function describe({ match, seats: saved }: OpenRow, table: Table, viewer: HubIdentity): HubMatch | null {
  if (table.phase !== 'waiting') return null
  const taken = Math.max(saved.length, table.humans)
  const free = Math.max(0, table.capacity - taken)
  const mine = saved.some((s) => s.discordUserId === viewer.userId)
  if (free === 0 && !mine) return null
  // Someone who has a seat but has not opened the game yet is known only to Steward.
  const seated = table.names.map((name) => name || 'Player')
  const unmatched = [...seated]
  const coming = saved.flatMap((s) => {
    const name = tableName(s.displayName ?? '') || 'Player'
    const at = unmatched.indexOf(name)
    if (at === -1) return [name]
    unmatched.splice(at, 1)
    return []
  })
  const hostSeat = saved.find((s) => s.discordUserId === match.createdByDiscordId)
  return {
    id: match.id,
    host: tableName(hostSeat?.displayName ?? '') || seated[0] || 'Player',
    names: [...seated, ...coming].slice(0, taken),
    free,
    size: table.capacity,
    mine,
  }
}
