/**
 * In-process per-key token bucket. Steward runs as a single Fly machine with
 * `min_machines_running = 1` and no autoscaling, so one process sees every
 * webhook request and an external store would be a paid dependency for nothing.
 * If Steward ever runs more than one machine this becomes per-machine, which
 * multiplies the effective limit by the machine count.
 */
export interface RateLimitVerdict {
  allowed: boolean
  /** Seconds until the next token, for `Retry-After`. Always >= 1 when denied. */
  retryAfter: number
}

export interface RateLimiter {
  take(key: string): RateLimitVerdict
  /** What `take` would say, without spending anything. */
  peek(key: string): RateLimitVerdict
  /** Live bucket count, for tests and diagnostics. */
  size(): number
}

export interface RateLimiterOptions {
  /** Burst size: tokens available to an idle key. */
  capacity: number
  /** Sustained rate, tokens added per minute. */
  refillPerMinute: number
  /**
   * Hard cap on tracked keys so a spray of sources cannot grow the map. At the cap the
   * key unused for longest is forgotten: turning new ones away would let one spray lock everyone out.
   */
  maxKeys?: number
  now?: () => number
}

interface Bucket {
  tokens: number
  updatedAt: number
}

export function createRateLimiter(opts: RateLimiterOptions): RateLimiter {
  const { capacity, refillPerMinute } = opts
  const maxKeys = opts.maxKeys ?? 10_000
  const now = opts.now ?? Date.now
  const perMs = refillPerMinute / 60_000
  const buckets = new Map<string, Bucket>()

  /** Drop keys that have refilled to full: they are indistinguishable from unseen. */
  const sweep = (t: number): void => {
    for (const [key, b] of buckets) {
      if (b.tokens + (t - b.updatedAt) * perMs >= capacity) buckets.delete(key)
    }
  }

  return {
    take(key) {
      const t = now()
      let bucket = buckets.get(key)
      if (!bucket) {
        if (buckets.size >= maxKeys) {
          sweep(t)
          if (buckets.size >= maxKeys) buckets.delete(buckets.keys().next().value!)
        }
        bucket = { tokens: capacity, updatedAt: t }
      }
      // last used, last in line to be forgotten
      buckets.delete(key)
      buckets.set(key, bucket)
      bucket.tokens = Math.min(capacity, bucket.tokens + (t - bucket.updatedAt) * perMs)
      bucket.updatedAt = t
      if (bucket.tokens < 1) {
        return { allowed: false, retryAfter: Math.max(1, Math.ceil((1 - bucket.tokens) / perMs / 1000)) }
      }
      bucket.tokens -= 1
      return { allowed: true, retryAfter: 0 }
    },
    peek(key) {
      const bucket = buckets.get(key)
      const tokens = bucket ? Math.min(capacity, bucket.tokens + (now() - bucket.updatedAt) * perMs) : capacity
      return tokens >= 1 ? { allowed: true, retryAfter: 0 } : { allowed: false, retryAfter: Math.max(1, Math.ceil((1 - tokens) / perMs / 1000)) }
    },
    size: () => buckets.size,
  }
}

export interface WindowLimiterOptions {
  limit: number
  windowMs: number
  /** Hard cap on tracked keys, as above. */
  maxKeys?: number
  now?: () => number
}

/**
 * Never more than `limit` in any stretch of `windowMs`. A token bucket refills
 * while it is being spent, so it lets through nearly twice its burst in the
 * first window; use this one where the number is a promise.
 */
export function createWindowLimiter(opts: WindowLimiterOptions): RateLimiter {
  const { limit, windowMs } = opts
  const maxKeys = opts.maxKeys ?? 10_000
  const now = opts.now ?? Date.now
  /** When each request in the window was let through, oldest first. */
  const taken = new Map<string, number[]>()

  const recentFor = (key: string, t: number): number[] => (taken.get(key) ?? []).filter((at) => t - at < windowMs)
  const wait = (recent: number[], t: number): RateLimitVerdict => ({ allowed: false, retryAfter: Math.max(1, Math.ceil((recent[0]! + windowMs - t) / 1000)) })

  const sweep = (t: number): void => {
    for (const [key, times] of taken) if (t - times.at(-1)! >= windowMs) taken.delete(key)
  }

  return {
    take(key) {
      const t = now()
      if (!taken.has(key) && taken.size >= maxKeys) {
        sweep(t)
        if (taken.size >= maxKeys) taken.delete(taken.keys().next().value!)
      }
      const recent = recentFor(key, t)
      taken.delete(key)
      if (recent.length >= limit) {
        taken.set(key, recent)
        return wait(recent, t)
      }
      recent.push(t)
      taken.set(key, recent)
      return { allowed: true, retryAfter: 0 }
    },
    peek(key) {
      const t = now()
      const recent = recentFor(key, t)
      return recent.length >= limit ? wait(recent, t) : { allowed: true, retryAfter: 0 }
    },
    size: () => taken.size,
  }
}
