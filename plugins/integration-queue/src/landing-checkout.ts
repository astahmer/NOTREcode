import { ToCompletion } from '@notrecode/kernel/command-to-completion'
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

/**
 * Made once, when the consumer starts: main is compared with the commit the checkout had then, the code this process runs.
 * Compared with the checkout's commit now, a checkout somebody moved by hand read as up to date, and the consumer kept
 * its old code (2026-12-23, the first landing with files left for after its push).
 */
export const makeConsumerCheckout = Effect.fn('consumer checkout')(function* (input: { readonly checkout: string }) {
  const git = (argv: ReadonlyArray<string>) => capture('git', ['-C', input.checkout, ...argv])
  const jj = (argv: ReadonlyArray<string>) => capture('jj', ['-R', input.checkout, ...argv])
  // A jj workspace's commit is @- (its @ is the empty working-copy commit); a plain git checkout's is HEAD.
  const isJj = Effect.map(jj(['--ignore-working-copy', 'root']), ran => ran.ok)
  const head = Effect.gen(function* () {
    const ran = (yield* isJj) ? yield* jj(['--ignore-working-copy', 'log', '--no-graph', '-r', '@-', '-T', 'commit_id']) : yield* git(['rev-parse', 'HEAD'])

    return ran.ok ? lastLine(ran.output) : ''
  })

  let running = yield* head
  let runs: Option.Option<{ readonly at: string; readonly paths: ReadonlyArray<string> }> = Option.none()
  /**
   * What the consumer runs, as the checkout's `tooling/land-queue/consumer-runs.ts` lists it; none when it cannot say. A
   * checkout moved by hand lists its own commit's files. That still finds a change: a file only the older list has left
   * it because a file in both lists stopped importing it.
   */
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
    // A fetch writes refs through a lock file: killed mid-write it leaves `packed-refs.lock` behind, which blocks every
    // write in this repository (`ToCompletion` keeps it running when the caller that asked for it goes away).
    const fetched = yield* ToCompletion.run(git(['fetch', '-q', 'origin', 'main']))
    const changed = fetched.ok ? yield* git(['diff', '--name-only', move.from, move.to]) : fetched
    const listed = yield* runsAt(move.from)
    if (!changed.ok || Option.isNone(listed)) return true
    const touches = (path: string) => listed.value.some(run => (run.endsWith('/') ? path.startsWith(run) : path === run))

    return changed.output.split('\n').some(touches)
  })

  /** Where the checkout would move: main@origin, when it differs from the commit this process runs in a file it runs. */
  const behind = Effect.gen(function* () {
    if (running === '') running = yield* head
    const remote = yield* git(['ls-remote', '--exit-code', 'origin', 'refs/heads/main'])
    const to = remote.ok ? (lastLine(remote.output).split('\t')[0] ?? '') : ''
    if (running === '' || to === '' || running === to) return Option.none<CheckoutMove>()
    if (!(yield* runsChanged({ from: running, to }))) return Option.none<CheckoutMove>()

    return Option.some({ from: running, to })
  })

  /**
   * Moves the checkout to `move.to` and reinstalls when the lockfile changed. Only a fast-forward of a clean checkout:
   * anything else is left as it is, with the reason. A failed install moves it back, so old code never runs on new deps.
   */
  const moveTo = Effect.fnUntraced(function* (move: CheckoutMove) {
    const viaJj = yield* isJj
    const fetched = yield* ToCompletion.run(viaJj ? jj(['git', 'fetch', '--remote', 'origin', '--branch', 'main']) : git(['fetch', '-q', 'origin', 'main']))
    if (!fetched.ok) return Option.some(`fetch failed: ${lastLine(fetched.output)}`)
    const here = yield* head
    if (!(yield* git(['merge-base', '--is-ancestor', here, move.to])).ok) return Option.some(`${here.slice(0, 12)} is not on main: left as it is`)
    const clean = viaJj
      ? lastLine((yield* jj(['log', '--no-graph', '-r', '@', '-T', 'empty'])).output) === 'true'
      : (yield* git(['status', '--porcelain', '--untracked-files=no'])).output === ''
    if (!clean) return Option.some('its working copy has changes: left as it is')
    const checkoutAt = (sha: string) => (viaJj ? jj(['rebase', '-r', '@', '-d', sha]) : git(['checkout', '-q', '--detach', sha]))
    const moved = yield* ToCompletion.run(checkoutAt(move.to))
    if (!moved.ok) return Option.some(`move failed: ${lastLine(moved.output)}`)
    const sameLockfile = (yield* git(['diff', '--quiet', move.from, move.to, '--', 'pnpm-lock.yaml'])).ok
    const installed = sameLockfile ? Option.none() : Option.some(yield* capture('pnpm', ['-C', input.checkout, 'install', '--frozen-lockfile']))
    if (Option.isNone(installed) || installed.value.ok) {
      // A consumer whose successor did not live keeps running: it hands over again when main moves again, not every minute.
      running = move.to
      return Option.none<string>()
    }
    // Moving back writes the working copy: `ToCompletion` keeps it going when the caller that asked for it goes away.
    yield* ToCompletion.run(checkoutAt(here))

    return Option.some(`pnpm install failed, moved back: ${lastLine(installed.value.output)}`)
  })

  return { behind, moveTo }
})

/**
 * Starts `$LANDQ_LAUNCHER run` (landq.sh exports it) detached. Through `capture` the spawner ended the launch's process
 * group as its scope closed, nohup'ed consumer included (nohup ignores only SIGHUP): a fresh consumer died unstarted.
 */
export const launchConsumer = (input: { readonly directory: string }) =>
  backgroundHook({ fleet: input.directory, command: 'bash "$LANDQ_LAUNCHER" run', logName: 'consumer.log' })
