import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Array, Clock, Config, Console, Effect, FileSystem, Option, Path, Runtime, Schema, Stdio } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { captureProcess } from '@notrecode/kernel/bounded-output'
import { withdrawWords } from './contracts.ts'
import { type CheckoutMove, launchConsumer, makeConsumerCheckout } from './landing-checkout.ts'
import { configEnvironmentNames, type QueueConfig, QueueConfigRules } from './landing-config.ts'
import { makeLandingConsumer, runConsumer } from './landing-consumer.ts'
import { type GateFit, GateFitRules, GateFits } from './landing-fit.ts'
import { stampIntake } from './landing-preflight.ts'
import { capture, makeLandingHostSteps, output, unpushedBranches } from './landing-host-steps.ts'
import { HookRules } from './landing-detach.ts'
import { LandingQueueFiles } from './landing-fleet.ts'
import { type HostLedger, LedgerFormat } from './landing-ledger.ts'
import { makeOpenLines, OpenLinesRules } from './open-lines.ts'
import { openLandingLedger, shareQueue, unshareQueue } from './landing-shared-queue.ts'
import { readLauncherCopy } from './landing-scripts.ts'
import { makeLandingStaging } from './landing-staging.ts'
import { readRedLog } from './landing-red-log.ts'
import { WorkStamp } from './work-stamp.ts'
import { makePostMergeJob, type PostMergeRevertInput } from './post-merge.ts'
import { makeRefusedNotes, RefusedNote } from './refused.ts'

/**
 * `node plugins/integration-queue/src/landing-ledger-main.ts --conf <landq.conf> <command>` — the landing queue,
 * behind the thin `tooling/land-queue/landq.sh` launcher (plans/work/integration-queue-step2.md). It reads landq.conf
 * and the `LANDQ_*` overrides itself; each command and its output are listed in the plugin README ("The landing queue
 * CLI").
 */

/** A command line this tool cannot read, or a queue with no usable landq.conf: exit 64 / 78 as the shell's. */
class LedgerUsage extends Schema.TaggedError<LedgerUsage>()('LedgerUsage', { message: Schema.String, hint: Schema.String }) {
  override readonly [Runtime.errorExitCode] = 64
}
class LedgerUnconfigured extends Schema.TaggedError<LedgerUnconfigured>()('LedgerUnconfigured', { message: Schema.String, hint: Schema.String }) {
  override readonly [Runtime.errorExitCode] = 78
}
/** The shell's exit 1: nothing to cancel, a running entry, or no such entry (the answer is already printed). */
class LedgerRefused extends Schema.TaggedError<LedgerRefused>()('LedgerRefused', { hint: Schema.String }) {
  override readonly [Runtime.errorExitCode] = 1
  override readonly [Runtime.errorReported] = false
}
/** land-line.sh's exits: 1 an unreadable tip, 2 a conflict a person resolves, 4 a refused push (the reason is already printed). */
class StageRefused extends Schema.TaggedError<StageRefused>()('StageRefused', { code: Schema.Number, hint: Schema.String }) {
  override readonly [Runtime.errorExitCode]: number = this.code
  override readonly [Runtime.errorReported] = false
}
/** The shell's exit 2: a wait that timed out (already printed). */
class LedgerTimedOut extends Schema.TaggedError<LedgerTimedOut>()('LedgerTimedOut', { hint: Schema.String }) {
  override readonly [Runtime.errorExitCode] = 2
  override readonly [Runtime.errorReported] = false
}

