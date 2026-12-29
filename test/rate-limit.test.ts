import { describe, expect, it } from 'vitest'
import { createRateLimiter, createWindowLimiter } from '../src/rate-limit.js'

/** Controllable clock: the limiter is pure apart from `now`. */
function clock(start = 0) {
  let t = start
  return { now: () => t, advance: (ms: number) => (t += ms) }
}
import { addressKey } from '../src/http.js'

describe('rate limiter', () => {
  it('allows a burst up to capacity, then denies with a retry-after', () => {
    const c = clock()
    const limiter = createRateLimiter({ capacity: 3, refillPerMinute: 3, now: c.now })
    expect([1, 2, 3].map(() => limiter.take('ip').allowed)).toEqual([true, true, true])
    const denied = limiter.take('ip')
    expect(denied.allowed).toBe(false)
    expect(denied.retryAfter).toBeGreaterThan(0)
  })

  it('refills over time', () => {
    const c = clock()
    const limiter = createRateLimiter({ capacity: 2, refillPerMinute: 60, now: c.now })
    limiter.take('ip')
    limiter.take('ip')
    expect(limiter.take('ip').allowed).toBe(false)
    c.advance(1_000) // 60/min = one token per second
    expect(limiter.take('ip').allowed).toBe(true)
  })

  it('keeps keys independent, so one noisy source cannot spend another one budget', () => {
    const c = clock()
    const limiter = createRateLimiter({ capacity: 1, refillPerMinute: 1, now: c.now })
    expect(limiter.take('noisy').allowed).toBe(true)
    expect(limiter.take('noisy').allowed).toBe(false)
    expect(limiter.take('game-server').allowed).toBe(true)
  })

  it('bounds memory by forgetting the key unused for longest, never by locking new ones out', () => {
    const c = clock()
    const limiter = createRateLimiter({ capacity: 1, refillPerMinute: 60, maxKeys: 2, now: c.now })
    limiter.take('a')
    limiter.take('b')
    limiter.take('a')
    expect(limiter.take('c').allowed).toBe(true)
    expect(limiter.size()).toBe(2)
    expect(limiter.take('a').allowed).toBe(false)
    expect(limiter.take('b').allowed).toBe(true)
  })

  it('gives back what a request that does not count had spent, and never more than the burst', () => {
    const limiter = createRateLimiter({ capacity: 1, refillPerMinute: 60, now: clock().now })
    limiter.take('a')
    limiter.refund('a')
    limiter.refund('a')
    expect(limiter.take('a').allowed).toBe(true)
    expect(limiter.take('a').allowed).toBe(false)
  })
})

describe('createWindowLimiter', () => {
  it('allows the limit in any window, however the requests are spread', () => {
    let t = 0
    const rl = createWindowLimiter({ limit: 5, windowMs: 600_000, now: () => t })
    let allowed = 0
    for (; t < 600_000; t += 10_000) if (rl.take('a').allowed) allowed++
    expect(allowed).toBe(5)
  })

  it('says when the oldest one leaves the window, and allows again then', () => {
    let t = 0
    const rl = createWindowLimiter({ limit: 2, windowMs: 60_000, now: () => t })
    rl.take('a')
    t = 20_000
    rl.take('a')
    expect(rl.take('a')).toEqual({ allowed: false, retryAfter: 40 })
    expect(rl.take('b').allowed).toBe(true)
    t = 60_000
    expect(rl.take('a').allowed).toBe(true)
    expect(rl.take('a').allowed).toBe(false)
  })

  it('forgets idle keys, then the one unused for longest, rather than turn new ones away', () => {
    let t = 0
    const rl = createWindowLimiter({ limit: 1, windowMs: 1000, maxKeys: 2, now: () => t })
    rl.take('a')
    rl.take('b')
    expect(rl.take('c').allowed).toBe(true)
    expect(rl.size()).toBe(2)
    expect(rl.take('b').allowed).toBe(false)
    t = 1000
    expect(rl.take('d').allowed).toBe(true)
    expect(rl.size()).toBe(1)
  })
})

describe('addressKey', () => {
  it('counts a whole /64 of IPv6 as one caller, however it is written', () => {
    const home = addressKey('2001:db8:1:2:aaaa:bbbb:cccc:dddd')
    expect(home).toBe('2001:db8:1:2::/64')
    expect(addressKey('2001:0DB8:0001:0002::9')).toBe(home)
    expect(addressKey('2001:db8:1:3::9')).not.toBe(home)
    expect(addressKey('::1')).toBe('0:0:0:0::/64')
    expect(addressKey('fe80::1%en0')).toBe('fe80:0:0:0::/64')
  })
  it('leaves IPv4 alone, and knows it inside IPv6', () => {
    expect(addressKey('203.0.113.7')).toBe('203.0.113.7')
    expect(addressKey('::ffff:203.0.113.7')).toBe('203.0.113.7')
    expect(addressKey('unknown')).toBe('unknown')
  })
})
