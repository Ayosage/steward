/** Static game registry: games enter the library when we build one (a code change anyway). */
export interface GameDef {
  slug: string
  name: string
  launchUrl: string
  tokenEnvVar: string
  minPlayers: number
  maxPlayers: number
  maxBots: number
  defaultPlayers: number
}

export const games: readonly GameDef[] = [
  {
    slug: 'catan',
    name: 'CATAN (Meridian)',
    launchUrl: process.env.MERIDIAN_API_URL ?? 'http://localhost:2567',
    tokenEnvVar: 'MERIDIAN_LAUNCH_TOKEN',
    minPlayers: 3,
    maxPlayers: 8,
    maxBots: 7,
    defaultPlayers: 4,
  },
  {
    slug: 'wordy',
    name: 'Wordy Champions',
    launchUrl: process.env.WORDY_API_URL ?? 'http://localhost:8788',
    tokenEnvVar: 'WORDY_LAUNCH_TOKEN',
    minPlayers: 2,
    maxPlayers: 8,
    maxBots: 0,
    defaultPlayers: 4,
  },
  {
    slug: 'tak',
    name: 'Tak',
    launchUrl: process.env.TAK_API_URL ?? 'http://localhost:8800',
    tokenEnvVar: 'TAK_LAUNCH_TOKEN',
    minPlayers: 2,
    maxPlayers: 2,
    maxBots: 0,
    defaultPlayers: 2,
  },
  {
    slug: 'sneak',
    name: 'SNEAK!',
    launchUrl: process.env.SNEAK_API_URL ?? 'http://localhost:8801',
    tokenEnvVar: 'SNEAK_LAUNCH_TOKEN',
    minPlayers: 2,
    maxPlayers: 6,
    maxBots: 0,
    // a room always has six places; whoever is there when the host starts plays
    defaultPlayers: 6,
  },
]

export function getGame(slug: string): GameDef | undefined {
  return games.find((g) => g.slug === slug)
}

/** Returns a user-facing error message, or null when the launch parameters are valid. */
export function validateLaunch(game: GameDef, players: number, bots: number): string | null {
  if (players < game.minPlayers || players > game.maxPlayers)
    return `players must be ${game.minPlayers}..${game.maxPlayers}`
  const maxBots = Math.min(game.maxBots, players - 1)
  if (bots < 0 || bots > maxBots) return `bots must be 0..${maxBots}`
  return null
}
