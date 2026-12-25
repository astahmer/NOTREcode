import type { EventBus } from '@notrecode/events-bus'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { type Plugin } from '@notrecode/kernel/plugin'
import { envSecrets, type Secrets } from '@notrecode/models'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { ConfigProvider, Effect, FileSystem, Layer, Path, PubSub, Tracer } from 'effect'
import { HttpClient } from 'effect/http'
import { SqlClient } from 'effect/sql'
import { type DeclaredAccount, RuntimeProfile } from '@notrecode/runtime-contracts/profile'
import type { AccountChange } from '../src/contracts.ts'
import { makeStore, type Store } from '../src/store.ts'
import { aiAccountsPlugin, type AiAccountsOptions } from '../src/plugin.ts'

/** A value no output, error or span may contain: the test's stand-in for an API key. */
export const sentinel = 'sk-sentinel-never-print-4f1c'

export const recordingTracer = () => {
  const spans: Array<Tracer.NativeSpan> = []
  const tracer = Tracer.make({
    span: options => {
      const span = new Tracer.NativeSpan(options)
      spans.push(span)
      return span
    },
  })
  return { spans, tracer }
}

/** Per-profile behavior of the fake CLIs, keyed by the profile directory's basename (the account id for owned profiles). */
export type FakeProfiles = Record<
  string,
  {
    readonly loggedIn: boolean
    readonly method?: string
    /** Claude's `auth status --json` identity fields. */
    readonly email?: string
    readonly orgName?: string
    readonly orgId?: string
    /** When Claude's sign-in ends, as `auth status --json` prints it. */
    readonly loginExpiresAt?: string
    readonly fiveHour?: number
    readonly sevenDay?: number
    readonly resetsAt?: string
    /** Claude's `extra_usage` block, in its wire shape. */
    readonly extra?: { readonly is_enabled: boolean; readonly monthly_limit?: number; readonly used_credits?: number; readonly utilization?: number }
    /** Copilot's monthly allowance used, of 300. */
    readonly premiumUsed?: number
    readonly primary?: number
    readonly secondary?: number
    readonly resetsAtSeconds?: number
    readonly plan?: string
    /** What the CLI prints before exiting 1 instead of starting its app-server (a broken state directory, …). */
    readonly appServerError?: string
    /** The CLI never answers (it waits this long, so a probe without a bound hangs the command). */
    readonly hangMs?: number
    /** A file the fake appends one line to per start: how a test counts the CLI processes a call spawned. */
    readonly spawnLog?: string
    /** Claude's get_usage answers after this long: a read slower than a select's deadline. */
    readonly usageDelayMs?: number
    /** Claude's get_usage says the plan has windows but names none (its own usage read failed). */
    readonly usageMissing?: boolean
    /** Claude's get_usage names this many characters of sessions beside the windows, all in its one line. */
    readonly usageSessionChars?: number
    /** Claude's `auth status` says signed in once this file exists: a sign-in finished by hand outside the test. */
    readonly signedInFile?: string
    /** OpenCode's `auth list --format json` integration id; `opencode` is the OpenCode Console (Go) one. */
    readonly integration?: string
    /** OpenCode Go windows, as `percent` used, in the usage-limits endpoint's shape. */
    readonly rolling?: number
    readonly weekly?: number
    readonly monthly?: number
    /** Answer the usage endpoint with the 404 an OpenCode before 2.2.0 prints. */
    readonly usageEndpoint?: 'missing'
  }
>

/**
 * No test may start a real subscription CLI (it would touch the user's subscriptions): unless a test passes the fake
 * CLIs, every kind points at a binary that does not exist, so a read fails at once and leaves its span.
 */
const missingCli: NonNullable<AiAccountsOptions['cli']> = {
  claude: { binary: '/nonexistent/claude' },
  codex: { binary: '/nonexistent/codex' },
  opencode: { binary: '/nonexistent/opencode' },
  copilot: { binary: '/nonexistent/copilot' },
  vibe: { binary: '/nonexistent/vibe' },
}
/** A Vibe account's status (and so its quota) runs `vibe-app-server` on the host unless a test passes the fake one. */
const missingVibeAppServer: NonNullable<AiAccountsOptions['vibeAppServer']> = { binary: '/nonexistent/vibe-app-server' }

