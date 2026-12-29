import { and, eq, notInArray } from 'drizzle-orm'
import { z } from 'zod'
import type { Db } from './db/index.js'
import { matches, seats, type MatchRow, type SeatRow } from './db/schema.js'
import { guildChanged } from './guild-changes.js'
import { newToken } from './tokens.js'

/** Postgres cannot store a NUL or half an emoji, and a result it refuses would be sent again for ever. */
function clean(v: unknown): unknown {
  if (typeof v === 'string') return v.replace(/\p{Cc}|\p{Cs}/gu, '')
  if (Array.isArray(v)) return v.map(clean)
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, w]) => [clean(k), clean(w)]))
  return v
}

export const resultSchema = z.preprocess(clean, z.object({
  code: z.string().min(1),
  status: z.enum(['completed', 'abandoned']),
  seats: z.array(
    z.object({
      seatToken: z.string().optional(),
      displayName: z.string().optional(),
      placement: z.number().int().positive().optional(),
      winner: z.boolean().optional(),
      stats: z.record(z.string(), z.unknown()).optional(),
    }),
  ),
}))

export type ResultReport = z.infer<typeof resultSchema>

export type ProcessOutcome =
  | { kind: 'ok'; match: MatchRow; seats: SeatRow[] }
  | { kind: 'duplicate' }
  | { kind: 'unknown' }
  | { kind: 'unauthorized' }

export async function processResult(db: Db, bearerToken: string, report: ResultReport): Promise<ProcessOutcome> {
  const candidates = await db.select().from(matches).where(eq(matches.code, report.code))
  if (candidates.length === 0) return { kind: 'unknown' }
  const match = candidates.find((m) => m.callbackToken === bearerToken)
  if (!match) return { kind: 'unauthorized' }

  // All or nothing: a match marked complete without its seats would answer every retry
  // with `duplicate`, and the result would be lost.
  const saved = await db.transaction(async (tx) => {
    // First transition to a final status wins; guarded update makes replays no-ops.
    // A late `completed` still wins over `expired` — the game is the source of truth.
    const [finalized] = await tx
      .update(matches)
      .set({ status: report.status, finishedAt: new Date() })
      .where(and(eq(matches.id, match.id), notInArray(matches.status, ['completed', 'abandoned'])))
      .returning()
    if (!finalized) return null

    for (const s of report.seats) {
      if (s.seatToken) {
        const updated = await tx
          .update(seats)
          .set({
            ...(s.displayName !== undefined ? { displayName: s.displayName } : {}),
            placement: s.placement ?? null,
            winner: s.winner ?? false,
            stats: s.stats ?? null,
          })
          .where(and(eq(seats.matchId, match.id), eq(seats.seatToken, s.seatToken)))
          .returning()
        if (updated.length > 0) continue
        // A token Steward never minted for this match: store the seat, but anonymously.
      }
      await tx.insert(seats).values({
        matchId: match.id,
        seatToken: newToken('st'),
        discordUserId: null,
        displayName: s.displayName ?? null,
        placement: s.placement ?? null,
        winner: s.winner ?? false,
        stats: s.stats ?? null,
      })
    }
    return { match: finalized, seats: await tx.select().from(seats).where(eq(seats.matchId, match.id)) }
  })
  if (!saved) return { kind: 'duplicate' }
  guildChanged(saved.match.guildId)
  return { kind: 'ok', ...saved }
}
