import * as NodeServices from '@effect/platform-node/NodeServices'
import { IdleTime } from '@notrecode/kernel-test/idle-time'
import { Array, Clock, Deferred, Effect, FileSystem, Layer, Option, Path, type Scope, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { makeLandingLane } from '../src/landing-lane.ts'
import { heldIn, makeLandingLedger } from '../src/landing-ledger.ts'
import { makeLandingPush } from '../src/landing-push.ts'
import { makeLandingVerdicts } from '../src/landing-verdicts.ts'
import { makeNextPush, type NextPush } from '../src/next-push.ts'
import { type ProgramGate, programGates } from './program-gates.ts'
import { readyFolder, withoutMaintenance } from './ready-folder.ts'
import { gitRunner, makeRepositories } from './ready-repositories.ts'
import type { LaneCandidates } from '../src/lane-candidates.ts'

/**
 * One lane over a gate that is a program of this process (`programGates`): the files and git are real, and time passes only
 * while the lane waits (`IdleTime`), so the limits are the size production uses.
 */
export const consumer = '4242'
export const limits = { budget: 600, pollSeconds: 30, graceSeconds: 60, verdictSeconds: 180, repairSeconds: 600, tickMillis: 30_000 }

/**
 * The origin, the lander's clone and the consumer's own repository as an earlier landing left it (`fleet-push.test.ts` has
 * the first push that makes it). The lander reads origin's objects where they are, so a gate builds on origin's main
 * without a fetch of its own.
 */
const copyRepositories = readyFolder(root =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const git = yield* gitRunner
    const { origin, lander } = yield* makeRepositories(root)
    yield* fs.writeFileString(path.join(lander, '.git', 'objects', 'info', 'alternates'), '../../../origin.git/objects\n')
    yield* git(root, ['init', '-q', '--bare', '--template=', 'q/git'])
    yield* git(root, ['--git-dir', 'q/git', 'remote', 'add', 'origin', origin])
    yield* withoutMaintenance(path.join(root, 'q', 'git', 'config'))
  }),
)

export const lateLine = 'gate over its budget alone: split the line'

