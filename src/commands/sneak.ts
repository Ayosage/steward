import { SlashCommandBuilder, type ChatInputCommandInteraction } from 'discord.js'
import { defaultPlayDeps, runPlay, type PlayDeps } from './play.js'

/** Alias for `/play game:sneak`. */
export const sneakCommand = {
  data: new SlashCommandBuilder().setName('sneak').setDescription('Launch a SNEAK! match for 2 to 6 on your phones; the host starts it'),

  async execute(interaction: ChatInputCommandInteraction, deps: PlayDeps = defaultPlayDeps()): Promise<void> {
    await runPlay(interaction, 'sneak', deps)
  },
}
