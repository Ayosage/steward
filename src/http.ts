import type http from 'node:http'
import { isIPv6 } from 'node:net'

/**
 * After an early rejection the rest of the upload is read and thrown away rather than
 * buffered, so the caller can still read the response instead of getting a reset socket
 * (nginx calls this a lingering close). Nothing is retained; these two budgets bound how
 * long a rejected caller may keep talking.
 */
const LINGER_MS = 1_000
const LINGER_BYTES = 16 * 1024 * 1024

/**
 * `fly-client-ip` is set by the Fly proxy, which is the only path to this port in
 * production (`http_service`, no public machine IP). Locally there is no proxy, so
 * fall back to the socket. `x-forwarded-for` is deliberately not trusted: any client
 * can send it, and trusting it would let one attacker spend every bucket in the map.
 */
export function clientKey(req: http.IncomingMessage): string {
  const fly = req.headers['fly-client-ip']
  const header = Array.isArray(fly) ? fly[0] : fly
  return addressKey(header?.trim() || req.socket.remoteAddress || 'unknown')
}

/** One home or server usually holds a whole /64 of IPv6, so that is what counts as one caller. */
export function addressKey(ip: string): string {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip)
  if (mapped) return mapped[1]!
  const bare = ip.split('%')[0]!
  if (!isIPv6(bare)) return ip
  const [head, tail] = bare.split('::') as [string, string?]
  const front = head ? head.split(':') : []
  const back = tail ? tail.split(':') : []
  // a dotted ending stands for two groups
  const groups = front.length + back.length + (bare.includes('.') ? 1 : 0)
  const all = tail === undefined ? front : [...front, ...Array<string>(8 - groups).fill('0'), ...back]
  return `${all.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(':')}::/64`
}

/** Drain and discard the rest of a request under a time and byte budget, then hang up. */
export function lingerClose(req: http.IncomingMessage): void {
  if (req.readableEnded || req.destroyed) return
  let discarded = 0
  const timer = setTimeout(() => req.destroy(), LINGER_MS)
  timer.unref?.()
  const stop = (): void => clearTimeout(timer)
  req.on('data', (chunk: Buffer) => {
    discarded += chunk.length
    if (discarded > LINGER_BYTES) {
      stop()
      req.destroy()
    }
  })
  req.on('end', stop)
  req.on('error', stop)
  req.on('close', stop)
  req.resume()
}

export type BodyResult = { ok: true; raw: string } | { ok: false; reason: 'too-large' | 'unreadable' }

/** Buffers up to `limit` bytes and stops there — the cap is applied per chunk, not after the fact. */
export function readBody(req: http.IncomingMessage, limit: number): Promise<BodyResult> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    let size = 0
    let settled = false
    const done = (result: BodyResult): void => {
      if (settled) return
      settled = true
      resolve(result)
    }
    req.on('data', (chunk: Buffer) => {
      if (settled) return
      size += chunk.length
      if (size > limit) return done({ ok: false, reason: 'too-large' })
      chunks.push(chunk)
    })
    req.on('end', () => done({ ok: true, raw: Buffer.concat(chunks).toString('utf8') }))
    req.on('error', () => done({ ok: false, reason: 'unreadable' }))
    req.on('close', () => done({ ok: false, reason: 'unreadable' }))
  })
}
