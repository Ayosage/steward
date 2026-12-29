import { and, desc, eq, inArray, isNotNull, sql } from 'drizzle-orm'
import type { Db } from './db/index.js'
import { matches, seats } from './db/schema.js'

export interface GameStats {
  gameSlug: string
  games: number
  wins: number
  winRate: number
}

export interface LeaderRow {
  discordUserId: string
  games: number
  wins: number
  winRate: number
}

const gamesExpr = sql<number>`count(*)`.mapWith(Number)
const winsExpr = sql<number>`count(*) filter (where ${seats.winner})`.mapWith(Number)

/**
 * Only a match two people from Discord finished counts. Beating bots, or yourself in a
 * second tab, is not a win. A seat with no placement was given up before the end.
 */
const counts = (db: Db) =>
  and(
    eq(matches.status, 'completed'),
    isNotNull(seats.placement),
    inArray(
      matches.id,
      db
        .select({ id: seats.matchId })
        .from(seats)
        .where(and(isNotNull(seats.discordUserId), isNotNull(seats.placement)))
        .groupBy(seats.matchId)
        .having(sql`count(*) >= 2`),
    ),
  )

/** Derived on the fly from seats ⋈ matches; only completed matches count. */
export async function playerStats(db: Db, guildId: string, discordUserId: string, gameSlug?: string): Promise<GameStats[]> {
  const filters = [
    eq(matches.guildId, guildId),
    counts(db),
    eq(seats.discordUserId, discordUserId),
  ]
  if (gameSlug) filters.push(eq(matches.gameSlug, gameSlug))
  const rows = await db
    .select({ gameSlug: matches.gameSlug, games: gamesExpr, wins: winsExpr })
    .from(seats)
    .innerJoin(matches, eq(seats.matchId, matches.id))
    .where(and(...filters))
    .groupBy(matches.gameSlug)
  return rows.map((r) => ({ ...r, winRate: r.games > 0 ? r.wins / r.games : 0 }))
}

export async function leaderboard(db: Db, guildId: string, gameSlug: string, limit = 10): Promise<LeaderRow[]> {
  const winRateExpr = sql`(count(*) filter (where ${seats.winner}))::float / count(*)`
  const rows = await db
    .select({ discordUserId: seats.discordUserId, games: gamesExpr, wins: winsExpr })
    .from(seats)
    .innerJoin(matches, eq(seats.matchId, matches.id))
    .where(
      and(
        eq(matches.guildId, guildId),
        counts(db),
        eq(matches.gameSlug, gameSlug),
        isNotNull(seats.discordUserId),
      ),
    )
    .groupBy(seats.discordUserId)
    .orderBy(desc(winsExpr), desc(winRateExpr))
    .limit(limit)
  return rows.map((r) => ({
    discordUserId: r.discordUserId!,
    games: r.games,
    wins: r.wins,
    winRate: r.games > 0 ? r.wins / r.games : 0,
  }))
}

/** For the hub: winners only, under the name they last played with. Same order as the leaderboard. */
export async function topWinners(
  db: Db,
  guildId: string,
  gameSlug: string,
  limit: number,
): Promise<{ name: string; wins: number }[]> {
  const latestName = sql<string | null>`(array_agg(${seats.displayName} order by ${seats.id} desc) filter (where ${seats.displayName} is not null))[1]`
  const rows = await db
    .select({ name: latestName, wins: winsExpr })
    .from(seats)
    .innerJoin(matches, eq(seats.matchId, matches.id))
    .where(
      and(
        eq(matches.guildId, guildId),
        counts(db),
        eq(matches.gameSlug, gameSlug),
        isNotNull(seats.discordUserId),
      ),
    )
    .groupBy(seats.discordUserId)
    .having(sql`count(*) filter (where ${seats.winner}) > 0`)
    .orderBy(desc(winsExpr), sql`count(*)`)
    .limit(limit)
  return rows.map((r) => ({ name: r.name || 'Player', wins: r.wins }))
}