export const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-lane-decisions-' })
  const git = yield* gitRunner
  const origin = path.join(root, 'origin.git')
  const lander = path.join(root, 'lander')
  const queue = path.join(root, 'q')
  const gates = path.join(root, 'gates')
  const gateLogs = path.join(root, 'gate-logs')
  yield* fs.makeDirectory(path.join(queue, 'consumer.lock'), { recursive: true })
  yield* fs.makeDirectory(path.join(queue, 'probe'), { recursive: true })
  yield* fs.makeDirectory(gates, { recursive: true })
  yield* fs.writeFileString(path.join(queue, 'consumer.lock', 'owner'), `${consumer} host 0 run\n`)
  yield* fs.writeFileString(path.join(queue, 'probe', 'host-a'), '0|ok\n')
  yield* fs.writeFileString(
    path.join(queue, 'probe', 'host-a.env'),
    `LANDER_CLONE=${lander}\nLANDER_GATES=${gates}\nLANDER_GATE_LOGS=${gateLogs}\nLANDER_GATES_FILE=${path.join(root, 'gates.jsonl')}\nLANDER_KNOWN_REDS=${path.join(root, 'known-reds.txt')}\n`,
  )
  let script: (gate: ProgramGate) => Effect.Effect<number, unknown> = () => Effect.succeed(0)
  let running = 0
  const detached = yield* programGates(gate =>
    Effect.acquireUseRelease(
      Effect.sync(() => (running += 1)),
      () => script(gate),
      () => Effect.sync(() => (running -= 1)),
    ),
  )
  const ledger = yield* makeLandingLedger({ directory: queue })
  const sent: Array<string> = []
  const answers: Array<string> = []
  const runToEnd = (argv: ReadonlyArray<string>) =>
    spawner.spawn(ChildProcess.make('bash', [...argv], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' })).pipe(
      Effect.flatMap(handle => handle.exitCode),
      Effect.scoped,
      Effect.ignore,
    )
  const lane = (
    options: {
      readonly deleteLanded?: {
        readonly script: string
        readonly repo: string
        readonly base: string
        readonly log: string
        readonly jjRepo: string
        readonly replaced: string
        readonly localNames: string
        readonly untouched: ReadonlyArray<string>
      }
      /** The delete-landed hook is started as in the queue, and the lane does not wait for it. */
      readonly hookBeside?: boolean
      /** The lander never answers a script that holds this text. */
      readonly unanswered?: string
      readonly spareFailed?: (why: string) => Effect.Effect<void>
      /** Runs where the lane copies its gate's records to the fleet: after its push, before the row that records it. */
      readonly records?: Effect.Effect<void>
      /** Its number and what it shares with the other lane; alone on lane 1 without it. */
      readonly beside?: { readonly lane: number; readonly nextPush: NextPush; readonly stack?: { readonly candidates: LaneCandidates; readonly lines: number } }
    } = {},
  ) =>
    Effect.gen(function* () {
      const { lane, nextPush, stack } = options.beside ?? { lane: 1, nextPush: yield* makeNextPush(), stack: undefined }
      const pusher = yield* makeLandingPush({
        directory: queue,
        repo: path.join(queue, 'git'),
        origin: Option.some(origin),
        lane,
        consumerPid: consumer,
        alive: () => Effect.succeed(true),
        held: heldIn(ledger),
      })

      return yield* makeLandingLane({
        directory: queue,
        ledger,
        pusher,
        nextPush,
        stack,
        verdicts: makeLandingVerdicts({ ledger, guard: Option.none(), main: '', spare: options.spareFailed !== undefined }),
        lane,
        host: { name: 'host-a', config: '/l/lander.conf', command: 'gate', ssh: 'host-a', local: options.records === undefined },
        limits,
        gates: detached,
        // The deadline and the kill of the lander's lock holder are recorded as taken, never run: no real gate can be ended here.
        run: remote => Effect.sync(() => sent.push(remote) > 0),
        read: remote =>
          Effect.gen(function* () {
            if (options.unanswered !== undefined && remote.includes(options.unanswered)) return yield* Effect.never
            const handle = yield* spawner.spawn(ChildProcess.make('bash', ['-c', remote], { stdin: 'ignore' }))
            const out = yield* Stream.mkString(Stream.decodeText(handle.stdout))
            yield* handle.exitCode
            answers.push(out.trim())

            return out.trim()
          }).pipe(
            Effect.scoped,
            Effect.orElseSucceed(() => ''),
          ),
        remote: clone => clone,
        appendRemote: () => options.records ?? Effect.void,
        logFile: path.join(root, 'land-queue.log'),
        spareFailed: Option.fromNullishOr(options.spareFailed),
        deleteLanded: Option.fromNullishOr(options.deleteLanded),
        // To its end, so a test reads what the hook did once the lane is done.
        background: options.hookBeside === true ? undefined : ({ argv }) => runToEnd(argv),
      })
    })
  const events = (seq: number) => Effect.map(ledger.rows, rows => Array.filter(rows, row => row.seq === seq).map(row => `${row.state} ${row.detail}`))
  /**
   * A branch is moved and read as the file git keeps it in, renamed into place as git does: no process for either. The
   * new file carries its commit's name: the gates of two lanes move one branch at the same moment.
   */
  const setBranch = (repo: string, ref: string, sha: string) =>
    Effect.gen(function* () {
      const next = path.join(repo, `${path.basename(ref)}.${sha}`)
      yield* fs.writeFileString(next, `${sha}\n`)
      yield* fs.rename(next, path.join(repo, ref))
    })
  const main = Effect.map(fs.readFileString(path.join(origin, 'refs', 'heads', 'main')), text => text.trim())
  /** The lander's new commit on `parent`, where land-git leaves it: its `_lander` branch. */
  const commit = (parent: string, message: string) =>
    Effect.gen(function* () {
      const sha = yield* git(lander, ['commit-tree', '-p', parent, '-m', message, `${parent}^{tree}`])
      yield* setBranch(lander, '.git/refs/heads/_lander', sha)

      return sha
    })
  /** The gate a lane runs, as its push lock names it for a consumer that attaches to it. */
  const lockOf = (lane: number) =>
    Effect.map(fs.readFileString(path.join(queue, `push.lane${String(lane)}.lock`)), text => {
      const [token = '', , , at = ''] = text.split('\t')

      return Option.some({ token, startedAt: Number(at) })
    })
  const step = (name: string, rc?: number, log?: string) =>
    Effect.gen(function* () {
      yield* fs.writeFileString(path.join(gates, `${name}.cmd`), '')
      if (rc !== undefined) yield* fs.writeFileString(path.join(gates, `${name}.rc`), `${String(rc)}\n`)
      if (log !== undefined) yield* fs.writeFileString(path.join(gates, `${name}.log`), log)
    })

  return {
    fs,
    path,
    root,
    queue,
    gates,
    gateLogs,
    git,
    origin,
    lander,
    detached,
    lane,
    /** Runs `bash` with `argv` and waits for its end, whatever its exit. */
    runToEnd,
    events,
    sent,
    /** What the lander's scripts answered the lane, oldest first. */
    answers,
    ledger,
    commit,
    main,
    /** Another lane's push, straight into origin. */
    pushOther: Effect.gen(function* () {
      const before = yield* main
      yield* setBranch(origin, 'refs/heads/main', yield* git(origin, ['commit-tree', '-p', before, '-m', 'other', `${before}^{tree}`]))
    }),
    step,
    repositories: copyRepositories(root),
    running: Effect.sync(() => running),
    gate: (program: (gate: ProgramGate) => Effect.Effect<number, unknown>) => Effect.sync(() => void (script = program)),
    lock: lockOf(1),
    lockOf,
  }
})

