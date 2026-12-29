import * as Cloudflare from '@alchemy.run/cloudflare'
import * as Alchemy from 'alchemy'
import { Config, Effect, Redacted, Schema } from 'effect'
import { HttpClient, HttpClientRequest, HttpClientResponse } from 'effect/http'
import { type Answer, domainCheck } from './src/domain-check.ts'
import { Settings } from './src/settings.ts'
import { StateStore } from './src/state-store.ts'

/**
 * The shared work list on Cloudflare: one Worker and the `WorkServiceObject` Durable Object (SQLite), one object per
 * workspace, served on one hostname of the deployer's own zone. No `workers.dev` address and no preview address beside
 * it: the one name is the only way in.
 *
 * The hostname, the workspace's name and the setup code come from the environment at deploy time, so no deployer's
 * host name lands in the repository — anybody else hosts this service too. The setup code is bound as `secret_text`
 * and never in the repository; the state store keeps it in the deploy's record, encrypted, and it works for one join
 * only. `wrangler.jsonc` stays the local workerd config (`wrangler dev`, the system
 * test), and the deploy steps are README.md › Deploy.
 *
 * A custom domain creates the one DNS record of that exact name and nothing else: a wildcard of the zone and every
 * other name stay as they are. Attaching a custom domain to a name that already holds a record of its own fails, it
 * never replaces one — and {@link guardDomain} refuses before that, naming what sits there. The one record it accepts is
 * the one this Worker's own attachment made, so a second deploy goes through.
 */

const Zones = Schema.Struct({ result: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })) })
const ApiProblem = Schema.Struct({ errors: Schema.optionalKey(Schema.Array(Schema.Struct({ message: Schema.String }))) })
const Domains = Schema.Struct({ result: Schema.Array(Schema.Struct({ hostname: Schema.String, service: Schema.String })) })
const Records = Schema.Struct({ result: Schema.Array(Schema.Struct({ type: Schema.String, content: Schema.String })) })

const workerName = 'notrecode-work-service'

/**
 * The deploy stops here, before anything is written, with this text. A defect, not a failure: a chosen name that is
 * already taken is not configuration read wrong, it is a refusal to touch what is there, and `Alchemy.Stack` takes a
 * failure channel of `ConfigError` only.
 */
const refuse = (said: string) => Effect.die(new Error(said))

type Credentials = Effect.Success<typeof Cloudflare.CloudflareEnvironment.current>

/** The deploying account's own headers, in the three shapes Alchemy's Cloudflare sign-in can resolve to. */
const headersOf = (credentials: Credentials) =>
  credentials.type === 'apiToken'
    ? { authorization: `Bearer ${Redacted.value(credentials.apiToken)}` }
    : credentials.type === 'oauth'
      ? { authorization: `Bearer ${Redacted.value(credentials.accessToken)}` }
      : { 'x-auth-email': Redacted.value(credentials.email), 'x-auth-key': Redacted.value(credentials.apiKey) }

/** The zones `hostname` could belong to, longest first: `a.b.example.com` → itself, `b.example.com`, `example.com`. */
const zonesOf = (hostname: string) => {
  const labels = hostname.split('.')

  return labels.slice(0, -1).map((_, index) => labels.slice(index).join('.'))
}

/**
 * Refuses a hostname that already holds a DNS record of its own. Cloudflare's own API refuses to attach a custom domain
 * over an existing record, and this says which one first, so a deploy neither replaces it nor half-fails on DNS. A
 * record matched only by the zone's wildcard does not count: a wildcard's own name is `*.example.com`, and the custom
 * domain adds `example.com` beside it without touching it.
 */
