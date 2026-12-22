import { Effect, Option } from 'effect'
import { backgroundHook } from './landing-detach.ts'
import { capture } from './landing-host-steps.ts'

/**
 * The consumer's own checkout (the tree `landq.sh run` starts node from) against main@origin. The landers are kept on
 * main's land-git.sh by the auto-deploy; this keeps the consumer on main's code the same way, so a fix to the queue is
 * live after the next batch instead of after someone restarts the consumer by hand.
 */
export interface CheckoutMove {
  readonly from: string
  readonly to: string
}

const lastLine = (text: string) => text.trim().split('\n').at(-1) ?? ''

export const makeConsumerCheckout = (input: { readonly checkout: string }) => {
  const git = (argv: ReadonlyArray<string>) => capture('git', ['-C', input.checkout, ...argv])
  const jj = (argv: ReadonlyArray<string>) => capture('jj', ['-R', input.checkout, ...argv])
  // A jj workspace's commit is @- (its @ is the empty working-copy commit); a plain git checkout's is HEAD.
  const isJj = Effect.map(jj(['--ignore-working-copy', 'root']), ran => ran.ok)
  const head = Effect.gen(function* () {
    const ran = (yield* isJj) ? yield* jj(['--ignore-working-copy', 'log', '--no-graph', '-r', '@-', '-T', 'commit_id']) : yield* git(['rev-parse', 'HEAD'])

    return ran.ok ? lastLine(ran.output) : ''
  })

  let runs: Option.Option<{ readonly at: string; readonly paths: ReadonlyArray<string> }> = Option.none()
  /** What the consumer runs at `at`, as `tooling/land-queue/consumer-runs.ts` there lists it; none when it cannot say. */
  const runsAt = Effect.fnUntraced(function* (at: string) {
    if (Option.isSome(runs) && runs.value.at === at) return Option.some(runs.value.paths)
    const listed = yield* capture('node', [`${input.checkout}/tooling/land-queue/consumer-runs.ts`])
    const paths = listed.output.split('\n').filter(line => line !== '')
    if (!listed.ok || paths.length === 0) return Option.none<ReadonlyArray<string>>()
    runs = Option.some({ at, paths })

    return Option.some(paths)
  })

  /**
   * Whether main changed a file the consumer runs. Main moves with every land: draining for any of them idled one lane for
   * the whole of the other's gate after each land (2026-12-21, lane 1 after 2878). Any doubt counts as a change.
   */
  const runsChanged = Effect.fnUntraced(function* (move: CheckoutMove) {
    const fetched = yield* git(['fetch', '-q', 'origin', 'main'])
    const changed = fetched.ok ? yield* git(['diff', '--name-only', move.from, move.to]) : fetched
    const listed = yield* runsAt(move.from)
    if (!changed.ok || Option.isNone(listed)) return true
    const touches = (path: string) => listed.value.some(run => (run.endsWith('/') ? path.startsWith(run) : path === run))

    return changed.output.split('\n').some(touches)
  })

  /** Where the checkout would move: main@origin, when it differs from the checkout's commit in a file the consumer runs. */
  const behind = Effect.gen(function* () {
    const from = yield* head
    const remote = yield* git(['ls-remote', '--exit-code', 'origin', 'refs/heads/main'])
    const to = remote.ok ? (lastLine(remote.output).split('\t')[0] ?? '') : ''
    if (from === '' || to === '' || from === to) return Option.none<CheckoutMove>()
    if (!(yield* runsChanged({ from, to }))) return Option.none<CheckoutMove>()

    return Option.some({ from, to })
  })

  /**
   * Moves the checkout to `move.to` and reinstalls when the lockfile changed. Only a fast-forward of a clean checkout:
   * anything else is left as it is, with the reason. A failed install moves it back, so old code never runs on new deps.
   */
  const moveTo = Effect.fnUntraced(function* (move: CheckoutMove) {
    const viaJj = yield* isJj
    const fetched = viaJj ? yield* jj(['git', 'fetch', '--remote', 'origin', '--branch', 'main']) : yield* git(['fetch', '-q', 'origin', 'main'])
    if (!fetched.ok) return Option.some(`fetch failed: ${lastLine(fetched.output)}`)
    if (!(yield* git(['merge-base', '--is-ancestor', move.from, move.to])).ok) return Option.some(`${move.from.slice(0, 12)} is not on main: left as it is`)
    const clean = viaJj
      ? lastLine((yield* jj(['log', '--no-graph', '-r', '@', '-T', 'empty'])).output) === 'true'
      : (yield* git(['status', '--porcelain', '--untracked-files=no'])).output === ''
    if (!clean) return Option.some('its working copy has changes: left as it is')
    const checkoutAt = (sha: string) => (viaJj ? jj(['rebase', '-r', '@', '-d', sha]) : git(['checkout', '-q', '--detach', sha]))
    const moved = yield* checkoutAt(move.to)
    if (!moved.ok) return Option.some(`move failed: ${lastLine(moved.output)}`)
    if ((yield* git(['diff', '--quiet', move.from, move.to, '--', 'pnpm-lock.yaml'])).ok) return Option.none<string>()
    const installed = yield* capture('pnpm', ['-C', input.checkout, 'install', '--frozen-lockfile'])
    if (installed.ok) return Option.none<string>()
    yield* checkoutAt(move.from)

    return Option.some(`pnpm install failed, moved back: ${lastLine(installed.output)}`)
  })

  return { behind, moveTo }
}

/**
 * Starts `$LANDQ_LAUNCHER run` (landq.sh exports it) detached. Through `capture` the spawner ended the launch's process
 * group as its scope closed, nohup'ed consumer included (nohup ignores only SIGHUP): a fresh consumer died unstarted.
 */
export const launchConsumer = (input: { readonly directory: string }) =>
  backgroundHook({ fleet: input.directory, command: 'bash "$LANDQ_LAUNCHER" run', logName: 'consumer.log' })
