import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Account } from '@notrecode/models'
import { testOwnerLoss } from '@notrecode/host'
import { Config, Console, Effect, Option, Path, Schema, Stdio } from 'effect'
import { Command, Flag } from 'effect/cli'
import { type DevRuntimeOptions, startDevRuntime } from './server/dev-runtime.ts'

const packageDirectory = `${import.meta.dirname}/..`

/**
 * Whether `listen` opens the app in the default browser: yes when a person started the server in a terminal, never from
 * a script or test (stdout is a pipe there). `NOTRECODE_OPEN=0` keeps it closed, `NOTRECODE_OPEN=1` opens it anyway.
 */
export const opensBrowser = Effect.gen(function* () {
  const wanted = yield* Config.option(Config.String('NOTRECODE_OPEN'))
  if (Option.isSome(wanted)) return wanted.value !== '0' && wanted.value !== 'false'
  const ci = yield* Config.option(Config.String('CI'))

  return (yield* (yield* Stdio.Stdio).stdoutIsTerminal) && Option.isNone(ci)
})

export interface DevOptions extends DevRuntimeOptions {
  /** The Vite port. 0 picks a free one. */
  readonly port: number
}

/**
 * One dev session: the runtime's server profile (threads, runs, usage, decisions, models, agent loop, the demo tool)
 * on the transport, and Vite for the Effect UI page. The page reads the transport URL and its token from injected meta
 * tags and connects directly: a Vite proxy logs a reset on every live reload and adds a hop.
 *
 * The installation lives under `.runtime/home` unless `--home` says otherwise, so the dev app never touches a real
 * notrecode home. Its config is written on every start: a fresh generated token by default, a free server port, the
 * browser operations exposed.
 */
export const startDev = Effect.fn('web dev start')(function* (options: DevOptions) {
  const path = yield* Path.Path
  const root = path.resolve(packageDirectory)
  const { wsUrl, token, second, home, project, scripted, safe } = yield* startDevRuntime(options)

  const host = options.host ?? '127.0.0.1'
  const transport = wsUrl.replace(/^ws/u, 'http')
  // `?as=<participant>` opens the page as the configured second participant: a co-editing proof uses one browser per
  // person against one kernel, without a login flow in the dev entry.
  const metas = (as: string) => [
    { name: 'notrecode-ws', content: wsUrl },
    { name: 'notrecode-server', content: transport },
    { name: 'notrecode-token', content: second !== undefined && as === second.participant ? second.token : token },
  ]
  // `NOTRECODE_WEB_PAGE=<directory>`: a finished build (`page-build.ts`) served as it is, so a test session compiles nothing.
  const built = yield* Config.option(Config.String('NOTRECODE_WEB_PAGE'))
  const page = { host, port: options.port, transport, metas }
  const url = Option.isSome(built)
    ? yield* Effect.flatMap(
        Effect.promise(() => import('./server/built-page.ts')),
        module => module.serveBuiltPage({ ...page, directory: built.value }),
      )
    : yield* Effect.flatMap(Effect.all([Effect.promise(() => import('./server/vite-page.ts')), opensBrowser]), ([module, open]) =>
        module.serveVitePage({ ...page, root, open }),
      )

  return { url, wsUrl, home, project, scripted, safe }
})

const dev = Command.make(
  'dev',
  {
    port: Flag.Int('port').pipe(Flag.withDefault(5173)),
    'server-port': Flag.Int('server-port').pipe(Flag.withDefault(0)),
    host: Flag.String('host').pipe(Flag.withDefault('127.0.0.1')),
    home: Flag.String('home').pipe(Flag.withDefault(`${packageDirectory}/.runtime/home`)),
    project: Flag.String('project').pipe(Flag.optional),
    token: Flag.String('token').pipe(Flag.optional),
    'review-mode': Flag.String('review-mode').pipe(Flag.optional),
    'models-accounts': Flag.String('models-accounts').pipe(Flag.optional),
    'default-model': Flag.String('default-model').pipe(Flag.optional),
    profile: Flag.String('profile').pipe(Flag.optional),
    safe: Flag.Boolean('safe').pipe(Flag.withDefault(false)),
    'keep-config': Flag.Boolean('keep-config').pipe(Flag.withDefault(false)),
  },
  flags =>
    Effect.gen(function* () {
      // A dev server a test spawned stops when that test run is gone, even when the run was killed before its finalizers.
      const ownerLoss = yield* testOwnerLoss
      const serving = Effect.gen(function* () {
        const accountsText = Option.getOrUndefined(flags['models-accounts'])
        const modelsAccounts =
          accountsText === undefined ? undefined : yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(Account)))(accountsText)
        const started = yield* startDev({
          port: flags.port,
          serverPort: flags['server-port'],
          host: flags.host,
          home: flags.home,
          project: Option.getOrUndefined(flags.project),
          token: Option.getOrUndefined(flags.token),
          reviewMode: Option.getOrUndefined(flags['review-mode']),
          modelsAccounts,
          defaultModel: Option.getOrUndefined(flags['default-model']),
          profile: Option.getOrUndefined(flags.profile),
          safe: flags.safe,
          keepConfig: flags['keep-config'],
        })
        yield* Console.log(`READY ${JSON.stringify({ url: started.url, wsUrl: started.wsUrl, home: started.home, safe: started.safe })}`)
        return yield* Effect.never
      }).pipe(Effect.scoped)
      return yield* Option.match(ownerLoss, { onNone: () => serving, onSome: loss => Effect.raceFirst(serving, loss) })
    }),
)

/** The dev command on the arguments given, in the caller's process (`dev-sessions.ts` runs one after another). */
export const runDev = Command.runWith(dev, { version: '0.0.0' })

if (import.meta.main) {
  Command.run(dev, { version: '0.0.0' }).pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain)
}
