import { MessageFlags, SlashCommandBuilder, type ChatInputCommandInteraction } from 'discord.js'
import { signHubToken } from '../hub/token.js'

export interface HubCommandDeps {
  secret: string
  origin: string
}

/** The page's address, with no trailing slash, and the secret its links are signed with. */
export function hubSettings(): HubCommandDeps {
  return {
    secret: process.env.HUB_SECRET ?? '',
    origin: (process.env.HUB_ORIGIN ?? 'http://localhost:5180').replace(/\/+$/, ''),
  }
}

export const hubCommand = {
  data: new SlashCommandBuilder().setName('hub').setDescription("Open this server's games hub: see who is playing, join or start"),

  async execute(interaction: ChatInputCommandInteraction, deps: HubCommandDeps = hubSettings()): Promise<void> {
    const say = (content: string) => interaction.reply({ content, flags: MessageFlags.Ephemeral })
    if (!interaction.guildId) return void (await say('Use /hub in a server channel.'))
    if (!deps.secret) return void (await say('The hub is not set up yet.'))
    const token = signHubToken(
      {
        userId: interaction.user.id,
        userName: interaction.user.displayName,
        guildId: interaction.guildId,
        guildName: interaction.guild?.name ?? 'Your server',
        channelId: interaction.channelId,
      },
      deps.secret,
    )
    // The token sits after the #, which browsers never send to the page's host.
    await say(`[Open the games hub](<${deps.origin}/#k=${token}>)\nThis link is yours. Anyone who has it can take seats as you. It works for 7 days.`)
  },
}
