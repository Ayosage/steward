/**
 * Steward's hub API without Discord or Postgres, for working on the hub page
 * and its end-to-end run. The database is in memory and starts empty.
 *
 *   npx tsx scripts/hub-local.ts
 *
 * Extra routes, here only: GET /dev/link?user=ana&name=Ana&guild=g1 gives a hub
 * token, GET /dev/rows lists the matches recorded so far.
 */
import http from 'node:http'
import { matches } from '../src/db/schema.js'
import { fetchLiveTable } from '../src/game-client.js'
import { createHubHandler } from '../src/hub/routes.js'
import { createHubState } from '../src/hub/state.js'
import { signHubToken } from '../src/hub/token.js'
import { launchMatch } from '../src/matches.js'
import { createWebhookServer } from '../src/webhook-server.js'
import { testDb } from '../test/helpers/db.js'

const port = Number(process.env.PORT ?? 8787)
const secret = 'local-only-secret-for-the-hub-page'
const db = await testDb()
const hub = createHubHandler({
  db,
  state: createHubState({ db, live: fetchLiveTable }),
  live: fetchLiveTable,
  launch: launchMatch,
  member: async () => true,
  secret,
  origin: process.env.HUB_ORIGIN ?? 'http://localhost:5180',
  publicBaseUrl: `http://localhost:${port}`,
  announce: async (match) => console.log(`[discord] would post a Join message for ${match.gameSlug}`),
})
const steward = createWebhookServer({
  db,
  hub,
  isGatewayReady: () => true,
  onResult: async () => console.log('[discord] would post a result'),
})
const [handle] = steward.listeners('request') as http.RequestListener[]

http
  .createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const q = (key: string, or: string) => url.searchParams.get(key) ?? or
    if (url.pathname === '/dev/link') {
      const name = q('name', 'Ana')
      const id = { userId: q('user', name), userName: name, guildId: q('guild', 'g1'), guildName: q('server', 'Friday Night'), channelId: 'c1' }
      res.end(signHubToken(id, secret))
    } else if (url.pathname === '/dev/rows') {
      void db.select().from(matches).then((all) => res.end(JSON.stringify(all.map((m) => ({ code: m.code, guild: m.guildId, status: m.status })))))
    } else handle!(req, res)
  })
  .listen(port, () => console.log(`hub api on http://localhost:${port}`))
