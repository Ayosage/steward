import { describe, expect, it, vi } from 'vitest'
import { MessageFlags } from 'discord.js'
import { hubCommand } from '../src/commands/hub.js'
import { verifyHubToken } from '../src/hub/token.js'

function fake(guildId: string | null = 'g1') {
  return {
    guildId,
    guild: guildId ? { name: 'Game Night' } : null,
    channelId: 'c1',
    user: { id: 'u1', displayName: 'Ana' },
    reply: vi.fn(async (_o: { content: string; flags?: number }) => undefined),
  }
}
const deps = { secret: 'secret', origin: 'https://hub.example' }

describe('/hub', () => {
  it('privately hands over a link that carries who you are and where you asked', async () => {
    const i = fake()
    await hubCommand.execute(i as never, deps)
    const reply = i.reply.mock.calls[0]![0]
    expect(reply.flags).toBe(MessageFlags.Ephemeral)
    const token = /https:\/\/hub\.example\/#k=([\w.-]+)/.exec(reply.content)![1]!
    expect(verifyHubToken(token, 'secret')).toEqual({
      ok: true,
      id: { userId: 'u1', userName: 'Ana', guildId: 'g1', guildName: 'Game Night', channelId: 'c1' },
    })
  })

  it('stays inside Discord\'s 2000 characters with the longest names it allows', async () => {
    const i = fake()
    i.guild = { name: '夜'.repeat(100) }
    i.user.displayName = '🎲'.repeat(32)
    await hubCommand.execute(i as never, deps)
    expect(i.reply.mock.calls[0]![0].content.length).toBeLessThan(2000)
  })

  it('needs a server', async () => {
    const i = fake(null)
    await hubCommand.execute(i as never, deps)
    expect(i.reply.mock.calls[0]![0]).toEqual({ content: 'Use /hub in a server channel.', flags: MessageFlags.Ephemeral })
  })

  it('says so when it has not been set up', async () => {
    const i = fake()
    await hubCommand.execute(i as never, { ...deps, secret: '' })
    expect(i.reply.mock.calls[0]![0].content).toBe('The hub is not set up yet.')
  })
})
