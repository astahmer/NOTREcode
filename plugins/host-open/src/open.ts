import { browserCommand } from '@notrecode/host/browser-command'
import { ChildProcess, type ChildProcessSpawner } from 'effect/process'
import { Duration, Effect, Option } from 'effect'
import type { EditorDefinition } from './editors.ts'
import type { FoundEditor } from './detect.ts'
import { OpenRefused } from './contracts.ts'

/**
 * Starting one editor, or the default browser: the argument shapes of the three launch styles (t3code's `resolveEditorCommand`, ported) and a
 * detached spawn. A GUI editor's command either exits quickly (VS Code's `code -g`) or holds the terminal until its window
 * closes (JetBrains' launchers), so a command still running after `launchTimeoutMillis` is a success, and only a non-zero
 * exit is a failure.
 */

/** How one editor is told which file to open, and where. A folder target carries no position. */
const launchArgs = (options: { readonly editor: EditorDefinition; readonly target: string; readonly line?: number | undefined }): ReadonlyArray<string> => {
  const { editor, target, line } = options
  if (editor.kind === 'file-manager') return [target]
  const base = editor.baseArgs ?? []
  if (line === undefined) return [...base, target]
  switch (editor.launchStyle) {
    case 'goto':
      return [...base, '-g', `${target}:${line}`]
    case 'direct-path':
      return [...base, `${target}:${line}`]
    case 'line-column':
      return [...base, '--line', String(line), target]
  }
}

const refused = (message: string, hint: string) => new OpenRefused({ reason: 'launch-failed', message, hint })

/**
 * Spawns a program detached with its output ignored, then waits at most `timeoutMillis` for it to exit: a zero exit is
 * done, a non-zero one is a refusal naming the program, and a command still running (a JetBrains launcher holding the
 * window) is a success. The child is unrefed so it outlives this scope and the server that started it.
 */
const launch = (options: {
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner['Service']
  readonly program: string
  readonly args: ReadonlyArray<string>
  readonly timeoutMillis: number
  /** What to do when the program does not start, and when it exits with a failure. */
  readonly hints: { readonly start: string; readonly exit: string }
}): Effect.Effect<void, OpenRefused> => {
  const { program } = options
  const failed = (detail: string) => refused(`${program} could not start: ${detail}`, options.hints.start)
  return Effect.scoped(
    Effect.gen(function* () {
      const command = ChildProcess.make(program, options.args, {
        detached: true,
        stdin: 'ignore',
        stdout: 'ignore',
        stderr: 'ignore',
      })
      const handle = yield* options.spawner.spawn(command).pipe(Effect.mapError(error => failed(error.message)))
      yield* handle.unref.pipe(Effect.mapError(error => failed(error.message)))
      const exit = yield* handle.exitCode.pipe(
        Effect.timeoutOption(Duration.millis(options.timeoutMillis)),
        Effect.mapError(error => failed(error.message)),
      )
      if (Option.isNone(exit)) return
      if (exit.value !== 0) return yield* refused(`${program} exited with ${exit.value}`, options.hints.exit)
    }),
  )
}

export const launchEditor = (options: {
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner['Service']
  readonly editor: EditorDefinition
  readonly found: FoundEditor
  readonly target: string
  readonly line?: number | undefined
  readonly timeoutMillis: number
}): Effect.Effect<void, OpenRefused> =>
  launch({
    spawner: options.spawner,
    program: options.found.command,
    args: launchArgs(options),
    timeoutMillis: options.timeoutMillis,
    hints: {
      start: 'Check that the editor still starts from a terminal on this machine (`notre host editors` lists what was found), then try again.',
      exit: 'Open the folder yourself; the message names the program that failed.',
    },
  })

/** An http(s) address as the URL parser writes it (a space or a quote encoded), or undefined for anything else. */
const webAddressOf = (raw: string): string | undefined => {
  const url = URL.canParse(raw) ? new URL(raw) : undefined
  return url !== undefined && /^https?:$/u.test(url.protocol) ? url.href : undefined
}

/** Opens `url` in the machine's default browser (`browserCommand`) and answers the address it was given. */
export const launchBrowser = Effect.fn('browser launch')(function* (options: {
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner['Service']
  readonly url: string
  readonly platform: string
  readonly browser: string | undefined
  readonly timeoutMillis: number
}) {
  const url = webAddressOf(options.url)
  if (url === undefined)
    return yield* new OpenRefused({
      reason: 'not-a-web-address',
      message: 'The address is not an http or https one',
      hint: 'Give a whole address, like https://example.com.',
    })
  const command = browserCommand({ url, platform: options.platform, browser: options.browser })
  if (command === undefined)
    return yield* refused('BROWSER=none keeps this server from opening a browser', 'Unset BROWSER where notrecode starts, then restart it.')
  const hint = 'Choose a default browser in the system settings of this machine, or open the address yourself.'
  yield* launch({
    spawner: options.spawner,
    program: command.command,
    args: command.args,
    timeoutMillis: options.timeoutMillis,
    hints: { start: hint, exit: hint },
  })

  return url
})