export type Fixture = Effect.Success<typeof fixture>

export const verdict = {
  /** A line whose commit is ready to push. */
  ready: (gate: ProgramGate, branch: string, sha: string, options: { readonly token?: string; readonly batch?: number } = {}) =>
    Effect.gen(function* () {
      yield* gate.print(`LANDED ${options.token ?? gate.token} ${sha}`)
      yield* gate.print('GATE_RECORD {"v":1,"verdict":"READY"}')
      yield* gate.print(`VERDICT agent-imp-${branch} READY (git batch of ${String(options.batch ?? 1)}) ${sha} gate 1m`)
    }),
  red: (gate: ProgramGate, branch: string) =>
    Effect.gen(function* () {
      yield* gate.print('GATE_RECORD {"v":1,"verdict":"NOT_PUSHED"}')
      yield* gate.print(`VERDICT agent-imp-${branch} NOT_PUSHED agent-imp-${branch} gate=tests first=reds`)
    }),
  split: (gate: ProgramGate) => gate.print('BATCH_FAILED gate=tests {}'),
}

export const refusedRed = (seq: number, branch: string) =>
  `refused NOT_PUSHED (full reds: landq.sh log ${String(seq)}) agent-imp-${branch} gate=tests first=reds`

/** Far past every limit: a gate that prints nothing until something ends it. */
export const forever = (gate: ProgramGate) => Effect.as(gate.wait(86_400), 0)

/** The log of a system step that went red on two tests, and what of it `redSteps` answers. */
export const redLog =
  'stdout | p/stub.system.test.ts > prints a fake run\n FAIL  p/stub.system.test.ts > what the stub printed\n\n⎯⎯⎯ Failed Tests 2 ⎯⎯⎯\n\n FAIL  |system| p/a.system.test.ts > a > b\n FAIL  p/c.system.test.ts > c 12ms\n\n Test Files  2 failed (2)\n'

export const scripts = {
  green: (t: Fixture) => (gate: ProgramGate) =>
    Effect.gen(function* () {
      const [branch = ''] = gate.branches
      yield* verdict.ready(gate, branch, yield* t.commit('main', branch))

      return 0
    }),
  /** Green after `seconds`, on origin's main as it was when the gate started. */
  onMain:
    (t: Fixture, seconds = 0) =>
    (gate: ProgramGate) =>
      Effect.gen(function* () {
        const [branch = ''] = gate.branches
        const sha = yield* t.commit(yield* t.main, branch)
        if (seconds > 0) yield* gate.wait(seconds)
        yield* verdict.ready(gate, branch, sha)

        return 0
      }),
  /** Its system step went red long before the budget; its tests step is green, and then nothing comes. */
  redSlow: (t: Fixture) => (gate: ProgramGate) =>
    Effect.gen(function* () {
      yield* t.step('system', 1, redLog)
      yield* t.step('tests', 0)

      return yield* forever(gate)
    }),
  /** The first line lands; the second is gated only once origin's main holds the first, which `early` then says. */
  split:
    (t: Fixture, options: { readonly early: Deferred.Deferred<void>; readonly hold: Effect.Effect<void>; readonly secondRed: boolean }) =>
    (gate: ProgramGate) =>
      Effect.gen(function* () {
        const [first = '', second = ''] = gate.branches
        yield* verdict.split(gate)
        const sha = yield* t.commit('main', first)
        yield* verdict.ready(gate, first, sha)
        for (let look = 0; look < 30; look++) {
          if ((yield* t.main) === sha) {
            yield* Deferred.succeed(options.early, undefined)
            break
          }
          yield* gate.wait(limits.tickMillis / 1000)
        }
        yield* options.hold
        if (options.secondRed) yield* verdict.red(gate, second)
        else yield* verdict.ready(gate, second, yield* t.commit(sha, second))

        return 0
      }),
}

export const elapsed = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const start = yield* Clock.currentTimeMillis
    yield* effect

    return ((yield* Clock.currentTimeMillis) - start) / 1000
  })

const platform = IdleTime.layer.pipe(Layer.provideMerge(NodeServices.layer))
export const live = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner | Scope.Scope>) =>
  effect.pipe(Effect.scoped, Effect.provide(platform))
