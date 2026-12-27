import 'dotenv/config'
import { Client, Events, GatewayIntentBits, MessageFlags } from 'discord.js'
import { commands } from './commands/index.js'
import { hubSettings } from './commands/hub.js'
import { getDb, getDbStatus } from './db/index.js'
import { hubMatchMessage } from './embeds.js'
import { fetchLiveTable } from './game-client.js'
import { getGame } from './games.js'
import { createHubHandler } from './hub/routes.js'
import { createHubState } from './hub/state.js'
import { handleJoinButton, isJoinButton } from './interactions/join.js'
import { handleRoleSelect, isRoleSelect } from './interactions/roles.js'
import { launchMatch } from './matches.js'
import { makeResultPoster } from './result-poster.js'
import { registerCommands } from './register-commands.js'
import { startScheduler } from './scheduler.js'
import { createWebhookServer } from './webhook-server.js'

const token = process.env.DISCORD_TOKEN
if (!token) {
  console.error('DISCORD_TOKEN is not set (see .env.example)')
  process.exit(1)
}

const db = getDb()
const client = new Client({ intents: [GatewayIntentBits.Guilds] })

client.once(Events.ClientReady, async (c) => {
  console.log(`steward ready as ${c.user.tag}`)
  try {
    const { count, scope } = await registerCommands(c.rest, c.application.id, process.env.DISCORD_GUILD_ID || undefined)
    console.log(`registered ${count} command(s) (${scope})`)
  } catch (e) {
    console.error('slash-command registration failed (bot still running):', e)
  }
})

client.on(Events.InteractionCreate, async (interaction) => {
  try {
    if (interaction.isChatInputCommand()) {
      await commands.get(interaction.commandName)?.execute(interaction)
    } else if (interaction.isAutocomplete()) {
      await commands.get(interaction.commandName)?.autocomplete?.(interaction)
    } else if (interaction.isButton() && isJoinButton(interaction.customId)) {
      await handleJoinButton(interaction)
    } else if (interaction.isStringSelectMenu() && isRoleSelect(interaction.customId)) {
      await handleRoleSelect(interaction)
    }
  } catch (e) {
    console.error('interaction failed:', e)
    if (interaction.isRepliable()) {
      const content = 'Something went wrong running that command.'
      if (interaction.deferred || interaction.replied) await interaction.editReply({ content }).catch(() => undefined)
      else await interaction.reply({ content, flags: MessageFlags.Ephemeral }).catch(() => undefined)
    }
  }
})

const hubConfig = hubSettings()
if (!hubConfig.secret) console.log('HUB_SECRET is not set: /hub and the hub API are off')
const hub = hubConfig.secret
  ? createHubHandler({
      db,
      state: createHubState({ db }),
      live: fetchLiveTable,
      launch: launchMatch,
      secret: hubConfig.secret,
      origin: hubConfig.origin,
      publicBaseUrl: process.env.PUBLIC_BASE_URL ?? 'http://localhost:8787',
      announce: async (match) => {
        const game = getGame(match.gameSlug)
        const channel = await client.channels.fetch(match.channelId)
        if (game && channel?.isSendable()) await channel.send(hubMatchMessage(game, match))
      },
    })
  : undefined

const webhook = createWebhookServer({
  db,
  onResult: makeResultPoster(client, db),
  isGatewayReady: () => client.isReady(),
  dbStatus: getDbStatus,
  ...(hub ? { hub } : {}),
})
const port = Number(process.env.WEBHOOK_PORT ?? 8787)
webhook.listen(port, () => console.log(`result webhooks on :${port}`))

// Wake-on-demand: sleeps until the next announcement (rescanning every 6 h as a safety
// net) so an idle bot leaves Neon idle too. /gamenight wakes it when the timetable changes.
startScheduler({
  db,
  post: async (channelId, content) => {
    const channel = await client.channels.fetch(channelId)
    if (channel?.isSendable()) await channel.send({ content })
  },
})

void client.login(token)
