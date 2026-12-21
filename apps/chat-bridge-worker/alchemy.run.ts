import * as Cloudflare from '@alchemy.run/cloudflare'
import * as Alchemy from 'alchemy'
import { Config, Effect } from 'effect'

/**
 * The Discord bridge on Cloudflare: one Worker and the `ChatBridgeObject` Durable Object (SQLite) it routes every
 * request to. Deploy steps and where each value comes from: README.md › Deploy.
 *
 * The three credentials are read from the environment at deploy time and bound as `secret_text`: never in the state,
 * never in the repository. `wrangler.jsonc` stays the local workerd config the system test runs.
 */
const BridgeWorker = Cloudflare.Worker('ChatBridge', {
  name: 'notrecode-chat-bridge',
  main: './src/worker.ts',
  compatibility: { date: '2026-11-01' },
  observability: { enabled: true },
  env: {
    BRIDGE: Cloudflare.DurableObject('ChatBridgeObject'),
    DISCORD_BOT_TOKEN: Config.Redacted('DISCORD_BOT_TOKEN'),
    DISCORD_PUBLIC_KEY: Config.Redacted('DISCORD_PUBLIC_KEY'),
    RELAY_TOKEN: Config.Redacted('RELAY_TOKEN'),
    DISCORD_APPLICATION_ID: Config.String('DISCORD_APPLICATION_ID'),
    // Poll cadence: 2 s while a place was active in the last 5 min, doubling to 60 s when idle (plans/work/chat-bots.md).
    POLL_ACTIVE_MS: Config.String('POLL_ACTIVE_MS').pipe(Config.withDefault('2000')),
    POLL_IDLE_MS: Config.String('POLL_IDLE_MS').pipe(Config.withDefault('60000')),
    POLL_ACTIVE_WINDOW_MS: Config.String('POLL_ACTIVE_WINDOW_MS').pipe(Config.withDefault('300000')),
    // Routed failover (M50, D127 proposed): how long a conversation waits for its offline server before moving. 0 is off.
    ROUTED_FAILOVER_MS: Config.String('ROUTED_FAILOVER_MS').pipe(Config.withDefault('0')),
  },
})

export default Alchemy.Stack(
  'notrecode-chat-bridge',
  { providers: Cloudflare.providers(), state: Cloudflare.state() },
  Effect.gen(function* () {
    const worker = yield* BridgeWorker

    return { url: worker.url }
  }),
)
