import { titleProcess } from '@notrecode/host'
import { loadInstallation, localInvocation, runtimePaths, Secrets } from '@notrecode/runtime'
import { sameAddress } from '@notrecode/runtime-contracts/servers'
import { hotSource, kernelConnection, mouseEnabled, parseArguments, processEditor, processInput, runTui, usage, type HotCandidate } from '@notrecode/tui'
import type { Connection } from '@notrecode/sdk/client'
import { Config, Effect, Option, Redacted, Schema, Stream } from 'effect'
import { cliErrors } from '../errors.ts'
import { longLived } from '../long-lived.ts'
import { Output } from '../output.ts'
import { rawTerminal } from '../raw-terminal.ts'
import { withCliRuntime } from '../runtime.ts'
import { serversOf } from '../servers-config.ts'

export interface TuiOptions {
  readonly url: string | undefined
  readonly tokenEnv: string | undefined
  readonly color: string | undefined
  /** `--mouse` / `--no-mouse`; undefined reads `tui.mouse` (default on). */
  readonly mouse: boolean | undefined
  /** `--hot`: serve this checkout's screen modules through Vite, so a save swaps into the running TUI. */
  readonly hot: boolean | undefined
}

/** The environment the TUI reads: the token variable `--token-env` names, the color hints, and the editor `ctrl+g` opens. */
const environment = (tokenEnv: string) =>
  Effect.gen(function* () {
    const names = [tokenEnv, 'NO_COLOR', 'COLORTERM', 'TERM', 'VISUAL', 'EDITOR']
    const values = yield* Effect.forEach(names, name => Effect.map(Config.option(Config.String(name)), value => [name, Option.getOrUndefined(value)] as const))

    return Object.fromEntries(values)
  }).pipe(Effect.orElseSucceed((): Readonly<Record<string, string | undefined>> => ({})))

/**
 * The installation config.json's `tui` section: `tui.mouse` (unset means on) and `tui.statusItems`, which this command
 * hands the loop as the thin entry does, so the sharing chip draws whichever way `notre tui` starts. Unreadable means unset.
 */
const tuiSection = Effect.gen(function* () {
  const paths = yield* runtimePaths({ project: null })
  const installation = yield* loadInstallation({ home: paths.home })

  return installation.value.tui
}).pipe(Effect.orElseSucceed(() => undefined))

/**
 * The token one value names. A `secret:ALIAS` is a reference: it is resolved here, on the machine that keeps it, and
 * neither the reference nor the value is ever printed.
 */
const tokenValue = Effect.fn('token value')(function* (value: string, holder: string) {
  if (!value.startsWith('secret:')) return value
  const secrets = yield* Secrets
  return yield* secrets.resolve(value).pipe(
    Effect.map(Redacted.value),
    Effect.mapError(cause =>
      cliErrors.failure(
        `the token behind ${holder} cannot be read: ${cause.message}`,
        'Store that value again (a secret store holds the variable the alias names), or pass a token from its server.tokens in the variable --token-env names.',
        'not_found',
      ),
    ),
  )
})

/**
 * The token `notre tui --url` authenticates with (QA remote #2): the variable `--token-env` names when it is set, else the
 * pairing whose address this is, else this installation's own first `server.tokens` entry. A server `notre servers add`
 * paired therefore needs no exported variable at all, and a home with no token for that address says how to pair it
 * instead of connecting with nothing.
 */
const remoteToken = (options: { readonly url: string; readonly tokenEnv: string; readonly envToken: string | undefined }) =>
  withCliRuntime(({ runtime }) =>
    Effect.gen(function* () {
      if (options.envToken !== undefined && options.envToken !== '') return yield* tokenValue(options.envToken, `$${options.tokenEnv}`)
      const paired = (yield* serversOf(runtime.config)).find(entry => sameAddress(entry.url, options.url))
      if (paired !== undefined) return yield* tokenValue(paired.token, `the pairing for ${paired.name}`)
      const own = runtime.config.server.tokens[0]
      if (own !== undefined) return yield* tokenValue(own.token, 'server.tokens')
      return yield* cliErrors.failure(
        `${options.url} needs a token: this installation has no pairing for that address`,
        `Pair it with \`notre servers add <name> ${options.url} --code <code>\` (\`notre web login\` on that server prints the code), then run \`notre tui --url ${options.url}\` again; or put a token from its server.tokens in $${options.tokenEnv}.`,
        'invalid_value',
      )
    }),
  )

const Tagged = Schema.Struct({ _tag: Schema.String })

/** What a person reads instead of a rejection: a refused credential and an absent server are different next steps. */
const reasonOf = (error: unknown) => {
  const decoded = Schema.decodeUnknownOption(Tagged)(error)
  if (Option.isSome(decoded) && decoded.value._tag === 'Unauthenticated')
    return {
      message: 'refused the token this command sent',
      hint: 'Pair it again with a fresh link: run `notre web login` on that server, then `notre servers add <name> <url> --code <code>` here.',
    }
  const detail = error instanceof Error ? error.message : String(error)
  return {
    message: `did not answer: ${detail}`,
    hint: 'Check that `notre serve` runs there and that its server.expose lists @ui; `notre doctor --remote-url <url>` says what answers.',
  }
}

