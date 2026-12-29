import { ChannelType, PermissionFlagsBits, type Client } from 'discord.js'

const YES_MS = 5 * 60_000
const NO_MS = 30_000
/** While Discord is not answering, the last answer still counts for this long. */
const TRUST_MS = 60 * 60_000
const MAX_KEPT = 10_000

/** Remembers who is in which server, so an open hub page does not ask Discord every 15 seconds. */
export function createMemberCheck(ask: (guildId: string, userId: string) => Promise<boolean>, now: () => number = Date.now) {
  const kept = new Map<string, { at: number; member: boolean }>()
  const asking = new Map<string, Promise<boolean>>()
  /** Throws when Discord cannot say and has not said lately: nobody gets in on a guess. */
  return (guildId: string, userId: string): Promise<boolean> => {
    const key = `${guildId}:${userId}`
    const last = kept.get(key)
    if (last && now() - last.at < (last.member ? YES_MS : NO_MS)) return Promise.resolve(last.member)
    const under = asking.get(key)
    if (under) return under
    const work = ask(guildId, userId)
      .then(
        (member) => {
          kept.delete(key)
          kept.set(key, { at: now(), member })
          if (kept.size > MAX_KEPT) kept.delete(kept.keys().next().value!)
          return member
        },
        (e) => {
          if (last && now() - last.at < TRUST_MS) return last.member
          throw e
        },
      )
      .finally(() => asking.delete(key))
    asking.set(key, work)
    return work
  }
}

const UNKNOWN_MEMBER = 10007
const UNKNOWN_USER = 10013

/**
 * A server can add Steward's commands without adding the bot. Discord then tells it
 * nothing about who is in there, which is not the same as somebody having left.
 */
async function memberOf(client: Client, guildId: string, userId: string) {
  if (!client.isReady()) throw new Error('Discord is not connected')
  const guild = client.guilds.cache.get(guildId)
  if (!guild) return 'unknown'
  try {
    return await guild.members.fetch({ user: userId, force: true, cache: false })
  } catch (e) {
    const code = (e as { code?: unknown }).code
    if (code === UNKNOWN_MEMBER || code === UNKNOWN_USER) return null
    throw e
  }
}

/** Without the bot in the server there is nobody to ask, so the signed link is what counts. */
export const askDiscord = (client: Client) => async (guildId: string, userId: string) => (await memberOf(client, guildId, userId)) !== null

/** The channel, if this person could post in it themselves. The hub must not be a way round a channel's permissions. */
export async function channelFor(client: Client, channelId: string, guildId: string, userId: string) {
  const [channel, member] = await Promise.all([client.channels.fetch(channelId), memberOf(client, guildId, userId)])
  if (!member || member === 'unknown' || !channel?.isSendable() || channel.isDMBased() || channel.guildId !== guildId) return null
  const can = channel.permissionsFor(member)
  if (!can?.has([PermissionFlagsBits.ViewChannel, channel.isThread() ? PermissionFlagsBits.SendMessagesInThreads : PermissionFlagsBits.SendMessages])) return null
  if (channel.type === ChannelType.PrivateThread && !can.has(PermissionFlagsBits.ManageThreads)) {
    const inside = await channel.members.fetch(userId).catch(() => null)
    if (!inside) return null
  }
  return channel
}
