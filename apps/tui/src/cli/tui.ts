import { Host } from '@notrecode/host'
import { cliHost, defineCliCommand } from '@notrecode/cli-plugin'
import { Effect, Ref, Schema, Terminal } from 'effect'
import { rawTerminal } from '../raw-terminal.ts'

/**
 * `notre tui` is this package's command: the terminal UI's own manifest declares it as a `cli` row
 * (`apps/tui/package.json` `notrecode.cli`), so the app that draws the screen owns the command that opens it, and the CLI
 * carries only the generated row. What only the CLI can do — boot this installation, say whose server one `--url` address
 * is, resolve the token of one server, find the shared-server slot — comes through `CliHost`
 * (`packages/cli-plugin/src/cli-host.ts`).
 *
 * This module is the row and the frame: it paints what the last session left, and only then loads the client that runs the
 * loop (`./thin-tui.ts`, `./in-process.ts`). Those reach the TUI's runtime, its kernel connection and its hot source, so a
 * static edge to either of them is what a person waits for before reading the app.
 */

export interface TuiOptions {
  readonly url: string | undefined
  readonly tokenEnv: string | undefined
  readonly color: string | undefined
  /** `--mouse` / `--no-mouse`; undefined reads `tui.mouse` (default on). */
  readonly mouse: boolean | undefined
  /** `--hot`: serve this checkout's screen modules through Vite, so a save swaps into the running TUI. */
  readonly hot: boolean | undefined
}

/**
 * `notre tui`, thin when a shared server may serve this project and in-process otherwise: the same fallback the REPL has.
 * Without `--url`, `runLocalTui` starts the loop at once and attaches or boots behind it; with `--url`, `runThinTui`
 * answers `false` for a plain `notre serve` and the `--url` client runs. Every other failure is a hint, never a silent
 * boot of a second runtime.
 *
 * The frame a previous session left is painted first (`first-paint`: one file read, one paint, none of the TUI's index),
 * so a person reads the app while the attach or the boot runs. A refused `--url`, a thin client that cannot connect or a
 * boot that fails then hands the shell its screen back before the hint prints.
 */
export const tuiCommand = Effect.fn('tui command')(function* (options: TuiOptions) {
  const argv = [
    ...(options.url === undefined ? [] : ['--url', options.url]),
    ...(options.tokenEnv === undefined ? [] : ['--token-env', options.tokenEnv]),
    ...(options.color === undefined ? [] : ['--color', options.color]),
    ...(options.mouse === undefined ? [] : [options.mouse ? '--mouse' : '--no-mouse']),
  ]
  const env = yield* Effect.flatMap(Host, host => host.env)
  const painted = yield* Effect.flatMap(
    Effect.promise(() => import('../first-paint.ts')),
    module =>
      module.firstPaint({ argv, env }).pipe(
        Effect.provide(rawTerminal),
        Effect.map(frame => (frame === false ? false : { mouse: frame.mouse, exit: module.Paint.exit })),
      ),
  )
  // Once the loop runs it leaves the alternate screen itself; leaving it twice would move the cursor back over the hint.
  const loopOwnsScreen = yield* Ref.make(false)
  const url = options.url
  const rest = Effect.gen(function* () {
    // A credential travels only to this installation's own server or one `notre servers add` paired: the host answers which
    // an address is, and refuses any other with the one message that pairs it — before either path below calls it.
    if (url !== undefined) yield* Effect.flatMap(cliHost, host => host.serverAddress({ url }))
    const thinModule = yield* Effect.promise(() => import('./thin-tui.ts'))
    const inProcess = yield* Effect.promise(() => import('./in-process.ts'))
    // `--hot` serves this checkout's modules, which a shared server's connection cannot do: it runs in-process. Without
    // `--url` the loop starts before the shared server or the kernel answers (`runLocalTui`).
    const thin =
      options.hot === true
        ? false
        : url === undefined
          ? yield* thinModule.runLocalTui({ ...options, onLoop: Ref.set(loopOwnsScreen, true), inProcess: inProcess.inProcessConnection })
          : yield* thinModule.runThinTui({ ...options, url })
    if (thin) return
    return yield* inProcess.inProcessTui(options)
  })
  if (painted === false) return yield* rest
  const exit = painted.exit({ mouse: painted.mouse })
  return yield* rest.pipe(
    Effect.onError(() =>
      Effect.gen(function* () {
        if (yield* Ref.get(loopOwnsScreen)) return
        const terminal = yield* Terminal.Terminal
        yield* terminal.display(exit)
      }).pipe(Effect.provide(rawTerminal), Effect.ignore),
    ),
  )
})

const tuiColors = ['auto', 'truecolor', '256', '16', 'none'] as const

/**
 * The command a plugin manifest's `cli` row serves (`notre tui`): the same flags the hand-written command took, declared
 * as data here so the CLI's help, completions and typo guard are generated from this row, and the module stays a lazy
 * chunk the CLI loads only when a person opens the TUI.
 */
export const tui = defineCliCommand({
  args: Schema.Struct({}),
  flags: Schema.Struct({
    url: Schema.optionalKey(
      Schema.String.annotate({
        description:
          "Drive a server started with `notre serve` instead of this installation: this machine's own, or one paired with `notre servers add`, which supplies its token. Any other address is refused before it is called.",
      }),
    ),
    tokenEnv: Schema.optionalKey(Schema.String.annotate({ description: 'The environment variable holding the server token (default NOTRECODE_TOKEN).' })),
    color: Schema.optionalKey(Schema.Literals(tuiColors).annotate({ description: 'Color depth; auto reads NO_COLOR, COLORTERM and TERM.' })),
    mouse: Schema.optionalKey(
      Schema.Boolean.annotate({
        description: 'Clicks and wheel scrolling (default: the tui.mouse setting, on); --no-mouse leaves plain drag to select text.',
      }),
    ),
    hot: Schema.optionalKey(
      Schema.Boolean.annotate({
        description: "Serve this checkout's screen modules through Vite: saving one swaps it into the running TUI and keeps its state (development only).",
      }),
    ),
  }),
  /**
   * The TUI boots this installation itself, after its first frame (`CliHost.withRuntime`): a profile booted before the
   * command ran would be a second one, and the screen would wait for it before drawing.
   */
  prepare: () => Effect.succeed({ boot: 'none' as const, value: undefined }),
  run: ({ flags }) =>
    tuiCommand({
      url: flags.url,
      tokenEnv: flags.tokenEnv,
      color: flags.color,
      mouse: flags.mouse,
      hot: flags.hot,
    }),
})