/** A connection the TUI cannot open, in the command's own words: never a rejection rendered as a stack trace. */
const connectFailure = (url: string) => (error: unknown) => {
  const reason = reasonOf(error)
  return cliErrors.failure(`${url} ${reason.message}`, reason.hint.replace('<url>', url), 'server_unreachable')
}

/**
 * Boots this installation's runtime for a TUI that is already drawing (`runLocalTui`): hands `ready` the kernel's
 * connection once it is up, then holds the runtime open until the caller's fiber is interrupted, which is when the loop
 * leaves.
 */
export const inProcessConnection = (options: { readonly ready: (connection: Connection) => Effect.Effect<unknown> }) =>
  withCliRuntime(({ kernel, runtime, project }) => {
    const participant = runtime.config.participant
    return Effect.andThen(options.ready(kernelConnection({ kernel, participant, invocation: () => localInvocation({ participant, project }) })), Effect.never)
  }, longLived)

/**
 * `notre tui`: the full-screen terminal UI. Locally it reuses this command's booted kernel (no second runtime); with
 * `--url` it drives a `notre serve` over the transport, with the token a pairing stored (or the one `--token-env` names).
 */
export const tui = Effect.fn('cli tui')(function* (options: TuiOptions) {
  // The full-screen client names itself: `notre` alone would be one word among every other process.
  titleProcess('notre tui')
  const argv = [
    ...(options.url === undefined ? [] : ['--url', options.url]),
    ...(options.tokenEnv === undefined ? [] : ['--token-env', options.tokenEnv]),
    ...(options.color === undefined ? [] : ['--color', options.color]),
    ...(options.mouse === undefined ? [] : [options.mouse ? '--mouse' : '--no-mouse']),
    ...(options.hot === true ? ['--hot'] : []),
  ]
  const tokenEnv = options.tokenEnv ?? 'NOTRECODE_TOKEN'
  const env = yield* environment(tokenEnv)
  // A pairing's token is a credential: it is resolved here (never printed) before the parser reads the variable, so
  // `--url` against a server `notre servers add` paired never asks for an exported NOTRECODE_TOKEN.
  const token = options.url === undefined ? undefined : yield* remoteToken({ url: options.url, tokenEnv, envToken: env[tokenEnv] })
  const parsed = parseArguments(argv, token === undefined ? env : { ...env, [tokenEnv]: token })
  if (parsed._tag === 'Help') return yield* (yield* Output).line(usage)
  if (parsed._tag === 'Invalid') return yield* cliErrors.failure(parsed.message, 'Run `notre tui --help` for the flags.', 'invalid_value')
  const settings = parsed.options
  const section = yield* tuiSection
  const mouse = mouseEnabled({ flag: settings.mouse, setting: section?.mouse, env })
  const statusItems = section?.statusItems ?? []
  const url = settings.url
  // `--hot` swaps this process's screen modules: a remote server's screens are its build, so the pair cannot mean
  // anything, and saying so here beats a TUI that silently ignores one of the two flags.
  if (settings.hot && url !== undefined)
    return yield* cliErrors.failure(
      "--hot serves this checkout's screen modules, so it cannot drive a server with --url",
      'Drop --url to swap the local screens, or drop --hot to drive that server as it is built.',
      'invalid_value',
    )
  if (url !== undefined) {
    const sdk = yield* Effect.promise(() => import('@notrecode/sdk/client'))
    const client = yield* Effect.tryPromise({
      try: () => sdk.connect(url, { token: settings.token ?? '', client: { kind: 'tui', name: 'notre tui' } }),
      catch: connectFailure(url),
    })
    return yield* runTui({ connection: client.effect, color: settings.color, mouse, statusItems, input: processInput, editor: processEditor(env) }).pipe(
      Effect.ensuring(client.effect.close),
      Effect.provide(rawTerminal),
    )
  }
  return yield* withCliRuntime(({ kernel, runtime, project }) => {
    const participant = runtime.config.participant
    const connection = kernelConnection({ kernel, participant, invocation: () => localInvocation({ participant, project }) })
    const base = { connection, color: settings.color, mouse, statusItems, input: processInput, editor: processEditor(env) }
    const run = (hot: Stream.Stream<HotCandidate> | undefined) => runTui(hot === undefined ? base : { ...base, hot }).pipe(Effect.provide(rawTerminal))
    // The Vite server and its watcher live as long as the TUI: `hotSource` is scoped, so the swap loop wraps it.
    if (settings.hot !== true) return run(undefined)
    return Effect.scoped(
      Effect.gen(function* () {
        const hot = yield* hotSource().pipe(Effect.mapError(cliErrors.renderError))
        return yield* run(hot)
      }),
    )
  }, longLived)
})
