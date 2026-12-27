import { createHmac, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'

/** Who followed a `/hub` link, and the server and channel they asked for it in. */
export interface HubIdentity {
  userId: string
  userName: string
  guildId: string
  guildName: string
  channelId: string
}

export type HubTokenCheck = { ok: true; id: HubIdentity } | { ok: false; reason: 'invalid' | 'expired' }

export const HUB_LINK_MS = 7 * 24 * 60 * 60 * 1000

/** The longest Discord names make a token of about 900 characters. */
const MAX_TOKEN = 2048

const payloadSchema = z.object({
  u: z.string().min(1),
  n: z.string(),
  g: z.string().min(1),
  s: z.string(),
  c: z.string().min(1),
  e: z.number(),
})

/** An empty secret would let anyone sign a link, so it is a crash rather than a bad token. */
function mac(payload: string, secret: string): Buffer {
  if (!secret) throw new Error('HUB_SECRET is not set')
  return createHmac('sha256', secret).update(`v1.${payload}`).digest()
}

/** `v1.<payload>.<signature>`. Signed, not encrypted: the holder can read their own names and ids in it. */
export function signHubToken(id: HubIdentity, secret: string, now: number = Date.now()): string {
  const body: z.infer<typeof payloadSchema> = {
    u: id.userId,
    n: id.userName,
    g: id.guildId,
    s: id.guildName,
    c: id.channelId,
    e: now + HUB_LINK_MS,
  }
  const payload = Buffer.from(JSON.stringify(body)).toString('base64url')
  return `v1.${payload}.${mac(payload, secret).toString('base64url')}`
}

/** No database: a junk token costs one hash. Nothing in the payload is parsed until the signature holds. */
export function verifyHubToken(token: string, secret: string, now: number = Date.now()): HubTokenCheck {
  const invalid: HubTokenCheck = { ok: false, reason: 'invalid' }
  if (token.length > MAX_TOKEN) return invalid
  const [version, payload, signature, ...rest] = token.split('.')
  if (version !== 'v1' || !payload || !signature || rest.length > 0) return invalid
  const expected = mac(payload, secret)
  const given = Buffer.from(signature, 'base64url')
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return invalid
  try {
    const p = payloadSchema.parse(JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')))
    if (now > p.e) return { ok: false, reason: 'expired' }
    return { ok: true, id: { userId: p.u, userName: p.n, guildId: p.g, guildName: p.s, channelId: p.c } }
  } catch {
    return invalid
  }
}
