import * as Cloudflare from '@alchemy.run/cloudflare'
import * as Alchemy from 'alchemy'
import { Config, Effect } from 'effect'

/**
 * The shared landing store on Cloudflare: one Worker and the `LandingStoreObject` Durable Object (SQLite), one object
 * per queue. The token is read from the environment at deploy time and bound as `secret_text`: never in the state, never
 * in the repository. `wrangler.jsonc` stays the local workerd config the system test runs.
 */
const StoreWorker = Cloudflare.Worker('LandingStore', {
  name: 'notrecode-landing-store',
  main: './src/worker.ts',
  compatibility: { date: '2026-11-01' },
  observability: { enabled: true },
  env: {
    STORE: Cloudflare.DurableObject('LandingStoreObject'),
    LANDING_STORE_TOKEN: Config.Redacted('LANDING_STORE_TOKEN'),
  },
})

export default Alchemy.Stack(
  'notrecode-landing-store',
  { providers: Cloudflare.providers(), state: Cloudflare.state() },
  Effect.gen(function* () {
    const worker = yield* StoreWorker

    return { url: worker.url }
  }),
)
