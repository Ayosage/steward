import { MessageFlags, type ButtonInteraction } from 'discord.js'
import { eq } from 'drizzle-orm'
import { getDb, type Db } from '../db/index.js'
import { matches } from '../db/schema.js'
import { fetchLiveTable, type LiveResult } from '../game-client.js'
import { getGame, type GameDef } from '../games.js'
import { MatchClosedError, MatchFullError, MatchStartedError, mintSeat } from '../matches.js'
import { explain } from '../log.js'

export function isJoinButton(customId: string): boolean {
  return customId.startsWith('join:')
}

/** Discord drops an interaction left unanswered for 3 seconds, so this defers before it touches the database or the game. */
export async function handleJoinButton(
  interaction: ButtonInteraction,
  db: Db = getDb(),
  fetchLive: (game: GameDef, code: string) => Promise<LiveResult> = fetchLiveTable,
): Promise<void> {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral })
  const matchId = Number(interaction.customId.slice('join:'.length))
  const [match] = await db.select().from(matches).where(eq(matches.id, matchId))
  if (!match) {
    await interaction.editReply({ content: 'This match no longer exists.' })
    return
  }
  try {
    const game = getGame(match.gameSlug)
    const live: LiveResult = game ? await fetchLive(game, match.code) : { kind: 'unreachable' }
    if (live.kind === 'gone') throw new MatchClosedError('the game no longer has this match')
    const user = { id: interaction.user.id, displayName: interaction.user.displayName }
    const minted = await mintSeat(db, match, user, new Date(), live.kind === 'ok' ? live.table : undefined)
    const lead = minted.reused ? 'Your seat link (already claimed):' : 'Your personal seat link:'
    await interaction.editReply({ content: `${lead}\n${minted.personalUrl}` })
  } catch (e) {
    await interaction.editReply({ content: refusal(e) })
  }
}

function refusal(e: unknown): string {
  if (e instanceof MatchClosedError) return 'This match is closed.'
  if (e instanceof MatchFullError) return 'All seats are taken.'
  if (e instanceof MatchStartedError) return 'That match has already started.'
  console.error('[join] could not mint a seat:', explain(e))
  return 'Could not mint your seat link. Press Join again.'
}