const usage = `landq.sh — the fleet's landing queue: one consumer, an owned lock, one state per entry, nobody waits to enqueue.

  landq.sh enqueue <branch>... [--by <who>]   queue lines (pushed fleet branches); prints \`QUEUED <seq> <branch>\`
  landq.sh stage <tip-commit-id> <bookmark>   rebase a line onto main, resolve generated conflicts, push it as <bookmark>, enqueue it
            [--repo <workspace>] [--forget-workspace <name>] [--by <who>]
  landq.sh status [--json] [--all]            queued and running entries, the consumer, the lander it picked
  landq.sh cancel <seq|branch> hold|replaced  cancel a queued entry; a running one is withdrawn: no later gate takes it, and
                                              a green one lands it only with the word replaced. Its commits stay listed as
                                              stopped, not on main, until main has them
  landq.sh cancel <seq|branch> drop <why>     cancel it as hold does and give its commits up, with the reason
  landq.sh drop <seq|branch> <why> [--commit <sha>]  give up the commits (or one) of an entry that already stopped
  landq.sh wait <seq> [--timeout <s>]         block until the entry is pushed, refused, cancelled or failed
  landq.sh run                                the consumer: drain the queue through land-git.sh on the landers
  landq.sh unlock                             remove a consumer lock whose owner is gone, unreachable or silent
  landq.sh stats [args]                       gate times, through landq.conf's stats_cmd
  landq.sh share [--replace]                  put this queue on the store landing_store names, so several hosts land from it
  landq.sh unshare [--offline]                leave that store: this host's copy of the ledger is the queue again
  landq.sh landers                            probe each candidate and print whether it can land, and why not
  landq.sh refused [<branch>]                 the refused branches with a note, or one branch's note; exit 1 while any is unresolved
  landq.sh log <seq>                          the full output of each red step of an entry's last refusal, and its gate log folder
  landq.sh fit                                refit the gate-time book (gate-fit.json) from gates.jsonl and the queue repo
  landq.sh system-run                         every system file on main, in the hosts' queue (tooling/land-queue/main-system.ts)
  landq.sh base-status                        main's tip's static steps and base-status record (main-check.ts --static-only)
  landq.sh deferred-system                    the system files gates left out, on a lander with no gate (main-check.ts --deferred-system)
  landq.sh open-lines                         compare the stopped entries with main; the consumer runs it
  landq.sh post-merge                         X1 scoped post-merge backstop on main (post_merge=shadow by default)`

const stageUsage = 'usage: landq.sh stage <tip-commit-id> <bookmark> [--repo <workspace>] [--forget-workspace <name>] [--by <who>]'

const usageHint = 'Run `landq.sh` with no arguments for the commands and the arguments each takes.'

const flag = (args: ReadonlyArray<string>, name: string) => {
  const index = args.indexOf(`--${name}`)
  return index === -1 ? undefined : args[index + 1]
}

const positional = (args: ReadonlyArray<string>) => {
  const out: string[] = []
  for (let index = 0; index < args.length; index++) {
    const arg = args[index] ?? ''
    if (arg === '--json' || arg === '--all' || arg === '--replace' || arg === '--offline') continue
    if (arg.startsWith('--')) index++
    else out.push(arg)
  }
  return out
}

const row = (r: { seq: number; at: string; branch: string; state: string; detail: string }) => `${String(r.seq)}\t${r.at}\t${r.branch}\t${r.state}\t${r.detail}`

/** landq.conf and the `LANDQ_*` overrides, decoded once. */
const configFrom = Effect.fnUntraced(function* (conf: string) {
  const fs = yield* FileSystem.FileSystem
  const text = yield* fs.readFileString(conf).pipe(
    Effect.mapError(
      () =>
        new LedgerUnconfigured({
          message: `landq: ${conf} does not exist`,
          hint: 'Write it with node tooling/land-queue/setup-lander.ts --queue --config <file> --fleet <dir> --host <name>,config=…,cmd=…',
        }),
    ),
  )
  const env = new Map<string, string>()
  const found = yield* Config.all(configEnvironmentNames.map(name => Config.String(name).pipe(Config.option)))
  configEnvironmentNames.forEach((name, index) => Option.map(found[index] ?? Option.none(), value => env.set(name, value)))
  const decoded = QueueConfigRules.decode(conf, text, name => Option.fromNullishOr(env.get(name)))
  if (QueueConfigRules.problem(decoded)) {
    return yield* new LedgerUnconfigured({
      message: decoded.message,
      hint: 'Run node tooling/land-queue/setup-lander.ts --queue with the step the message names.',
    })
  }

  return decoded
})

/** An old copy of landq.sh beside landq.conf lacks the newer commands: until 2026-12-23 it had no `base-status`, so its records were never made. */
const launcherDrift = Effect.fnUntraced(function* (config: QueueConfig) {
  const copy = yield* readLauncherCopy(config)

  return Option.map(
    Option.filter(copy, found => found.state === 'outdated'),
    found =>
      `WARNING landq: ${found.file} differs from the checkout's launcher, so newer commands may be missing; the consumer updates it before its next landing, or now: notre landing install-scripts (settings such as batch= belong in ${config.conf})`,
  )
})

