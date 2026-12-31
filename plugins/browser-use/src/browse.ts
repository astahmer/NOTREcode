import { Duration, Effect, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { ChromeRefused } from './contracts.ts'
import { browseVersion } from './version.ts'

/**
 * Every Browse tool this plugin runs. `execute`, `eval`, `webmcp`, `settings`, `network`, `console`, `upload` and the
 * others are absent on purpose: with one of them a caller could run any code in a page the person is signed in to.
 */
export const browseTools = ['tabs', 'navigate', 'snapshot', 'click', 'fill', 'select', 'press', 'scroll', 'wait_for', 'screenshot', 'handoff'] as const
export type BrowseTool = (typeof browseTools)[number]

/**
 * What Browse says when a tab is no longer there: on the next call, and in the middle of one that runs. Anchored: a
 * page's own words come later in a message, never first.
 */
const goneBefore = /^(?:`[a-z0-9-]+`|Tab \d+) is gone \((.*?)\)/u
const takenDuring = /^The person (dismissed the browser's debugging bar|took tab \d+ back)/u

/** How a tab ended: by the person (`why` in words for them), or by Browse or Chrome on their own. */
export type Gone = { readonly byPerson: true; readonly why: string } | { readonly byPerson: false; readonly why: string }

export const goneOf = (said: string): Gone | undefined => {
  const why = takenDuring.exec(said)?.[1] ?? goneBefore.exec(said)?.[1]
  if (why === undefined) return undefined
  if (why.includes('debugging bar')) return { byPerson: true, why: 'you pressed Cancel in Chrome' }
  if (why.includes('closed in the browser')) return { byPerson: true, why: 'its tab was closed in Chrome' }
  if (/^took tab|the person took it back|given back to the person/u.test(why)) return { byPerson: true, why: 'you took its tab back' }

  return { byPerson: false, why }
}

/** While nothing of Browse runs (right after its install, or with Chrome closed) it prints `relay.running: false` alone. */
const BrowseStatus = Schema.fromJsonString(
  Schema.Struct({
    connected: Schema.optionalKey(Schema.Boolean),
    relay: Schema.NullOr(Schema.Struct({ running: Schema.optionalKey(Schema.Boolean), version: Schema.optionalKey(Schema.String) })),
    extension: Schema.optionalKey(Schema.NullOr(Schema.Struct({ version: Schema.optionalKey(Schema.NullOr(Schema.String)) }))),
  }),
)

const failed = (said: string) =>
  new ChromeRefused({
    code: 'browser-failed',
    message: said === '' ? 'Browse gave no reason.' : said.slice(0, 600),
    hint: 'Read the page again with `chrome.read`, then retry once. Refs change when the page does.',
  })

const install = `Run \`npm install -g @opencode/browse@${browseVersion}\` on the computer Chrome runs on.`

const missing = { installed: false, connected: false, extension: null }

/** The Browse command, one short process per call. */
export const makeBrowse = (options: { readonly command: string; readonly spawner: ChildProcessSpawner.ChildProcessSpawner['Service'] }) => {
  const run = Effect.fn('browse run')(function* (args: ReadonlyArray<string>, within: Duration.Input) {
    const finished = yield* Effect.gen(function* () {
      const child = yield* options.spawner.spawn(
        // It never replaces itself: an update is a new version to try, not something that happens between two clicks.
        ChildProcess.make(options.command, args, {
          extendEnv: true,
          env: { OPENCODE_BROWSER_AUTO_UPDATE: 'off' },
          stdin: 'ignore',
          forceKillAfter: '2 seconds',
        }),
      )
      return yield* Effect.all(
        { exitCode: child.exitCode, out: Stream.mkString(Stream.decodeText(child.stdout)), err: Stream.mkString(Stream.decodeText(child.stderr)) },
        { concurrency: 'unbounded' },
      )
    }).pipe(
      Effect.scoped,
      Effect.catchTag('PlatformError', () =>
        Effect.fail(new ChromeRefused({ code: 'not-ready', message: 'OpenCode Browse could not be started.', hint: install })),
      ),
      Effect.timeoutOrElse({ duration: within, orElse: () => Effect.fail(failed('Browse did not answer in time.')) }),
    )

    return { ok: Number(finished.exitCode) === 0, said: (finished.out.trim() === '' ? finished.err : finished.out).trim() }
  })

  /** Runs one tool. A refusal of Browse is `ok: false` with its words; a tab that is gone is told apart. */
  const tool = (name: BrowseTool, input: Schema.JsonObject, more: { readonly within?: Duration.Input; readonly output?: string } = {}) =>
    Effect.map(
      run([name, '--json', JSON.stringify(input), ...(more.output === undefined ? [] : ['--output', more.output])], more.within ?? '45 seconds'),
      answer => ({ ...answer, gone: answer.ok ? undefined : goneOf(answer.said) }),
    )

  /** What still stands between an agent and Chrome, as the one next step, or `null`. */
  const readiness = Effect.gen(function* () {
    const version = yield* run(['version'], '10 seconds')
    if (!version.ok || version.said !== browseVersion)
      return { next: `Browse ${version.said.slice(0, 40)} is installed, and this plugin was tried with ${browseVersion}. ${install}`, ...missing }
    const answer = yield* run(['status', '--json'], '20 seconds')
    const status = yield* Schema.decodeUnknownEffect(BrowseStatus)(answer.said).pipe(
      Effect.mapError(() => failed('`browse status` answered something unknown.')),
    )

    // Chrome updates the extension by itself, so its version is shown and not pinned; Browse refuses one it cannot speak with.
    const found = { installed: true, connected: false, extension: status.extension?.version ?? null }
    const stopped = status.relay?.running === false
    if (!stopped && status.relay?.version !== browseVersion)
      return { next: 'Another version of Browse still runs in the background. Run `browse restart`.', ...found }
    if (stopped || status.connected !== true)
      return {
        next: 'Chrome is not connected. Open Chrome (install it first when this computer has none), then run `browse install --agent none` and follow its two steps: add the extension, and pair it.',
        ...found,
      }
    return { next: null, ...found, connected: true }
  }).pipe(
    Effect.catchIf(
      error => error.code === 'not-ready',
      error => Effect.succeed({ next: `${error.message} ${error.hint}`, ...missing }),
    ),
  )

  return { tool, readiness, failed }
}
export type Browse = ReturnType<typeof makeBrowse>
