/**
 * Generic Steward→game launch client. Contract: docs/GAME-ADAPTER.md (v1).
 */
import { z } from 'zod'
import type { GameDef } from './games.js'

export interface LaunchCallback {
  url: string
  token: string
}

export interface LaunchBody {
  players: number
  bots: number
  callback: LaunchCallback
  /** The invoker's seat: the game reserves seat 0 (host) for whoever arrives with this token. */
  host?: { seatToken: string; displayName?: string }
}

export interface LaunchedMatch {
  code: string
  joinUrl: string
  expiresAt: string
}

export class GameLaunchError extends Error {}

const LAUNCH_TIMEOUT_MS = 5_000

const launchedSchema = z.object({ code: z.string().min(1), joinUrl: z.url(), expiresAt: z.string() })

export async function createGameMatch(
  game: GameDef,
  body: LaunchBody,
  fetchFn: typeof fetch = fetch,
): Promise<LaunchedMatch> {
  const token = process.env[game.tokenEnvVar] ?? ''
  let res: Response
  try {
    res = await fetchFn(`${game.launchUrl}/matches`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(LAUNCH_TIMEOUT_MS),
    })
  } catch (e) {
    throw new GameLaunchError(`could not reach the game server: ${e instanceof Error ? e.message : String(e)}`)
  }
  if (res.status !== 201) {
    let detail = `HTTP ${res.status}`
    try {
      const parsed = (await res.json()) as { error?: string }
      if (parsed.error) detail = parsed.error
    } catch {
      // non-JSON error body: keep the status text
    }
    if (res.status === 401) console.error(`[games] launch token rejected for ${game.slug} — check ${game.tokenEnvVar}`)
    throw new GameLaunchError(detail)
  }
  try {
    return launchedSchema.parse(await res.json())
  } catch {
    throw new GameLaunchError('the game server sent an answer Steward could not read')
  }
}

/** The game's own answer about a room: what Steward saved at launch goes stale once the host changes the table. */
export interface LiveTable {
  phase: 'waiting' | 'playing' | 'ended'
  /** Seats for people: the table size less its bots. */
  capacity: number
  /** People holding a seat, connected or not. */
  humans: number
  names: string[]
  /** The seat tokens of the people in those seats. Only a game that knows Steward is asking says; they are as good as a login. */
  tokens?: string[]
}

export type LiveResult = { kind: 'ok'; table: LiveTable } | { kind: 'gone' } | { kind: 'unreachable' }

const LIVE_TIMEOUT_MS = 1_500

const lobbySchema = z.object({
  phase: z.enum(['waiting', 'playing', 'ended']),
  seats: z.array(z.string()),
  targetPlayers: z.number().int(),
  botCount: z.number().int(),
  seatNames: z.array(z.string()),
  seatTokens: z.array(z.string()).optional(),
})

/** Never throws: a game that is down is an ordinary answer here, and callers fall back to what they saved. */
export async function fetchLiveTable(game: GameDef, code: string, fetchFn: typeof fetch = fetch): Promise<LiveResult> {
  try {
    const res = await fetchFn(`${game.launchUrl}/matches/${encodeURIComponent(code)}`, {
      headers: { authorization: `Bearer ${process.env[game.tokenEnvVar] ?? ''}` },
      signal: AbortSignal.timeout(LIVE_TIMEOUT_MS),
    })
    if (res.status === 404) return { kind: 'gone' }
    if (!res.ok) return { kind: 'unreachable' }
    const lobby = lobbySchema.parse(await res.json())
    const people = lobby.seats.flatMap((id, i) => (id.startsWith('bot-') ? [] : [lobby.seatNames[i] ?? '']))
    return {
      kind: 'ok',
      table: { phase: lobby.phase, capacity: lobby.targetPlayers - lobby.botCount, humans: people.length, names: people, ...(lobby.seatTokens ? { tokens: lobby.seatTokens } : {}) },
    }
  } catch {
    return { kind: 'unreachable' }
  }
}
