import { Host } from '@notrecode/host'
import { browserCommand } from '@notrecode/host/browser-command'
import { Config, Effect, Option, Stdio } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

/**
 * Opening a URL in the person's own browser: `notre serve --open` and the web UI's setup page (`notre setup --web`) both do
 * it from this one seam. A command is a script, so the rule stays "open a tab from a terminal, never from a script"
 * (`NOTRECODE_OPEN=0|1` decides) — except for a flag the person typed (`asked`), which is the request itself.
 */

/** Whether this run opens a tab: `asked` (a flag the person typed) unless `NOTRECODE_OPEN` says no, else the terminal rule. */
const wanted = (options: { readonly asked: boolean; readonly setting: string | undefined; readonly terminal: boolean; readonly ci: boolean }) => {
  const off = options.setting === '0' || options.setting === 'false'
  if (off) return false
  if (options.asked) return true
  return options.setting === undefined ? options.terminal && !options.ci : true
}

/** Opens `url` in the default browser; `false` when nothing was opened (not a terminal, `NOTRECODE_OPEN=0`, no opener, a failure). */
const open = Effect.fn('browser open')(function* (options: { readonly url: string; readonly asked?: boolean }) {
  const setting = Option.getOrUndefined(yield* Config.option(Config.String('NOTRECODE_OPEN')))
  const browser = Option.getOrUndefined(yield* Config.option(Config.String('BROWSER')))
  const ci = Option.isSome(yield* Config.option(Config.String('CI')))
  const terminal = yield* (yield* Stdio.Stdio).stdoutIsTerminal
  const spelled = browserCommand({ url: options.url, platform: (yield* Host).platform, browser })
  if (!wanted({ asked: options.asked === true, setting, terminal, ci }) || spelled === undefined) return false
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const code = yield* Effect.scoped(
    Effect.flatMap(
      spawner.spawn(ChildProcess.make(spelled.command, spelled.args, { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' })),
      handle => handle.exitCode,
    ),
  ).pipe(Effect.option)

  return Option.isSome(code) && code.value === 0
})

/** What opens a URL, injected so a test never opens the machine's browser (`notre serve --open`). */
export type BrowserOpener = typeof open

export const browserOpen = { open, wanted }