export const fakeCli = (fakeCliPath: string, profiles: FakeProfiles): NonNullable<AiAccountsOptions['cli']> => {
  const as = (kind: string) => ({ binary: process.execPath, args: [fakeCliPath, '--as', kind, '--fixture', JSON.stringify(profiles)] })
  return { claude: as('claude'), codex: as('codex'), opencode: as('opencode'), copilot: as('copilot'), vibe: as('vibe') }
}

/** A scratch directory for the database and the profiles root, removed with the test scope. */
export const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-ai-accounts-' })

  return {
    database: path.join(root, 'accounts.db'),
    profilesRoot: path.join(root, 'profiles'),
    fakeCli: yield* path.fromFileUrl(new URL('./fixtures/fake-cli.mjs', import.meta.url)),
  }
}).pipe(Effect.provide(NodeServices.layer))

/** `secret:` references resolve when the call runs, against the call's ConfigProvider. */
export const withEnv =
  (env: Record<string, string>) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.provide(effect, ConfigProvider.layer(ConfigProvider.fromUnknown(env)))

export interface KernelOptions {
  /** Leave the CLIs `accounts.cli` does not name unconfigured, for a test about that which starts none; else they point at a missing binary. */
  readonly onlyNamedCli?: boolean
  readonly accounts?: AiAccountsOptions
  readonly httpClient?: HttpClient.HttpClient
  readonly plugins?: ReadonlyArray<Plugin<NodeServices.NodeServices | SqlClient.SqlClient | Secrets | HttpClient.HttpClient | EventBus>>
  /** The active user profile's declared accounts: what the runtime hands ai-accounts through `RuntimeProfile`. */
  readonly profile?: ReadonlyArray<DeclaredAccount>
}

/** A test that hands no client must not dial out: any request is a defect naming the URL. */
const offlineClient = HttpClient.make(request => Effect.die(new Error(`an accounts test dialed ${request.url}`)))

/**
 * The store of a scratch database `accountsKernel` built, for the readings no operation can produce any more: one an
 * earlier version stored (a Mistral reading before its buckets named lanes), which an existing home still holds.
 */
export const withStore = <A, E, R>(database: string, use: (store: Store) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const changed = yield* PubSub.unbounded<AccountChange>()
    return yield* use(makeStore({ sql, changed }))
  }).pipe(Effect.provide(SqlitePlatform.node({ filename: database })), Effect.scoped)

/** A kernel with ai-accounts over a fresh SQLite file, real platform services and `envSecrets` reading `env`. */
export const accountsKernel = (options: KernelOptions = {}) =>
  Effect.gen(function* () {
    const where = yield* scratch
    // Built in the test scope: the SQLite connection must outlive makeKernel, for every later call.
    const services = yield* Layer.build(Layer.mergeAll(NodeServices.layer, SqlitePlatform.node({ filename: where.database }), envSecrets))
    const build = makeKernelWithBus([
      aiAccountsPlugin({
        profilesRoot: where.profilesRoot,
        vibeAppServer: missingVibeAppServer,
        ...options.accounts,
        // A kind the test does not name stays missing: its default is the real CLI on PATH.
        cli: { ...(options.onlyNamedCli === true ? {} : missingCli), ...options.accounts?.cli },
      }),
      ...(options.plugins ?? []),
    ])
    const resolved = options.profile === undefined ? build : build.pipe(Effect.provideService(RuntimeProfile, { accounts: options.profile }))
    const setup = resolved.pipe(Effect.provideService(HttpClient.HttpClient, options.httpClient ?? offlineClient))
    const kernel = yield* setup.pipe(Effect.provideContext(services))

    /** The same plugins built again over the same database: what a plugin reload or a restarted server starts from. */
    return { kernel, rebuild: setup.pipe(Effect.provideContext(services)), ...where }
  })
