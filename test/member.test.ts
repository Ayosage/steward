import { ChannelType, PermissionFlagsBits, PermissionsBitField } from 'discord.js'
import { describe, expect, it, vi } from 'vitest'
import { askDiscord, channelFor, createMemberCheck } from '../src/hub/member.js'

describe('createMemberCheck', () => {
  it('asks Discord once for many requests, and again after five minutes', async () => {
    let t = 0
    const ask = vi.fn(async () => true), member = createMemberCheck(ask, () => t)
    expect(await Promise.all([member('g', 'u'), member('g', 'u')])).toEqual([true, true])
    t = 4 * 60_000
    await member('g', 'u')
    expect(ask).toHaveBeenCalledTimes(1)
    t = 6 * 60_000
    ask.mockResolvedValue(false)
    expect(await member('g', 'u')).toBe(false)
  })

  it('lets someone who rejoined back in after 30 seconds', async () => {
    let t = 0
    const ask = vi.fn(async () => false), member = createMemberCheck(ask, () => t)
    expect(await member('g', 'u')).toBe(false)
    ask.mockResolvedValue(true)
    expect(await member('g', 'u')).toBe(false)
    t = 31_000
    expect(await member('g', 'u')).toBe(true)
  })

  it('leans on the last answer for an hour while Discord is down, and never guesses', async () => {
    let t = 0
    const ask = vi.fn(async () => true), member = createMemberCheck(ask, () => t)
    await member('g', 'u')
    ask.mockRejectedValue(new Error('down'))
    t = 30 * 60_000
    expect(await member('g', 'u')).toBe(true)
    t = 61 * 60_000
    await expect(member('g', 'u')).rejects.toThrow('down')
    await expect(member('g', 'stranger')).rejects.toThrow('down')
  })
})

const V = PermissionFlagsBits.ViewChannel, S = PermissionFlagsBits.SendMessages
function client(allowed: bigint[], over: Record<string, unknown> = {}, fetchMember: () => Promise<unknown> = async () => ({ id: 'u' })) {
  const channel = {
    guildId: 'g', type: ChannelType.GuildText, isSendable: () => true, isDMBased: () => false, isThread: () => false,
    permissionsFor: () => new PermissionsBitField(allowed), members: { fetch: async () => { throw new Error('not in it') } }, ...over,
  }
  const guild = { members: { fetch: fetchMember } }
  return { isReady: () => true, channels: { fetch: async () => channel }, guilds: { cache: new Map([['g', guild]]) } } as never
}

describe('askDiscord', () => {
  it('knows a member, someone who left, and a failure', async () => {
    expect(await askDiscord(client([]))('g', 'u')).toBe(true)
    const failing = (code: number) => client([], {}, async () => { throw Object.assign(new Error('x'), { code }) })
    expect(await askDiscord(failing(10007))('g', 'u')).toBe(false)
    await expect(askDiscord(failing(500))('g', 'u')).rejects.toThrow()
  })
})

describe('a server with the commands but not the bot', () => {
  it('takes the signed link at its word, and posts nowhere', async () => {
    expect(await askDiscord(client([]))('other', 'u')).toBe(true)
    expect(await channelFor(client([V, S], { guildId: 'other' }), 'c', 'other', 'u')).toBeNull()
  })
})

describe('channelFor', () => {
  it('gives the channel only to someone who could post there', async () => {
    expect(await channelFor(client([V, S]), 'c', 'g', 'u')).not.toBeNull()
    expect(await channelFor(client([V]), 'c', 'g', 'u')).toBeNull()
    expect(await channelFor(client([S]), 'c', 'g', 'u')).toBeNull()
    expect(await channelFor(client([V, S], { guildId: 'elsewhere' }), 'c', 'g', 'u')).toBeNull()
  })

  it('uses the thread permission in threads, and stays out of private ones they are not in', async () => {
    const T = PermissionFlagsBits.SendMessagesInThreads, thread = { isThread: () => true, type: ChannelType.PublicThread }
    expect(await channelFor(client([V, T], thread), 'c', 'g', 'u')).not.toBeNull()
    expect(await channelFor(client([V, S], thread), 'c', 'g', 'u')).toBeNull()
    expect(await channelFor(client([V, T], { ...thread, type: ChannelType.PrivateThread }), 'c', 'g', 'u')).toBeNull()
  })
})
