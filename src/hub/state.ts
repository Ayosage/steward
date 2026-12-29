import { and, desc, eq, gt, inArray, isNull, or } from 'drizzle-orm'
import type { Db } from '../db/index.js'
import { matches, seats, type MatchRow, type SeatRow } from '../db/schema.js'
import { fetchLiveTable, type LiveResult, type LiveTable } from '../game-client.js'
import { games, type GameDef } from '../games.js'
import { onGuildChange } from '../guild-changes.js'
import { ACTIVE_GRACE_MS, heldSeats } from '../matches.js'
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
  /** The waiting match of this game that this person already hosts, if any, with the game's word on it. */
  hosted(id: HubIdentity, slug: string): Promise<{ match: MatchRow; table: LiveTable } | null>
}

export interface HubStateDeps {
  db: Db
  live?: (game: GameDef, code: string) => Promise<LiveResult>
  health?: (game: GameDef) => Promise<boolean>
  now?: () => number
}

const LIVE_MS = 5_000
/** A match under way is asked about less: some rooms go back to waiting for another game. */
const PLAYING_MS = 30_000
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
  /** Every match still open here, shown or not. */
  open: Set<number>
  wins: Map<string, { name: string; wins: number }[]>
}

/** What is remembered per server, so an open tab costs no database time and Neon can sleep. */
interface Guild {
  /** Bumped by every change; a load only counts if it started at the current version. */
  version: number
  load?: { version: number; data: Promise<Loaded> }
  live: Map<number, { at: number; for: number; result: Promise<LiveResult> }>
  /** Matches the game no longer has. Nobody asks again. */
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

  async function read(guildId: string, closed: Set<number>): Promise<Loaded> {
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
    // Past its launch expiry a room may still be waiting: the game knows, so it is asked.
    const newest = open.filter((m) => !closed.has(m.id)).slice(0, MAX_MATCHES)
    const taken = newest.length
      ? await db.select().from(seats).where(inArray(seats.matchId, newest.map((m) => m.id))).orderBy(seats.id)
      : []
    const wins = new Map<string, { name: string; wins: number }[]>()
    for (const game of games) wins.set(game.slug, await topWinners(db, guildId, game.slug, TOP))
    return { open: new Set(open.map((m) => m.id)), rows: newest.map((match) => ({ match, seats: taken.filter((s) => s.matchId === match.id) })), wins }
  }

  function load(guildId: string, guild: Guild): Promise<Loaded> {
    if (guild.load?.version === guild.version) return guild.load.data
    const entry = { version: guild.version, data: within(LOAD_TIMEOUT_MS, read(guildId, guild.closed)) }
    guild.load = entry
    entry.data.then(
      ({ open }) => {
        for (const id of guild.live.keys()) if (!open.has(id)) guild.live.delete(id)
        for (const id of guild.closed) if (!open.has(id)) guild.closed.delete(id)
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
    if (kept && now() - kept.at < kept.for) return kept.result
    const result = askGame(game, match.code).then((r) => {
      if (r.kind === 'gone') guild.closed.add(match.id)
      if (r.kind === 'ok' && r.table.phase !== 'waiting') entry.for = PLAYING_MS
      return r
    })
    const entry = { at: now(), for: LIVE_MS, result }
    guild.live.set(match.id, entry)
    return result
  }

  /** Every match of this game the game may still have, with the game's answer about it. */
  function askAll(guild: Guild, rows: OpenRow[], game: GameDef): Promise<{ row: OpenRow; result: LiveResult }[]> {
    const current = rows.filter(
      ({ match }) => match.gameSlug === game.slug && !guild.closed.has(match.id),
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
          const open = asked.flatMap(({ row, result }) => (result.kind === 'ok' ? (describe(row, result.table, id, new Date(now())) ?? []) : []))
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
      for (const { row, result } of asked) if (result.kind === 'ok' && result.table.phase === 'waiting') return { match: row.match, table: result.table }
      return null
    },
  }
}

function describe({ match, seats: saved }: OpenRow, table: LiveTable, viewer: HubIdentity, now: Date): HubMatch | null {
  if (table.phase !== 'waiting') return null
  // Someone who asked for a seat but has not opened the game yet is known only to Steward.
  const { coming, taken, has } = heldSeats(match, saved, table, now)
  const free = Math.max(0, table.capacity - taken)
  const mine = has(viewer.userId)
  if (free === 0 && !mine) return null
  const seated = table.names.map((name) => name || 'Player')
  const hostSeat = saved.find((s) => s.discordUserId === match.createdByDiscordId)
  return {
    id: match.id,
    host: tableName(hostSeat?.displayName ?? '') || seated[0] || 'Player',
    names: [...seated, ...coming.map((s) => tableName(s.displayName ?? '') || 'Player')].slice(0, taken),
    free,
    size: table.capacity,
    mine,
  }
}
