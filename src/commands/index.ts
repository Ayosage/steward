import type {
  AutocompleteInteraction,
  ChatInputCommandInteraction,
  RESTPostAPIChatInputApplicationCommandsJSONBody,
} from 'discord.js'
import { catanCommand } from './catan.js'
import { configCommand } from './config.js'
import { gamenightCommand } from './gamenight.js'
import { gamesCommand } from './games.js'
import { hubCommand } from './hub.js'
import { leaderboardCommand } from './leaderboard.js'
import { playCommand } from './play.js'
import { rolesCommand } from './roles.js'
import { sneakCommand } from './sneak.js'
import { statsCommand } from './stats.js'
import { takCommand } from './tak.js'
import { wordyCommand } from './wordy.js'

export interface Command {
  data: { name: string; toJSON(): RESTPostAPIChatInputApplicationCommandsJSONBody }
  execute: (interaction: ChatInputCommandInteraction) => Promise<void>
  autocomplete?: (interaction: AutocompleteInteraction) => Promise<void>
}

/** All slash commands, keyed by name. New commands register here. */
export const commands: ReadonlyMap<string, Command> = new Map<string, Command>(
  [
    playCommand,
    catanCommand,
    wordyCommand,
    takCommand,
    sneakCommand,
    gamesCommand,
    statsCommand,
    leaderboardCommand,
    configCommand,
    rolesCommand,
    gamenightCommand,
    hubCommand,
  ].map((c) => [c.data.name, c] as const),
)
