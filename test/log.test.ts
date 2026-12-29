import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import { createDb } from '../src/db/index.js'
import { explain } from '../src/log.js'

describe('explain', () => {
  it('leaves out query parameters and request bodies', () => {
    const e = Object.assign(new Error('Failed query: insert into seats values ($1)\nparams: st_secret,Ana', { cause: new Error('timeout') }), { code: 50001, requestBody: { json: { content: 'seat=st_secret' } } })
    const said = explain(e)
    expect(said).not.toContain('st_secret')
    expect(said).toContain('(50001)')
    expect(said).toContain('Failed query')
    expect(said).toContain('timeout')
  })
})

describe('the database pool', () => {
  it('outlives a connection the database drops', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const pool = (createDb('postgres://nobody@127.0.0.1:1/none').db as unknown as { $client: EventEmitter }).$client
    expect(() => pool.emit('error', new Error('terminated by administrator'))).not.toThrow()
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })
})
