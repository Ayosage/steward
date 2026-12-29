import { SlashCommandBuilder, type ChatInputCommandInteraction } from 'discord.js'
import { defaultPlayDeps, runPlay, type PlayDeps } from './play.js'

/** Alias for `/play game:tak`. */
export const takCommand = {
  data: new SlashCommandBuilder().setName('tak').setDescription('Launch a Tak match for two; it starts once you are both in and ready'),

  async execute(interaction: ChatInputCommandInteraction, deps: PlayDeps = defaultPlayDeps()): Promise<void> {
    await runPlay(interaction, 'tak', deps)
  },
}
