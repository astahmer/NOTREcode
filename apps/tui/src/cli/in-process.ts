import { Host, titleProcess } from '@notrecode/host'
import { cliHost, failure, Output, projectPath } from '@notrecode/cli-plugin'
import type { Connection } from '@notrecode/sdk/client'
import { Config, Effect, Option, Redacted, Schema, Stream } from 'effect'
import { mouseEnabled, parseArguments, usage } from '../arguments.ts'
import { processEditor } from '../editor.ts'
import type { HotCandidate } from '../hot/swap.ts'
import { hotSource } from '../hot/vite-source.ts'
import { processInput } from '../input/stdin.ts'
import { kernelConnection } from '../kernel-connection.ts'
import { rawTerminal } from '../raw-terminal.ts'
import { runTui } from '../runtime.ts'
import { tuiFileSection } from '../setting.ts'
import type { TuiOptions } from './tui.ts'

/**
 * `notre tui` in this process: the full-screen UI on this installation's own kernel, with the token of the one server
 * `--url` names when it names one. Everything here loads after the command painted its first frame — the module reaches the
 * TUI's runtime, its kernel connection and its hot source, which a person would otherwise wait for before reading the app
 * (`apps/tui/src/cli/tui.ts` imports this one dynamically).
 */

/** The environment the TUI reads: the token variable `--token-env` names, the color hints, and the editor `ctrl+g` opens. */
const environment = (tokenEnv: string) =>
  Effect.gen(function* () {
    const names = [tokenEnv, 'NO_COLOR', 'COLORTERM', 'TERM', 'VISUAL', 'EDITOR']
    const values = yield* Effect.forEach(names, name => Effect.map(Config.option(Config.String(name)), value => [name, Option.getOrUndefined(value)] as const))

    return Object.fromEntries(values)
  }).pipe(Effect.orElseSucceed((): Readonly<Record<string, string | undefined>> => ({})))

const Tagged = Schema.Struct({ _tag: Schema.String })

/** What a person reads instead of a rejection: a refused credential and an absent server are different next steps. */
const reasonOf = (error: unknown) => {
  const decoded = Schema.decodeUnknownOption(Tagged)(error)
  if (Option.isSome(decoded) && decoded.value._tag === 'Unauthenticated')
    return {
      message: 'refused the token this command sent',
      hint: 'Pair it again with a fresh link: run `notre web sign-in` on that server, then `notre servers add <name> <url> --code <code>` here.',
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
  return failure(`${url} ${reason.message}`, reason.hint.replace('<url>', url), 'server_unreachable')
}

/**
 * Boots this installation's runtime for a TUI that is already drawing (`runLocalTui`): hands `ready` the kernel's
 * connection once it is up, then holds the runtime open until the caller's fiber is interrupted, which is when the loop
 * leaves.
 */
export const inProcessConnection = Effect.fn('in-process connection')(function* (options: {
  readonly ready: (connection: Connection) => Effect.Effect<unknown>
}) {
  const host = yield* cliHost

  return yield* host.withRuntime(({ kernel, participant, invocation }) =>
    Effect.andThen(options.ready(kernelConnection({ kernel, participant, invocation })), Effect.never),
  )
})

/**
 * `notre tui` on this installation's own kernel: the full-screen UI, with the token of the one server `--url` names when it
 * names one. With `--url` it drives that `notre serve` over the transport; without it, this process's kernel answers.
 */
export const inProcessTui = Effect.fn('cli tui')(function* (options: TuiOptions) {
  const host = yield* cliHost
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
  // A pairing's token is a credential: the host resolves it (never printed) before the parser reads the variable, so
  // `--url` against a server `notre servers add` paired never asks for an exported NOTRECODE_TOKEN.
  const token = options.url === undefined ? undefined : Redacted.value(yield* host.serverToken({ url: options.url, tokenEnv, envToken: env[tokenEnv] }))
  const parsed = parseArguments(argv, token === undefined ? env : { ...env, [tokenEnv]: token })
  if (parsed._tag === 'Help') return yield* (yield* Output).line(usage)
  if (parsed._tag === 'Invalid') return yield* failure(parsed.message, 'Run `notre tui --help` for the flags.', 'invalid_value')
  const settings = parsed.options
  const file = yield* tuiFileSection(yield* (yield* Host).env)
  const mouse = mouseEnabled({ flag: settings.mouse, setting: file.mouse, env })
  const statusItems = file.statusItems
  const statusLine = file.statusLine
  const terminalTitle = file.terminalTitle
  const look = file.look
  const keymap = file.keymap
  const project = yield* projectPath.pipe(Effect.orElseSucceed(() => ''))
  const vim = file.vim ?? false
  const interfaceMode = file.interfaceMode ?? null
  const url = settings.url
  // `--hot` swaps this process's screen modules: a remote server's screens are its build, so the pair cannot mean
  // anything, and saying so here beats a TUI that silently ignores one of the two flags.
  if (settings.hot && url !== undefined)
    return yield* failure(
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
    return yield* runTui({
      connection: client.effect,
      color: settings.color,
      mouse,
      statusItems,
      statusLine,
      terminalTitle,
      look,
      keymap,
      project,
      vim,
      interfaceMode,
      input: processInput,
      editor: processEditor(env),
    }).pipe(Effect.ensuring(client.effect.close), Effect.provide(rawTerminal))
  }
  return yield* host.withRuntime(({ kernel, participant, invocation }) => {
    const connection = kernelConnection({ kernel, participant, invocation })
    const base = {
      connection,
      color: settings.color,
      mouse,
      statusItems,
      statusLine,
      terminalTitle,
      look,
      keymap,
      project,
      vim,
      interfaceMode,
      input: processInput,
      editor: processEditor(env),
    }
    const run = (hot: Stream.Stream<HotCandidate> | undefined) => runTui(hot === undefined ? base : { ...base, hot }).pipe(Effect.provide(rawTerminal))
    // The Vite server and its watcher live as long as the TUI: `hotSource` is scoped, so the swap loop wraps it.
    if (settings.hot !== true) return run(undefined)
    return Effect.scoped(
      Effect.gen(function* () {
        const hot = yield* hotSource()
        return yield* run(hot)
      }),
    )
  })
})
