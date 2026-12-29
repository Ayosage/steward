import http from 'node:http'
import { eq } from 'drizzle-orm'
import type { Db, DbStatus } from './db/index.js'
import { matches, type MatchRow, type SeatRow } from './db/schema.js'
import { createHealthCheck, type HealthReport } from './health.js'
import { clientKey, lingerClose, readBody } from './http.js'
import { createRateLimiter, type RateLimiter } from './rate-limit.js'
import { processResult, resultSchema } from './results.js'
import { explain } from './log.js'

/** A real result report is a few hundred bytes; 64 KiB leaves room for fat stats blobs. */
export const MAX_BODY_BYTES = 64 * 1024

/** Shape of a token minted by `newToken('cb')`. Cheap screen before any database work. */
const CALLBACK_TOKEN = /^cb_[A-Za-z0-9_-]{1,128}$/

export interface WebhookDeps {
  db: Db
  /** Best-effort embed posting — runs after the 2xx; a Discord outage never makes the game retry. */
  onResult: (match: MatchRow, seats: SeatRow[]) => Promise<void>
  /** True only while the bot is connected to the Discord gateway. */
  isGatewayReady: () => boolean
  /** Last observed query outcome for /healthz; defaults to `unknown` and is never probed. */
  dbStatus?: () => DbStatus
  /** Answers everything under /hub, with its own limits and origin. Absent when the hub is not set up. */
  hub?: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>
  /** Overrides for tests; production uses the defaults. */
  rateLimit?: RateLimiter
  health?: () => Promise<HealthReport>
  maxBodyBytes?: number
}

export function createWebhookServer(deps: WebhookDeps): http.Server {
  // 30 failed requests/minute per source with a burst of 30. In-process is enough:
  // see the note in rate-limit.ts.
  const rateLimit = deps.rateLimit ?? createRateLimiter({ capacity: 30, refillPerMinute: 30 })
  const health =
    deps.health ?? createHealthCheck({ isGatewayReady: deps.isGatewayReady, dbStatus: deps.dbStatus ?? (() => 'unknown') })
  const maxBodyBytes = deps.maxBodyBytes ?? MAX_BODY_BYTES
  return http.createServer((req, res) => {
    handle(req, res, { deps, rateLimit, health, maxBodyBytes }).catch((e) => {
      console.error('[webhook] handler crashed:', explain(e))
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'internal error' }))
      }
    })
  })
}

interface Ctx {
  deps: WebhookDeps
  rateLimit: RateLimiter
  health: () => Promise<HealthReport>
  maxBodyBytes: number
}

async function handle(req: http.IncomingMessage, res: http.ServerResponse, ctx: Ctx): Promise<void> {
  const { deps } = ctx
  const send = (status: number, body: unknown, headers: Record<string, string> = {}): void => {
    res.writeHead(status, { 'content-type': 'application/json', ...headers })
    res.end(JSON.stringify(body))
  }
  /** Answer now; discard whatever is still being uploaded instead of buffering it. */
  const reject = (status: number, body: unknown, headers: Record<string, string> = {}): void => {
    send(status, body, headers)
    lingerClose(req)
  }

  if (req.method === 'GET' && req.url === '/healthz') {
    const report = await ctx.health()
    return send(report.ok ? 200 : 503, report)
  }
  if (deps.hub && /^\/hub(?:[/?]|$)/.test(req.url ?? '')) return deps.hub(req, res)
  if (req.method !== 'POST' || req.url !== '/webhooks/results') return send(404, { error: 'not found' })

  // Only failures count against a source. Every game reports from Cloudflare's shared addresses,
  // so a busy evening must not use up what a stranger's guesses are limited by. Charged up front
  // and given back below, so a hundred guesses at once cannot all slip in before the first counts.
  const source = clientKey(req)
  const verdict = ctx.rateLimit.take(source)
  if (!verdict.allowed) return reject(429, { error: 'too many requests' }, { 'retry-after': String(verdict.retryAfter) })

  const auth = req.headers.authorization ?? ''
  if (!auth.startsWith('Bearer ')) return reject(401, { error: 'missing bearer token' })
  const token = auth.slice('Bearer '.length)
  if (!CALLBACK_TOKEN.test(token)) return reject(401, { error: 'bad callback token' })

  // Declared oversize never gets read at all.
  const declared = Number(req.headers['content-length'])
  if (Number.isFinite(declared) && declared > ctx.maxBodyBytes) {
    return reject(413, { error: 'payload too large', limit: ctx.maxBodyBytes })
  }

  // Authenticate before parsing or touching match data: an anonymous caller costs
  // one indexed lookup on the unique callback_token, and never a JSON parse.
  const [known] = await deps.db
    .select({ id: matches.id })
    .from(matches)
    .where(eq(matches.callbackToken, token))
    .limit(1)
  if (!known) return reject(401, { error: 'bad callback token' })
  ctx.rateLimit.refund(source)

  const body = await readBody(req, ctx.maxBodyBytes)
  if (!body.ok) {
    if (body.reason === 'too-large') return reject(413, { error: 'payload too large', limit: ctx.maxBodyBytes })
    return send(422, { error: 'unreadable body' })
  }
  let json: unknown
  try {
    json = JSON.parse(body.raw)
  } catch {
    return send(422, { error: 'malformed JSON' })
  }
  const parsed = resultSchema.safeParse(json)
  if (!parsed.success) return send(422, { error: 'invalid result payload' })

  const outcome = await processResult(deps.db, token, parsed.data)
  switch (outcome.kind) {
    case 'unknown':
      return send(404, { error: 'unknown match code' })
    case 'unauthorized':
      return send(401, { error: 'bad callback token' })
    case 'duplicate':
      return send(200, { ok: true, duplicate: true })
    case 'ok':
      send(200, { ok: true })
      deps.onResult(outcome.match, outcome.seats).catch((e) => console.error('[webhook] result posting failed:', explain(e)))
  }
}