/** `enqueue` starts the consumer: a second start exits at once while one holds the lock. */
const startConsumer = Effect.fnUntraced(function* (config: QueueConfig) {
  if ((yield* Config.String('LANDQ_NO_START').pipe(Config.withDefault('0'))) === '1') return
  if (Option.isNone(yield* Config.String('LANDQ_LAUNCHER').pipe(Config.option))) return
  yield* launchConsumer({ directory: config.directory })
})

/**
 * The consumer's self-update, only for the checkout landq.conf names and only when that is the code running now: a test
 * or a lander's gated tree that runs this file from elsewhere is never moved.
 */
const selfUpdateOf = Effect.fnUntraced(function* (config: QueueConfig) {
  if (!config.selfUpdate || Option.isNone(config.checkout)) return Option.none()
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const real = (dir: string) => fs.realPath(dir).pipe(Effect.orElseSucceed(() => ''))
  const running = yield* real(path.resolve(import.meta.dirname, '../../..'))
  if (running === '' || running !== (yield* real(config.checkout.value))) return Option.none()
  const checkout = yield* makeConsumerCheckout({ checkout: running })
  const provide = Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, yield* ChildProcessSpawner.ChildProcessSpawner)

  return Option.some({
    every: config.limits.selfUpdateEvery,
    limit: config.limits.selfUpdateLimit,
    gates: config.limits.selfUpdateGates,
    behind: provide(checkout.behind),
    moveTo: (move: CheckoutMove) => provide(checkout.moveTo(move)),
  })
})

const decodeThreadLinksJson = Schema.decodeUnknownOption(Schema.fromJsonString(WorkStamp.ThreadLinks))

/**
 * The command that prints a thread's `workstream.thread` answer as JSON, given the thread id as its last word:
 * `LANDQ_WORK_LINKS`, else the CLI of the checkout landq.conf names. None leaves the work stamp to `landing.enqueue`.
 */
