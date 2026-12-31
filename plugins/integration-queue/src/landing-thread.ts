import { Duration, Effect, Option, Stream } from 'effect'
import { type IntegrationStatus, LandingPullRequestRefused, LandingQueueUnavailable, type LandingWait, LandingWriteFailed } from './contracts.ts'
import { baseOf, fleetOf, type LandingDeps, ledgerOf, waitNow } from './landing.ts'
import { run } from './checkout-git.ts'
import { gitDirOf } from './mergeability.ts'
import { checkWorkspacePullRequests } from './pull-request-check.ts'

/**
 * R5a: a thread of the fleet's own repository lands through the fleet. Its tip is pushed to `t-<thread8>` and queued in
 * the ledger `landq.sh` drains; the entry settles from the verdict the ledger records for that seq. A thread of a
 * repository with a queue of its own (`integration-queue.queues`) lands through that one the same way. Any other
 * repository keeps the local pump: a queue gates one repository and would rebase a foreign stack onto the wrong main.
 */

const openStates: ReadonlySet<string> = new Set(['queued', 'held', 'running'])

/** `git@host:o/r.git`, `ssh://git@host/o/r` and `https://host/o/r/` name one repository. */
const repoIdentity = (url: string) =>
  url
    .trim()
    .toLowerCase()
    .replace(/^[a-z+]+:\/\//u, '')
    .replace(/^[^@/]+@/u, '')
    .replace(/^([^/:]+):(?![0-9]+\/)/u, '$1/')
    .replace(/\/+$/u, '')
    .replace(/\.git$/u, '')

const originOf = (input: { readonly deps: LandingDeps; readonly repo: string }) =>
  Effect.gen(function* () {
    const gitDir = yield* gitDirOf({ spawner: input.deps.spawner, repo: input.repo })
    const ran = yield* run({ spawner: input.deps.spawner, command: 'git', args: ['--git-dir', gitDir, 'config', '--get', 'remote.origin.url'] })

    return ran.exitCode === 0 && ran.stdout.trim() !== '' ? repoIdentity(ran.stdout) : null
  }).pipe(
    Effect.withSpan('thread landing origin'),
    Effect.orElseSucceed(() => null),
  )

/**
 * The queue a thread's jj workspace lands through: the fleet's own when it has the fleet repo's origin, else the named one
 * whose repo has it, none for any other. A workspace with no readable origin cannot be a queue's repository and keeps the
 * pump; a queue's repo whose origin cannot be read refuses the threads no other queue claims, since a queue's own threads
 * never fall back to the pump.
 */
const queueFor = Effect.fn('thread landing route')(function* (input: { readonly deps: LandingDeps; readonly vcs: string; readonly path: string }) {
  const { deps } = input
  const candidates = [deps, ...(deps.queues?.values() ?? [])].flatMap(queue => (queue.fleet?.repo === undefined ? [] : [{ queue, repo: queue.fleet.repo }]))
  if (input.vcs !== 'jj' || candidates.length === 0) return Option.none<LandingDeps>()
  const threadOrigin = yield* originOf({ deps, repo: input.path })
  if (threadOrigin === null) return Option.none<LandingDeps>()
  const origins = yield* Effect.forEach(candidates, candidate => Effect.map(originOf({ deps, repo: candidate.repo }), origin => ({ ...candidate, origin })), {
    concurrency: 'unbounded',
  })
  const match = origins.find(candidate => candidate.origin === threadOrigin)
  if (match !== undefined) return Option.some(match.queue)
  const unread = origins.find(candidate => candidate.origin === null)
  if (unread !== undefined) {
    const { name } = unread.queue
    return yield* new LandingQueueUnavailable({
      message: `the ${name === undefined ? 'fleet' : name} repo ${unread.repo} has no origin to compare this thread's with, so nothing was queued`,
      hint: `Check \`git remote get-url origin\` in ${unread.repo} (\`integration-queue.${name === undefined ? 'fleet' : `queues.${name}`}.repo\`), then enqueue again.`,
    })
  }

  return Option.none<LandingDeps>()
})

const bookmarkOf = (thread: string) => `t-${thread.slice(0, 8)}`

const tipRevset = 'coalesce(@ ~ empty(), @-)'

const jjText = Effect.fn('thread landing jj')(function* (input: { readonly deps: LandingDeps; readonly path: string; readonly args: ReadonlyArray<string> }) {
  const ran = yield* run({ spawner: input.deps.spawner, command: 'jj', args: ['--no-pager', '--color=never', ...input.args], cwd: input.path }).pipe(
    Effect.mapError(
      error =>
        new LandingQueueUnavailable({
          message: `jj could not read the workspace ${input.path}: ${error.message}`,
          hint: 'Check that jj runs in the workspace, then enqueue again.',
        }),
    ),
  )
  if (ran.exitCode !== 0)
    return yield* new LandingQueueUnavailable({
      message: `\`jj ${input.args[0] ?? ''}\` failed in the workspace ${input.path}: ${ran.stderr.trim().split('\n').at(-1) ?? ''}`,
      hint: 'Check `jj log -r @-` in the workspace, then enqueue again.',
    })

  return ran.stdout.trim()
})

const readTip = Effect.fn('thread landing read tip')(function* (input: { readonly deps: LandingDeps; readonly path: string }) {
  const commit = yield* jjText({ ...input, args: ['log', '--no-graph', '-r', tipRevset, '-T', 'commit_id'] })
  if (!/^[0-9a-f]{40}$/u.test(commit))
    return yield* new LandingQueueUnavailable({
      message: `the workspace ${input.path} names no commit to land`,
      hint: 'Check `jj log -r @-` in the workspace, then enqueue again.',
    })

  return commit
})

type Tip = { readonly _tag: 'Tip'; readonly commit: string } | { readonly _tag: 'Moved'; readonly actual: string }

/**
 * The commit that lands: the workspace's last non-empty change. A pin is what a reviewer saw, compared as the pump does
 * (the working copy's commit), so a workspace that moved answers `Moved` and parks. The fleet pushes with raw git, which
 * skips what `jj git push` refuses: a conflicted commit refuses here, and an undescribed one too, except an unpinned tip,
 * which takes the entry's description like the pump gives it.
 */
const tipOf = Effect.fn('thread landing tip')(function* (input: {
  readonly deps: LandingDeps
  readonly path: string
  readonly pin: string | null
  readonly description: string
}) {
  if (input.pin !== null) {
    const actual = yield* jjText({ deps: input.deps, path: input.path, args: ['log', '--no-graph', '-r', '@', '-T', 'commit_id'] })
    if (actual !== input.pin) return { _tag: 'Moved', actual } satisfies Tip
  }
  const tip = yield* readTip(input)
  const stack = (yield* jjText({
    deps: input.deps,
    path: input.path,
    args: [
      'log',
      '--no-graph',
      '-r',
      `trunk()..${tip}`,
      '-T',
      'commit_id ++ " " ++ if(conflict, "conflict", "-") ++ " " ++ if(description, "described", "-") ++ "\\n"',
    ],
  }))
    .split('\n')
    .filter(line => line !== '')
    .map(line => line.split(' '))
    .map(([commit = '', conflict, described]) => ({ commit, conflicted: conflict === 'conflict', described: described === 'described' }))
  const conflicted = stack.find(commit => commit.conflicted)
  if (conflicted !== undefined)
    return yield* new LandingQueueUnavailable({
      message: `commit ${conflicted.commit.slice(0, 12)} has a conflict, and the fleet lands no conflicted commit, so nothing was queued`,
      hint: `Resolve it (\`jj new ${conflicted.commit.slice(0, 12)}\`, fix the files, \`jj squash\`), then enqueue again.`,
    })
  const undescribed = stack.filter(commit => !commit.described)
  if (undescribed.length === 0) return { _tag: 'Tip', commit: tip } satisfies Tip
  const refused = undescribed.find(commit => commit.commit !== tip || input.pin !== null)
  if (refused !== undefined)
    return yield* new LandingQueueUnavailable({
      message: `commit ${refused.commit.slice(0, 12)} has no description, and the fleet lands no undescribed commit, so nothing was queued`,
      hint: `Describe it (\`jj describe -r ${refused.commit.slice(0, 12)} -m "<message>"\`), then enqueue again.`,
    })
  yield* jjText({ deps: input.deps, path: input.path, args: ['describe', '-r', tip, '-m', input.description] })

  return { _tag: 'Tip', commit: yield* readTip(input) } satisfies Tip
})

const unreadable = (path: string) => (error: { readonly message: string }) =>
  new LandingQueueUnavailable({
    message: `the ledger ${path} could not be read: ${error.message}`,
    hint: 'Check that this machine can read the ledger; the entry stays queued and is handed over on the next settle.',
  })

/** The seq of the ledger row that queued this entry, if any: written by a hand-over, even one whose store write was lost. */
const seqOf = Effect.fn('thread landing seq of entry')(function* (deps: LandingDeps, entryId: string) {
  const fleet = yield* fleetOf(deps)
  const ledger = yield* ledgerOf(deps)
  const rows = yield* ledger.rows.pipe(Effect.mapError(unreadable(fleet.ledger)))

  return rows.find(row => row.detail.split(' ').includes(`entry=${entryId}`))?.seq
})

type HandOver = { readonly _tag: 'Queued'; readonly seq: number } | { readonly _tag: 'Busy'; readonly seq: number }

/**
 * Pushes the commit to the thread's bookmark and queues it, once per entry: a row naming `entry=<id>` is this entry's
 * line already (a crash between the queue write and the store write), and an open line on the bookmark another entry
 * queued gates first. The lander rebases the line onto main, so nothing is staged here.
 */
const handOver = Effect.fn('thread landing hand over')(function* (
  deps: LandingDeps,
  input: { readonly entryId: string; readonly thread: string; readonly path: string; readonly bookmark: string; readonly commit: string },
) {
  const fleet = yield* fleetOf(deps)
  const ledger = yield* ledgerOf(deps)
  const mine = yield* seqOf(deps, input.entryId)
  if (mine !== undefined) return { _tag: 'Queued', seq: mine } satisfies HandOver
  const busy = (yield* ledger.latest.pipe(Effect.mapError(unreadable(fleet.ledger)))).find(row => row.branch === input.bookmark && openStates.has(row.state))
  if (busy !== undefined) return { _tag: 'Busy', seq: busy.seq } satisfies HandOver
  const base = yield* Effect.option(baseOf(deps))
  if (Option.isSome(base)) {
    const pulled = yield* checkWorkspacePullRequests({
      spawner: deps.spawner,
      path: input.path,
      vcs: 'jj',
      base: base.value,
      ownAuthors: deps.ownAuthors,
      remote: deps.remote,
    })
    if (Option.isSome(pulled)) return yield* Effect.fail(new LandingPullRequestRefused({ message: pulled.value.message, hint: pulled.value.hint }))
  }
  const gitDir = yield* gitDirOf({ spawner: deps.spawner, repo: input.path })
  const pushed = yield* run({
    spawner: deps.spawner,
    command: 'git',
    args: ['--git-dir', gitDir, 'push', '--force', '--quiet', 'origin', `${input.commit}:refs/heads/${input.bookmark}`],
  })
  if (pushed.exitCode !== 0)
    return yield* new LandingWriteFailed({
      message: `pushing ${input.commit.slice(0, 12)} to ${input.bookmark} failed: ${pushed.stderr.trim().split('\n').at(-1) ?? ''}`,
      hint: 'Check that this machine can push to origin; the entry stays queued and is handed over on the next settle.',
    })
  const queued = yield* ledger.enqueue(input.bookmark, `thread-${input.thread} entry=${input.entryId}`)
  if (queued._tag === 'Already') return { _tag: 'Busy', seq: queued.seq } satisfies HandOver

  return { _tag: 'Queued', seq: queued.seq } satisfies HandOver
})

type Settlement = { readonly status: IntegrationStatus; readonly note: string; readonly failedChecks: ReadonlyArray<string> }

/** What a fleet verdict settles the entry as; a pending line settles nothing. */
const settlementOf = (wait: LandingWait): Settlement | undefined => {
  const verdict = wait.verdict
  if (verdict === null) return undefined
  const seq = `seq ${String(wait.seq ?? verdict.n ?? '?')}`
  if (verdict.verdict === 'pushed')
    return { status: 'landed', note: `landed by the fleet as ${seq}${verdict.sha === null ? '' : ` at ${verdict.sha.slice(0, 12)}`}`, failedChecks: [] }
  if (verdict.verdict === 'refused')
    return { status: 'refused', note: `the fleet refused ${seq}: ${verdict.firstRed ?? verdict.detail}`, failedChecks: verdict.reds }
  // A host failure is no verdict: the consumer requeues that seq, and it gates again.
  if (verdict.verdict === 'host-failed') return undefined

  return { status: 'cancelled', note: `cancelled in the fleet queue (${seq})`, failedChecks: [] }
}

const verdictOf = (deps: LandingDeps, seq: number) => Effect.map(waitNow(deps, { seq }), settlementOf)

/**
 * When fleet entries are read again: once now, every `every`, and on each change of the ledger (debounced, since one
 * verdict appends several rows). One settle at a time; a ledger that cannot be watched leaves the timer.
 */
const settleTriggers = <E, R>(input: {
  readonly watch: Stream.Stream<unknown, unknown>
  readonly every: Duration.Input
  /** Ends the readings once a newer plugin generation reads them itself. */
  readonly retired: Effect.Effect<void>
  readonly settle: Effect.Effect<void, E, R>
}) =>
  Stream.merge(
    Stream.tick(input.every),
    input.watch.pipe(
      Stream.catchCause(() => Stream.empty),
      Stream.debounce(Duration.seconds(1)),
    ),
  ).pipe(
    Stream.haltWhen(input.retired),
    Stream.runForEach(() => input.settle),
  )

export const ThreadLanding = { repoIdentity, queueFor, bookmarkOf, tipOf, seqOf, handOver, verdictOf, settleTriggers }