const guardDomain = Effect.fn('work-service guardDomain')(function* (hostname: string) {
  const credentials = yield* Cloudflare.CloudflareEnvironment.current
  const client = yield* HttpClient.HttpClient
  const headers = headersOf(credentials)

  /** What Cloudflare said about a request it answered with something other than 200, when its body says anything. */
  const refusedAnswer = (response: HttpClientResponse.HttpClientResponse, path: string) =>
    HttpClientResponse.schemaBodyJson(ApiProblem)(response).pipe(
      Effect.match({
        onSuccess: (problem: Schema.Schema.Type<typeof ApiProblem>): Schema.Schema.Type<typeof ApiProblem> | undefined => problem,
        onFailure: (): Schema.Schema.Type<typeof ApiProblem> | undefined => undefined,
      }),
      Effect.map(
        problem =>
          `Cloudflare answered ${String(response.status)} to ${path}${problem?.errors?.[0] === undefined ? '' : `: ${problem.errors[0].message}`}. The DNS check needs a sign-in that may read this zone (Zone Read), then deploy again.`,
      ),
    )

  const get = <S extends Schema.Codec<unknown, unknown>>(schema: S, path: string) =>
    client
      .execute(HttpClientRequest.get(new URL(path, 'https://api.cloudflare.com/client/v4/')).pipe(HttpClientRequest.setHeaders(headers)))
      .pipe(
        Effect.flatMap(response =>
          response.status === 200
            ? HttpClientResponse.schemaBodyJson(schema)(response)
            : Effect.flatMap(refusedAnswer(response, path), said => Effect.fail(new Error(said))),
        ),
      )

  const zones = yield* Effect.forEach(zonesOf(hostname), zone => get(Zones, `zones?name=${encodeURIComponent(zone)}`).pipe(Effect.map(found => found.result)), {
    concurrency: 1,
  }).pipe(Effect.catch(error => refuse(`The zones under ${hostname} could not be read: ${error instanceof Error ? error.message : String(error)}`)))
  const zone = zones.flat()[0]
  if (zone === undefined) return yield* refuse(`${hostname} is not in a zone these credentials can see. Add the zone, or pick a name under one they hold.`)

  // Some sign-ins may read zones but not their records, or not the Workers. What could not be read is said, not guessed.
  const answered = <A, E, R>(ask: Effect.Effect<A, E, R>): Effect.Effect<Answer<A>, never, R> =>
    Effect.match(ask, { onSuccess: value => ({ read: true, value }), onFailure: () => ({ read: false }) })
  const [records, attachedTo] = yield* Effect.all(
    [
      answered(get(Records, `zones/${encodeURIComponent(zone.id)}/dns_records?name=${encodeURIComponent(hostname)}`).pipe(Effect.map(found => found.result))),
      answered(
        get(Domains, `accounts/${encodeURIComponent(credentials.accountId)}/workers/domains?hostname=${encodeURIComponent(hostname)}`).pipe(
          Effect.map(found => found.result.find(each => each.hostname === hostname)?.service),
        ),
      ),
    ],
    { concurrency: 2 },
  )
  const check = domainCheck({ hostname, worker: workerName, records, attachedTo })
  if (check._tag === 'Refuse') return yield* refuse(check.said)

  return { zone, recordCheck: check.said }
})

const workService = Effect.gen(function* () {
  const hostname = yield* Config.String('WORK_SERVICE_DOMAIN')
  const liveClaims = yield* Config.String('LIVE_CLAIMS').pipe(Config.withDefault(String(Settings.defaultLiveClaims)))
  const problem = Settings.problemOf({ setupCode: Redacted.value(yield* Config.Redacted('SETUP_CODE')), liveClaims })
  if (problem !== undefined) return yield* refuse(problem)
  const { zone, recordCheck } = yield* guardDomain(hostname)

  const worker = yield* Cloudflare.Worker('WorkService', {
    name: workerName,
    main: './src/worker.ts',
    compatibility: { date: '2026-11-01' },
    observability: { enabled: true },
    // The one name is the way in: no workers.dev address and no `<name>.<domain>` preview address beside it.
    workersDev: { enabled: false, previewsEnabled: false },
    domain: { name: hostname, zoneId: zone.id },
    // One limit for the Worker and for the Durable Object in its script, per request: Cloudflare gives an object "the same
    // per invocation CPU limits as any Workers do" (developers.cloudflare.com/durable-objects/platform/limits). The
    // largest publish, 2,000 items, took 63 ms in the system test's workerd; 1,000 ms leaves room for a slower machine
    // and still ends a request that runs away long before Cloudflare's default of 30 seconds.
    limits: { cpuMs: 1_000 },
    env: {
      WORK: Cloudflare.DurableObject('WorkServiceObject'),
      // Counted per caller's address, before the object is reached: a stranger's flood costs a request and a 429.
      THROTTLE: Cloudflare.RateLimit('WorkServiceThrottle', { namespaceId: 2711, simple: { limit: 60, period: 60 } }),
      WORKSPACE: Config.String('WORKSPACE'),
      SETUP_CODE: Config.Redacted('SETUP_CODE'),
      LIVE_CLAIMS: liveClaims,
    },
  })

  return { worker, recordCheck }
})

export default Alchemy.Stack(
  'notrecode-work-service',
  { providers: Cloudflare.providers(), state: Cloudflare.state({ workerName: StateStore.workerName }) },
  Effect.gen(function* () {
    const { worker, recordCheck } = yield* workService

    return { url: worker.url, domain: worker.domain, recordCheck }
  }),
)