const linksCommandOf = Effect.fnUntraced(function* (config: QueueConfig) {
  const configured = yield* Config.option(Config.String('LANDQ_WORK_LINKS'))
  if (Option.isSome(configured)) return configured

  return Option.map(config.checkout, checkout => `node '${checkout.replaceAll("'", `'\\''`)}/apps/cli/src/main.ts' workstream thread --remote --json --thread`)
})

/**
 * The work stamp `landing.enqueue` writes (`WorkStamp.intake`), for a line queued from the shell by `--by thread-<id>`.
 * Reading the links is best-effort: a server that does not answer in time queues the line unstamped, with the warning.
 */
const stampWork = Effect.fnUntraced(function* (input: { readonly config: QueueConfig; readonly branch: string; readonly by: string }) {
  const thread = /^thread-(.+)$/u.exec(input.by)?.[1]
  const command = yield* linksCommandOf(input.config)
  if (Option.isNone(command)) return
  const log = yield* captureProcess({
    command: 'git',
    args: ['-C', input.config.repo, 'log', '--format=%B%x00', `refs/remotes/origin/${input.config.base}..refs/remotes/origin/${input.branch}`],
    timeout: '30 seconds',
    maxBytes: 1024 * 1024,
  })
  if (log.exitCode !== 0) return
  const linked = (id: string) =>
    captureProcess({ command: 'sh', args: ['-c', `${command.value} "$1"`, 'sh', id], timeout: '30 seconds', maxBytes: 1024 * 1024 }).pipe(
      Effect.map(ran => (ran.exitCode === 0 ? WorkStamp.linkedIds(decodeThreadLinksJson(ran.stdout)) : [])),
      Effect.orElseSucceed((): ReadonlyArray<string> => []),
    )
  const work = yield* WorkStamp.intake({
    directory: input.config.directory,
    branch: input.branch,
    descriptions: log.stdout.split('\0').filter(text => text.trim() !== ''),
    thread,
    linked,
  })
  if (work.warning !== null) yield* Console.log(`landq: ${work.warning}`)
})

/** One intake for `enqueue` and `stage`: a ledger entry, the intake stamp the `landing.enqueue` operation also writes, a started consumer. */
const enqueueBranches = Effect.fnUntraced(function* (input: {
  readonly config: QueueConfig
  readonly ledger: HostLedger
  readonly branches: ReadonlyArray<string>
  readonly by: string
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  // Every branch before the first ledger write: a refused line must not hold a place in the queue, nor leave half a batch in it.
  if (Option.isSome(input.config.queue))
    for (const branch of input.branches) {
      const notices = yield* stampIntake({ fs, path, spawner, repo: input.config.repo, queue: input.config.queue.value, branch })
      for (const notice of notices) yield* Console.log(`landq: ${branch}: ${notice}`)
    }
  for (const branch of input.branches) {
    const result = yield* input.ledger.enqueue(branch, input.by)
    yield* Console.log(result._tag === 'Queued' ? `QUEUED ${String(result.seq)} ${branch}` : `QUEUED ${String(result.seq)} ${branch} (already ${result.state})`)
    yield* stampWork({ config: input.config, branch, by: input.by }).pipe(
      Effect.catch(error => Console.log(`landq: ${branch} queued without its work stamp: ${error.message}`)),
    )
  }
  yield* startConsumer(input.config)
})

export const program = Effect.gen(function* () {
  const args = yield* (yield* Stdio.Stdio).args
  const conf = flag(args, 'conf')
  const [command, ...rest] = positional(args)
  if (conf === undefined || command === undefined || command === 'help') {
    return yield* new LedgerUsage({ message: usage, hint: usageHint })
  }
  const config = yield* configFrom(conf)
  const fs = yield* FileSystem.FileSystem
  yield* fs.makeDirectory(config.directory, { recursive: true })
  const by = flag(args, 'by') ?? (yield* Config.String('USER').pipe(Config.withDefault('unknown')))

  if (command === 'share') {
    const result = yield* shareQueue(config, { replace: args.includes('--replace'), by })
    yield* Console.log(
      result._tag === 'AlreadyShared'
        ? 'landq: this queue is already on the shared store'
        : result._tag === 'Joined'
          ? 'landq: this host follows the shared store; `landq.sh run` lands from it'
          : `landq: ${String(result.lines)} waiting line(s) moved to the shared store, the next number is ${String(result.nextSeq)}; \`landq.sh run\` lands from it`,
    )
    return
  }
  if (command === 'unshare') {
    const result = yield* unshareQueue(config, { offline: args.includes('--offline') })
    yield* Console.log(
      result._tag === 'NotShared'
        ? 'landq: this queue is on its own ledger already'
        : `landq: this queue is on its own ledger again${result.requeued === 0 ? '' : `, ${String(result.requeued)} running line(s) queued again`}; remove landing_store from ${config.conf}`,
    )
    return
  }
  const { ledger, leases } = yield* openLandingLedger(config)

  if (command === 'enqueue') {
    if (Array.isReadonlyArrayEmpty(rest)) return yield* new LedgerUsage({ message: 'usage: landq.sh enqueue <branch>... [--by <who>]', hint: usageHint })
    const unpushed = yield* unpushedBranches({ repo: config.repo, branches: rest })
    if (Array.isReadonlyArrayNonEmpty(unpushed)) {
      yield* Console.log(`landq: not on origin, nothing queued: ${unpushed.join(' ')}`)
      return yield* new LedgerRefused({ hint: `Push first, then enqueue again: ${unpushed.map(branch => `jj git push -b ${branch}`).join(' && ')}` })
    }
    return yield* enqueueBranches({ config, ledger, branches: rest, by })
  }
  if (command === 'stage') {
    const [tip, bookmark] = rest
    if (tip === undefined || bookmark === undefined) return yield* new LedgerUsage({ message: stageUsage, hint: usageHint })
    const repo = flag(args, 'repo') ?? (yield* Config.String('LAND_LINE_REPO').pipe(Config.withDefault((yield* Path.Path).resolve('.'))))
    const staging = yield* makeLandingStaging({ repo })
    const staged = yield* staging.stage({ tip, bookmark, forgetWorkspace: flag(args, 'forget-workspace') }).pipe(
      Effect.tapError(refused => Console.log(refused.message)),
      Effect.mapError(refused => new StageRefused({ code: refused.code, hint: refused.hint })),
    )
    for (const note of staged.notes) yield* Console.log(note)
    return yield* enqueueBranches({ config, ledger, branches: [staged.bookmark], by: flag(args, 'by') ?? 'land-line' })
  }
  if (command === 'cancel') {
    const key = rest[0]
    const reason = rest[1] === 'drop' ? rest.slice(2).join(' ').trim() : ''
    const word = rest[1] === 'drop' ? Option.some('hold' as const) : Array.findFirst(withdrawWords, known => known === rest[1])
    if (key === undefined || Option.isNone(word) || (rest[1] === 'drop' ? reason === '' : rest.length > 2))
      return yield* new LedgerUsage({
        message: 'usage: landq.sh cancel <seq|branch> hold | replaced | drop <why>',
        hint: 'Say what becomes of its commits: `hold` (wrong or unproven, comes back), `replaced` (a corrected version is queued) or `drop <why>` (given up).',
      })
    const result = yield* ledger.cancel(key, by, word.value)
    if (reason !== '' && result._tag !== 'NotQueued')
      yield* ledger.note({ seq: result.row.seq, branch: result.row.branch, detail: OpenLinesRules.dropped({ by, reason }) })
    if (result._tag === 'NotQueued') {
      yield* Console.log(`landq: nothing queued for ${key}`)
      return yield* new LedgerRefused({ hint: 'Name a queued seq or branch: `landq.sh status` lists them.' })
    }
    if (result._tag === 'Withdrawn') {
      yield* Console.log(
        `WITHDRAWN ${String(result.row.seq)} ${result.row.branch} (${result.word}): the gate that runs ${result.word === 'hold' ? 'is stopped when no other line is in it, and does not land it unless its push already began' : 'is not stopped and still lands it when green'}; no later gate takes it`,
      )
      return
    }
    yield* Console.log(`CANCELLED ${String(result.row.seq)} ${result.row.branch}`)
    return
  }
  if (command === 'wait') {
    const seq = Number(rest[0])
    if (!Number.isInteger(seq)) return yield* new LedgerUsage({ message: 'usage: landq.sh wait <seq> [--timeout <s>]', hint: usageHint })
    const timeout = Number(flag(args, 'timeout') ?? 14_400)
    const result = yield* ledger.wait(seq, { timeoutSeconds: timeout })
    if (result._tag === 'Unknown') {
      yield* Console.log(`landq: no entry ${String(seq)}`)
      return yield* new LedgerRefused({ hint: 'Name a seq the ledger has: `landq.sh status --all` lists every entry.' })
    }
    if (result._tag === 'TimedOut') {
      yield* Console.log(`landq: ${String(seq)} still ${result.row.state} after ${String(result.seconds)}s`)
      return yield* new LedgerTimedOut({ hint: 'Wait again with a longer --timeout, or read `landq.sh status` for what holds the entry.' })
    }
    yield* Console.log(row(result.row))
    return
  }
  if (command === 'refused') {
    const notes = yield* makeRefusedNotes({ directory: config.directory, state: config.state })
    const branch = rest[0]
    if (branch !== undefined) {
      const note = yield* notes.of(branch)
      if (Option.isNone(note)) {
        yield* Console.log(`landq: no refusal note for ${branch}`)
        return
      }
      yield* Console.log(note.value.replace(/\n$/u, ''))
      return yield* new LedgerRefused({ hint: 'Fix the refusal and enqueue the branch again; that clears the note.' })
    }
    const branches = yield* notes.list
    if (Array.isReadonlyArrayEmpty(branches)) {
      yield* Console.log('landq: no refused branch has a note')
      return
    }
    const path = yield* Path.Path
    yield* Console.log(branches.map(name => `${name} (${RefusedNote.file({ path, directory: config.directory, branch: name })})`).join('\n'))
    return yield* new LedgerRefused({ hint: 'Read one with `landq.sh refused <branch>`; the note names the gate log and the repro.' })
  }

  if (command === 'log') {
    const seq = Number(rest[0])
    if (!Number.isInteger(seq))
      return yield* new LedgerUsage({ message: 'usage: landq.sh log <seq>', hint: 'The seq is the first column of `landq.sh status --all`.' })
    const text = yield* readRedLog({ rows: yield* ledger.rows, seq, state: config.state })
    if (Option.isNone(text)) {
      yield* Console.log(`landq: entry ${String(seq)} has no refusal or host failure`)
      return yield* new LedgerRefused({ hint: 'Read `landq.sh status --all` for its state.' })
    }
    yield* Console.log(text.value)
    return
  }

  if (command === 'drop') {
    const key = rest[0]
    const reason = rest.slice(1).join(' ').trim()
    const commit = flag(args, 'commit')
    if (key === undefined || reason === '' || (commit !== undefined && !/^[0-9a-f]{7,40}$/u.test(commit)))
      return yield* new LedgerUsage({ message: 'usage: landq.sh drop <seq|branch> <why> [--commit <sha>]', hint: usageHint })
    const stopped = Array.findLast(yield* ledger.latest, row => String(row.seq) === key || row.branch === key)
    if (Option.isNone(stopped) || !OpenLinesRules.stopped(stopped.value.state)) {
      yield* Console.log(`landq: ${key} is not a stopped entry`)
      return yield* new LedgerRefused({
        hint: 'A waiting or running entry takes `landq.sh cancel <seq|branch> drop <why>`; `landq.sh status` lists both kinds.',
      })
    }
    const { seq, branch } = stopped.value
    yield* ledger.note({ seq, branch, detail: OpenLinesRules.dropped({ by, reason, commit }) })
    // Given up whole, it asks for nobody's attention any more: the same record `landing.drop` writes.
    if (commit === undefined && stopped.value.state !== 'cancelled') yield* ledger.drop({ seq, branch, by })
    yield* Console.log(`DROPPED ${String(seq)} ${branch}${commit === undefined ? '' : ` ${commit}`}: ${reason}`)
    return
  }
  if (command === 'open-lines') {
    const files = yield* FileSystem.FileSystem
    const text = yield* files.readFileString(ledger.file)
    const lines = makeOpenLines({
      directory: config.directory,
      repo: config.repo,
      origin: Option.getOrElse(config.origin, () => 'origin'),
      base: config.base,
    })
    const compare = Effect.gen(function* () {
      const file = yield* lines.refresh([...LedgerFormat.rows(text), ...LandingQueueFiles.notes(text)])
      yield* Console.log(
        `${LedgerFormat.time(yield* Clock.currentTimeMillis)} main ${file.main.slice(0, 12)}, ${String(file.lines.length)} stopped line(s) not on main`,
      )
    })
    if (Option.isNone(yield* lines.alone(compare))) yield* Console.log('landq: another comparison runs')
    return
  }
  if (command === 'post-merge') {
    const path = yield* Path.Path
    const spawnerContext = yield* Effect.context<ChildProcessSpawner.ChildProcessSpawner>()
    const local = <A, E>(effect: Effect.Effect<A, E, ChildProcessSpawner.ChildProcessSpawner>) => Effect.provideContext(effect, spawnerContext)
    const split = (text: string) =>
      Array.filter(
        text.split('\n').map(line => line.trim()),
        line => line !== '',
      )
    const readText = (file: string) => fs.readFileString(file).pipe(Effect.orElseSucceed(() => ''))
    const logFile = path.join(config.fleet, 'land-queue.log')
    const logLine = (line: string) => fs.writeFileString(logFile, `${line}\n`, { flag: 'a' }).pipe(Effect.andThen(Console.log(line)), Effect.ignore)
    const git = (args: ReadonlyArray<string>) => capture('git', [`--git-dir=${config.repo}`, ...args])
    const revert = (revertInput: PostMergeRevertInput) =>
      Effect.gen(function* () {
        const worktree = path.join(config.state, 'post-merge', 'revert-wt')
        const cleanup = () =>
          Effect.gen(function* () {
            yield* capture('git', [`--git-dir=${config.repo}`, 'worktree', 'remove', '--force', worktree])
            yield* fs.remove(worktree, { recursive: true }).pipe(Effect.ignore)
            yield* capture('git', [`--git-dir=${config.repo}`, 'worktree', 'prune'])
          })
        yield* cleanup()
        const added = yield* git(['worktree', 'add', '--detach', worktree, revertInput.tip])
        if (!added.ok) return { ok: false as const, reason: `git worktree add failed: ${added.output}` }
        const reverted = yield* capture('git', ['-C', worktree, 'revert', '--no-edit', revertInput.culprit])
        if (!reverted.ok) {
          yield* cleanup()
          return { ok: false as const, reason: `git revert could not apply cleanly: ${reverted.output.slice(-200)}` }
        }
        const commit = yield* output('git', ['-C', worktree, 'rev-parse', 'HEAD'])
        if (commit === '' || commit === revertInput.tip) {
          yield* cleanup()
          return { ok: false as const, reason: 'git revert produced no new commit' }
        }
        const installed = yield* capture('bash', [
          '-c',
          'cd -- "$1" && pnpm install --frozen-lockfile --prefer-offline >/dev/null 2>&1',
          'post-merge-install',
          worktree,
        ])
        if (!installed.ok) {
          yield* cleanup()
          return { ok: false as const, reason: `pnpm install failed on the reverted tip: ${installed.output.slice(-200)}` }
        }
        const tested = yield* capture('bash', [
          '-c',
          'cd -- "$1" && shift && node --run test:remote -- unit "$@"',
          'post-merge-test',
          worktree,
          ...revertInput.checks,
        ])
        if (!tested.ok) {
          yield* cleanup()
          return { ok: false as const, reason: `moved checks failed on the reverted tip: ${tested.output.slice(-200)}` }
        }
        const published = yield* capture('bash', [
          '-c',
          'cd -- "$1" && node tooling/land-queue/publish.ts --expect "$2" --candidate "$3" --repo "$1"',
          'post-merge-publish',
          worktree,
          revertInput.tip,
          commit,
        ])
        yield* cleanup()
        if (!published.ok) return { ok: false as const, reason: `conditional publish refused: ${published.output.slice(-200)}` }

        return { ok: true as const, commit }
      })
    const job = yield* makePostMergeJob({
      config,
      readMain: local(
        Effect.gen(function* () {
          yield* git(['fetch', '-q', 'origin', config.base])
          return yield* output('git', [`--git-dir=${config.repo}`, 'rev-parse', 'FETCH_HEAD'])
        }),
      ),
      commits: ({ from, to }) => local(Effect.map(git(['rev-list', '--reverse', `${from}..${to}`]), answer => split(answer.output))),
      changedFiles: sha => local(Effect.map(git(['diff-tree', '--no-commit-id', '--name-only', '-r', sha]), answer => split(answer.output))),
      commitTime: sha =>
        local(
          Effect.map(output('git', [`--git-dir=${config.repo}`, 'show', '-s', '--format=%ct', sha]), text => {
            const parsed = Number(text)
            return Number.isFinite(parsed) ? parsed : 0
          }),
        ),
      probe: ({ sha, file }) =>
        Effect.gen(function* () {
          const redsFile = path.join(config.fleet, 'main-check', `reds-${sha}.txt`)
          const exists = yield* fs.exists(redsFile).pipe(Effect.orElseSucceed(() => false))
          if (!exists) return 'unknown' as const
          const reds = split(yield* readText(redsFile))

          return reds.some(id => id === file || id.startsWith(`${file} > `)) ? ('red' as const) : ('green' as const)
        }),
      revert: revertInput => local(revert(revertInput)),
      log: logLine,
    })
    yield* job.run()
    return
  }

  if (command === 'stats') {
    if (Option.isNone(config.statsCommand)) {
      yield* Console.log(
        `landq: no stats_cmd in ${config.conf} (node tooling/land-queue/setup-lander.ts --queue --stats-cmd <command>); the mirror is ${config.directory}/gates.jsonl`,
      )
      return yield* new LedgerRefused({ hint: 'Add a stats_cmd with node tooling/land-queue/setup-lander.ts --queue --stats-cmd <command>.' })
    }
    const answer = yield* capture('bash', ['-c', `${config.statsCommand.value} ${rest.join(' ')}`])
    yield* Console.log(answer.ok ? answer.output : `landq: stats_cmd failed (${config.statsCommand.value}); the mirror is ${config.directory}/gates.jsonl`)
    return
  }

  const hostname = yield* output('hostname', ['-s'])
  const pid = flag(args, 'pid') ?? (yield* Config.String('LANDQ_CONSUMER_PID').pipe(Config.withDefault('')))
  const steps = yield* makeLandingHostSteps({ config, ledger, pid, hostname, leases })

  if (command === 'status' || command === 'run') {
    const drift = yield* launcherDrift(config)
    if (Option.isSome(drift)) yield* Console.error(drift.value)
  }

  if (command === 'status') {
    const all = args.includes('--all')
    yield* Console.log(args.includes('--json') ? yield* steps.status.json(all) : yield* steps.status.text(all))
    return
  }
  if (command === 'unlock') {
    const result = yield* steps.status.unlock()
    if (result._tag === 'Alive') {
      yield* Console.log(`landq: consumer ${result.owner} is alive`)
      return yield* new LedgerRefused({ hint: 'The consumer is still running: stop it first, or leave the lock alone.' })
    }
    yield* Console.log('landq: unlocked')
    return
  }
  if (command === 'fit') {
    // Every record's commit is still in the queue repo: its changed count comes from there, cached by sha (LANDQ_FIT_CACHE).
    const path = yield* Path.Path
    const read = (name: string) => fs.readFileString(path.join(config.directory, name)).pipe(Effect.option)
    const records = GateFitRules.records(Option.getOrElse(yield* read('gates.jsonl'), () => ''))
    const rows = GateFitRules.hosts(Option.getOrElse(yield* read('ledger.tsv'), () => ''))
    const cacheFile = path.join(config.directory, 'batch-cost.json')
    const cache = new Map<string, number>(
      Object.entries(
        Option.match(yield* read('batch-cost.json'), {
          onNone: (): Record<string, number> => ({}),
          onSome: text => Option.getOrElse(Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Number)))(text), () => ({})),
        }),
      ),
    )
    yield* Effect.forEach(
      Array.filter(Array.dedupe(Array.map(records, record => record.sha)), sha => !cache.has(sha)),
      sha =>
        Effect.gen(function* () {
          const answer = yield* capture('git', ['-C', config.repo, 'diff', '--shortstat', `${sha}^`, sha])
          cache.set(sha, Number(/(\d+) files? changed/u.exec(answer.output)?.[1] ?? '0'))
        }),
      { concurrency: 4, discard: true },
    )
    yield* fs.writeFileString(cacheFile, `${JSON.stringify(Object.fromEntries(cache))}\n`).pipe(Effect.ignore)
    const now = Math.floor((yield* Clock.currentTimeMillis) / 1000)
    const book = GateFitRules.book({ records, changedOf: sha => cache.get(sha) ?? 0, hostOf: record => GateFitRules.hostOf(rows, record), now })
    yield* GateFits.save(config.directory, book)
    const line = (name: string, fit: GateFit) =>
      `${name}: gateSeconds = ${fit.intercept.toFixed(1)} + ${fit.slope.toFixed(3)} x changed files (${String(fit.samples)} sample(s), mean error ${fit.error.toFixed(1)} s, up to ${String(fit.maxChanged)} changed files)`
    yield* Console.log(`${String(records.length)} record(s) in ${config.directory}/gates.jsonl, ${String(book.all.samples)} with a changed count`)
    yield* Console.log(line('all lines', book.all))
    for (const [host, fit] of book.hosts) yield* Console.log(line(host, fit))
    return
  }

  if (command === 'landers') {
    yield* Console.log((yield* steps.landers).join('\n'))
    return
  }
  if (command === 'run') {
    if (pid === '') return yield* new LedgerUsage({ message: 'usage: landq.sh run (the launcher passes --pid)', hint: usageHint })
    const missingHooks = yield* HookRules.missing([
      { key: 'main_check', script: config.mainCheck },
      { key: 'delete_landed', script: config.deleteLanded },
    ])
    if (missingHooks.length > 0) {
      return yield* new LedgerUnconfigured({
        message: `landq: the consumer will not start, a hook in ${config.conf} names a file that is gone:\n${missingHooks.join('\n')}`,
        hint: 'Point each key at an existing script (main_check=<checkout>/tooling/land-queue/main-check.ts) or remove the line.',
      })
    }
    const make = makeLandingConsumer({
      directory: config.directory,
      ledger,
      leases,
      landers: config.landers,
      lanes: config.limits.lanes,
      laneMinPending: config.limits.laneMinPending,
      laneTrySeconds: config.limits.laneTry,
      pollMillis: config.limits.lanePoll * 1000,
      heartbeatSeconds: config.limits.heartbeat,
      pid,
      hostname,
      stopWhenEmpty: (yield* Config.String('LANDQ_STOP_WHEN_EMPTY').pipe(Config.withDefault('0'))) === '1',
      ports: steps.ports,
      selfUpdate: yield* selfUpdateOf(config),
    })
    return yield* runConsumer({
      make,
      launch: startConsumer(config).pipe(Effect.ignore),
      watchSeconds: config.limits.handoverWatch,
      say: text => Console.log(text),
    })
  }

  return yield* new LedgerUsage({ message: `landq: unknown command ${command}\n\n${usage}`, hint: usageHint })
})

if (import.meta.main) program.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain)
