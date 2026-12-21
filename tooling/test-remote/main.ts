import * as NodeCrypto from '@effect/platform-node/NodeCrypto'
import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { installationHomeOf } from '@notrecode/runtime-contracts/cli-settings'
import { Cause, Clock, Config, Console, Effect, FileSystem, Layer, Path, Stdio, Stream } from 'effect'
import { ChildProcess, type ChildProcessSpawner } from 'effect/process'
import { build } from 'rolldown'
import { fleetAwaitWorker, fleetDrain, fleetEnroll, fleetPlugin, HostRoster, makeCoordinator } from '../../plugins/fleet/src/index.ts'
import { PreflightStamp } from '../preflight/stamp.ts'
import { bootstrap, bootstrapInput } from './bootstrap.ts'
import { select, TestSelectCore } from '../../plugins/project-checks/src/test-select.ts'
import { allowLocalFrom, fromSelection, localSteps, parseRequest, routeWithoutWorkers, type TestRequest, usage } from './route.ts'
import { RemoteTestFailure, runOnWorker } from './runner.ts'
import { parseDurations, planShardCount, projectFiles } from './plan.ts'
import { runShardQueue } from './queue.ts'
import { advanceBaselineState, formatBaselineState, parseBaselineState, pendingShards } from './state.ts'
import {
  jobNeedsVitestSummary,
  mergeShardRuns,
  planShards,
  prefixLines,
  shardArgs,
  shardTimeoutMs,
  shardTimeoutSeconds,
  type Shard,
  type ShardFailure,
  type ShardRun,
  type UnconnectedWorker,
} from './shards.ts'
import { inventory } from './inventory.ts'
import { joinTimeoutMsOf, parseJoinTimeoutSeconds, parseRemoteWorkers, type RemoteWorker, withoutPaused } from './worker.ts'

/** The workspace's file list as the snapshot's own file: NUL-separated paths, untracked (`.gitignore`). */
const remoteTreeFile = '.notrecode/test-remote-files'

const sshHint = 'Check BatchMode SSH and reverse forwarding, then check the worker setup in verification/README.md.'

/** How long a worker may keep a shard queued before its own kill: long enough that only a stuck host reaches it. */
const shardQueueAllowanceMs = 60 * 60_000

/** How long a busy worker (no free slot on its host) is left out of the queue before it is tried again. */
const workerBusyBackoffMs = 15_000

/** One enrolled worker: its SSH connection stays open for the whole run, carrying the reverse tunnel its worker dials. */
interface Connection {
  readonly worker: RemoteWorker
  readonly ssh: ChildProcessSpawner.ChildProcessHandle
}

const errorReason = (error: unknown) => {
  if (error instanceof Error) return error.message
  if (typeof error === 'object' && error !== null && 'message' in error && typeof error.message === 'string') return error.message
  return String(error)
}

/** Enrolls one worker, opens its SSH connection and waits for it to join, or says why it never did. */
const connect = Effect.fn('remote tests connect')(function* (input: {
  readonly worker: RemoteWorker
  readonly kernel: KernelShape
  readonly source: Uint8Array
}) {
  const enrollment = yield* input.kernel.invoke(fleetEnroll, { workerId: input.worker.workerId })
  const port = new URL(enrollment.url).port
  const ssh = yield* ChildProcess.make(
    'ssh',
    [
      '-T',
      '-o',
      'BatchMode=yes',
      '-o',
      'ConnectTimeout=10',
      '-o',
      'ExitOnForwardFailure=yes',
      '-o',
      'ControlPath=none',
      '-o',
      'ForwardAgent=no',
      '-R',
      `127.0.0.1:${port}:127.0.0.1:${port}`,
      '--',
      input.worker.sshTarget,
      bootstrap({ port, workerId: input.worker.workerId }),
    ],
    {
      // Held open after the bundle until this process ends: the worker stops when it closes (`bootstrap.ts`).
      stdin: Stream.concat(Stream.fromIterable(bootstrapInput({ token: enrollment.token, source: input.source })), Stream.never),
      stdout: 'inherit',
      stderr: 'inherit',
      forceKillAfter: '2 seconds',
    },
  )
  const joined = yield* Effect.raceFirst(
    input.kernel.invoke(fleetAwaitWorker, { workerId: input.worker.workerId, timeoutMs: joinTimeoutMsOf(input.worker) }),
    ssh.exitCode.pipe(Effect.flatMap(code => new RemoteTestFailure({ message: `SSH ended before the worker joined (exit ${code})`, hint: sshHint }))),
  ).pipe(
    // A worker that timed out or died before joining drops out of this run: closing SSH ends the bootstrap script and the
    // worker it started, so a late join cannot hold a machine the run already scheduled around.
    Effect.onError(() => ssh.kill().pipe(Effect.ignore)),
  )
  if (!joined.labels.includes('heavy-tests'))
    return yield* new RemoteTestFailure({ message: 'the worker did not advertise heavy-tests', hint: sshHint }).pipe(
      Effect.ensuring(ssh.kill().pipe(Effect.ignore)),
    )

  return ssh
})

/** No worker answered: by default refuse with the workers tried and how to retry; only an explicit opt-in runs here. */
const runHere = Effect.fn('remote tests local fallback')(function* (input: {
  readonly request: TestRequest
  readonly reason: string
  readonly workersTried: ReadonlyArray<string>
  readonly contextHint?: string | undefined
  readonly allowLocal: boolean
  readonly root: string
}) {
  const route = routeWithoutWorkers({
    request: input.request,
    reason: input.reason,
    workersTried: input.workersTried,
    contextHint: input.contextHint,
    allowLocal: input.allowLocal,
  })
  if (route._tag === 'Refuse') return yield* new RemoteTestFailure({ message: route.message, hint: route.hint })
  yield* Console.error(route.note)
  let exitCode = 0
  for (const step of localSteps(input.request)) {
    const child = yield* ChildProcess.make(step.binary, [...step.args], { cwd: input.root, stdin: 'ignore', stdout: 'inherit', stderr: 'inherit' })
    const code = Number(yield* child.exitCode)
    yield* Console.error(`[local] ${step.label} exited ${code}`)
    if (exitCode === 0) exitCode = code
  }

  return exitCode
})

/** The stack `node --run check` reads: everything since this workspace left main, committed or not. */
const stackBase = 'fork_point(@ | main@origin)'

/** `--changed`: the files `checks.select` answers for the stack, the same selector the landing's affected gate asks. */
const selectChanged = Effect.fn('remote tests select')(function* (input: { readonly request: TestRequest; readonly root: string }) {
  const answer = yield* select({ directory: input.root, base: stackBase }).pipe(
    Effect.mapError(failure => new RemoteTestFailure({ message: failure.message, hint: failure.hint })),
  )
  const chosen = fromSelection({ request: input.request, selection: answer.selection })
  yield* Console.error(chosen.note)

  return chosen.request
})

const selectFailure = (failure: { readonly message: string; readonly hint?: string }) =>
  new RemoteTestFailure({ message: failure.message, hint: failure.hint ?? 'Run `node --run test:select` here to see why the selection cannot be read.' })

/**
 * The preflight's test plan, the one a landing gate runs: the files `checks.select` picks for the stack, plus every tree
 * guard. A full selection is the one answer a gate never runs whole (it runs a floor within its `--wall` budget), so the
 * preflight runs the guards and leaves the rest to the gate.
 */
const gatePlan = Effect.fn('remote tests preflight plan')(function* (root: string) {
  const answer = yield* select({ directory: root, base: stackBase }).pipe(Effect.mapError(selectFailure))
  const selected = answer.selection._tag === 'Selected' ? answer.selection.files : []
  const picked = TestSelectCore.treeGuardsIn(selected)
  const guards = picked.length > 0 ? picked : TestSelectCore.treeGuardsIn(yield* TestSelectCore.unitFiles(root).pipe(Effect.mapError(selectFailure)))
  const files = [...new Set([...selected, ...guards])]
  const note =
    answer.selection._tag === 'Full'
      ? `[preflight] checks.select chose the whole unit project (${answer.selection.reason}): running the ${guards.length} tree guards, the landing gate runs its budgeted floor`
      : `[preflight] the gate's test plan: ${selected.length} selected unit file${selected.length === 1 ? '' : 's'} and ${guards.length} tree guards (${files.length} files)`

  return { files, guards, note }
})

const taskKey = (label: string, shard: Shard) => `${label}:${String(shard.index)}/${String(shard.total)}`

const program = Effect.gen(function* () {
  const stdio = yield* Stdio.Stdio
  const parsedRequest = parseRequest(yield* stdio.args)
  if (parsedRequest._tag === 'Help') return yield* Console.log(usage).pipe(Effect.as(0))
  if (parsedRequest._tag === 'Usage') return yield* new RemoteTestFailure({ message: parsedRequest.message, hint: usage })
  const path = yield* Path.Path
  const fs = yield* FileSystem.FileSystem
  const root = path.resolve('.')
  const asked: TestRequest = {
    project: parsedRequest.project,
    typecheck: parsedRequest.typecheck,
    files: parsedRequest.files,
    shards: parsedRequest.shards,
    stateFile: parsedRequest.stateFile,
    durations: parsedRequest.durations,
    yieldLane: parsedRequest.yieldLane,
    allowLocal: parsedRequest.allowLocal,
  }
  const request = parsedRequest.changed ? yield* selectChanged({ request: asked, root }) : asked
  if (request.project === 'none' && !request.typecheck) return 0
  const preflight = request.project === 'preflight'
  // The preflight also runs the gate's test plan, and its identity is read now, before any file is synced.
  const plan = preflight ? yield* gatePlan(root) : undefined
  if (plan !== undefined) yield* Console.error(plan.note)
  const identity = plan === undefined ? undefined : yield* PreflightStamp.identify({ root, plan })
  const testProject = plan === undefined ? request.project : 'unit'
  const testFiles = plan === undefined ? request.files : plan.files
  const shardTimeoutOverride = shardTimeoutSeconds(yield* Config.String('NOTRECODE_TEST_REMOTE_SHARD_TIMEOUT_SECONDS').pipe(Config.withDefault('')))
  const configured = yield* Config.all({
    workers: Config.String('NOTRECODE_TEST_REMOTE_WORKERS').pipe(Config.withDefault('')),
    worker: Config.String('NOTRECODE_TEST_REMOTE_WORKER').pipe(Config.withDefault('')),
    ssh: Config.String('NOTRECODE_TEST_REMOTE_SSH').pipe(Config.withDefault('')),
    notrecodeHome: Config.String('NOTRECODE_HOME').pipe(Config.withDefault('')),
    userHome: Config.String('HOME').pipe(Config.withDefault('')),
    // A test run needs its snapshot and one node_modules tree, not the room fleet's general 8 GB floor keeps for any job.
    minFreeDiskMb: Config.Number('NOTRECODE_TEST_REMOTE_MIN_FREE_DISK_MB').pipe(Config.withDefault(4096)),
    allowLocal: Config.String('NOTRECODE_TEST_REMOTE_ALLOW_LOCAL').pipe(Config.withDefault('')),
    joinTimeoutSeconds: Config.String('NOTRECODE_TEST_REMOTE_JOIN_TIMEOUT_SECONDS').pipe(Config.withDefault('')),
    // The recording switch (golden rule 9) travels with the shard; what it rewrites comes back through fleet.exec's edits.
    screenshots: Config.String('NOTRECODE_SCREENSHOTS').pipe(Config.withDefault('')),
    commandBudget: Config.String('NOTRE_COMMAND_BUDGET').pipe(Config.withDefault('')),
    // How long every worker may stay busy before the queue gives up on the fleet: the caller then runs here or refuses.
    workerBusyGiveUpMs: Config.Number('NOTRECODE_TEST_REMOTE_BUSY_GIVE_UP_MS').pipe(Config.withDefault(90_000)),
  })
  const allowLocal = allowLocalFrom({ flag: request.allowLocal, env: configured.allowLocal })
  // The one file that carries the same list: untracked, so which machines a run reaches never lands in the repository.
  const workersFile = path.join(root, '.notrecode/test-workers.json')
  const file = (yield* fs.exists(workersFile)) ? yield* fs.readFileString(workersFile) : undefined
  // A fresh jj workspace has no `.notrecode/`, so the same list may live once per user under the installation home.
  const home = installationHomeOf({
    env: { NOTRECODE_HOME: configured.notrecodeHome, HOME: configured.userHome },
    path,
  })
  const userWorkersFile = home === undefined ? undefined : path.join(home, 'test-workers.json')
  const userFile = userWorkersFile !== undefined && (yield* fs.exists(userWorkersFile)) ? yield* fs.readFileString(userWorkersFile) : undefined
  const parsed = parseRemoteWorkers({
    workers: configured.workers,
    worker: configured.worker,
    ssh: configured.ssh,
    file,
    userFile,
    joinTimeoutSeconds: parseJoinTimeoutSeconds(configured.joinTimeoutSeconds),
  })
  if (parsed._tag === 'Unconfigured') {
    return yield* runHere({ request, reason: parsed.message, workersTried: [], contextHint: parsed.hint, allowLocal, root })
  }
  if (parsed._tag !== 'Workers') return yield* new RemoteTestFailure({ message: parsed.message, hint: parsed.hint })
  // The installation's own fleet roster, as its serve keeps it: a host a person paused there takes no test run either.
  const rosterFile = home === undefined ? undefined : path.join(home, 'data', 'fleet', 'hosts.json')
  const rosterText = rosterFile === undefined ? '' : yield* fs.readFileString(rosterFile).pipe(Effect.orElseSucceed(() => ''))
  const now = yield* Clock.currentTimeMillis
  const pauses = withoutPaused({ workers: parsed.workers, paused: HostRoster.pausedIn({ text: rosterText, now }), now })
  for (const worker of pauses.skipped) yield* Console.error(`[remote] ${worker.workerId} skipped: ${worker.message}`)
  if (pauses.kept.length === 0) {
    return yield* runHere({
      request,
      reason: pauses.skipped.map(worker => `${worker.workerId}: ${worker.message}`).join('; '),
      workersTried: pauses.skipped.map(worker => worker.workerId),
      contextHint: 'Resume a host with `notre fleet resume <host>`, or wait for its pause to end.',
      allowLocal,
      root,
    })
  }
  const workers = pauses.kept
  const files = yield* inventory(root).pipe(Effect.mapError(failure => new RemoteTestFailure({ message: failure.message, hint: failure.hint })))
  // The snapshot carries no `.jj`, and the commit `worker.sh` makes on the worker is the snapshot's own, not this
  // workspace's history, so a test that reads this tree (`no-old-product-name`) cannot ask the VCS there: the inventory
  // travels with it as one untracked file, the same `jj file list` that test runs here.
  yield* fs.makeDirectory(path.join(root, '.notrecode'), { recursive: true })
  yield* fs.writeFileString(path.join(root, remoteTreeFile), files.join('\0'))
  const temp = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-test-remote-' })
  const bundle = path.join(temp, 'worker.mjs')
  yield* Effect.tryPromise({
    try: () => build({ input: path.join(root, 'plugins/fleet/src/worker-main.ts'), platform: 'node', output: { file: bundle, format: 'esm' }, write: true }),
    catch: cause =>
      new RemoteTestFailure({ message: `cannot bundle the fleet worker: ${String(cause)}`, hint: 'Run pnpm install --frozen-lockfile and retry.' }),
  })
  const source = yield* fs.readFile(bundle)
  const coordinator = yield* makeCoordinator({
    host: '127.0.0.1',
    leaseTtlMs: 10_000,
    heartbeatMs: 1_000,
    minFreeDiskBytes: configured.minFreeDiskMb * 1024 * 1024,
  })
  const kernel = yield* makeKernel([fleetPlugin({ coordinator, snapshotFiles: [...files, remoteTreeFile] })])

  // Every worker enrolls and joins before any shard is planned, so a machine that cannot be reached costs a message
  // instead of a shard: the plan covers the workers that answered, and no file is skipped.
  const unconnected: Array<UnconnectedWorker> = []
  const connections: Array<Connection> = []
  // Enroll every worker at once: one machine taking longer to answer its SSH (or missing its join window) must not hold
  // the others' joins back, and the run continues on whoever joins.
  const outcomes = yield* Effect.forEach(workers, worker => connect({ worker, kernel, source }).pipe(Effect.result), { concurrency: 'unbounded' })
  for (const [index, worker] of workers.entries()) {
    const outcome = outcomes[index]
    if (outcome === undefined) continue
    if (outcome._tag === 'Success') connections.push({ worker, ssh: outcome.success })
    else {
      unconnected.push({ workerId: worker.workerId, message: errorReason(outcome.failure) })
      // A worker that missed its window may still be joining: drain it so it drops out while the others take the work.
      yield* kernel.invoke(fleetDrain, { workerId: worker.workerId, timeoutMs: 0, confirm: true }).pipe(Effect.ignore)
      yield* Console.error(`[remote] ${worker.workerId} did not connect: ${errorReason(outcome.failure)}`)
    }
  }
  if (connections.length === 0) {
    for (const worker of workers) yield* kernel.invoke(fleetDrain, { workerId: worker.workerId, timeoutMs: 0, confirm: true }).pipe(Effect.ignore)
    return yield* runHere({
      request,
      reason: unconnected.map(worker => `${worker.workerId}: ${worker.message}`).join('; '),
      workersTried: workers.map(worker => worker.workerId),
      contextHint: sshHint,
      allowLocal,
      root,
    })
  }
  const hasTests = plan === undefined ? request.project !== 'none' : plan.files.length > 0
  const priorText = request.stateFile === undefined ? '' : yield* fs.readFileString(request.stateFile).pipe(Effect.orElseSucceed(() => ''))
  const prior = priorText === '' ? undefined : parseBaselineState(priorText)
  let totalShards = 1
  let pendingTestShards: ReadonlyArray<Shard> = []
  if (hasTests) {
    if (prior !== undefined) {
      totalShards = prior.total
      pendingTestShards = pendingShards(prior)
    } else {
      let chosen: number | undefined
      if (request.shards === 'auto') {
        const recordedText =
          request.durations === undefined
            ? yield* fs.readFileString(path.join(root, 'node_modules/.vitest/results.json')).pipe(Effect.orElseSucceed(() => ''))
            : yield* fs.readFileString(request.durations).pipe(Effect.orElseSucceed(() => ''))
        const durations = parseDurations({ text: recordedText, project: testProject })
        chosen = planShardCount({ project: testProject, files: projectFiles(testProject, files), durations })
      } else if (request.shards !== undefined) chosen = request.shards
      pendingTestShards = planShards({
        workers: connections.map(connection => connection.worker),
        ...(chosen === undefined ? {} : { shards: chosen }),
      })
      totalShards = pendingTestShards[0]?.total ?? 1
    }
  }
  const single = preflight ? 'preflight' : 'typecheck'
  const jobEntries: Array<{ readonly label: string; readonly shard: Shard; readonly job: ReadonlyArray<string> }> = [
    ...pendingTestShards.map(shard => ({ label: testProject, shard, job: [testProject, ...testFiles] })),
    ...(request.typecheck || preflight ? [{ label: single, shard: { index: 1, total: 1 }, job: [single] }] : []),
  ]
  const jobByKey = new Map(jobEntries.map(entry => [taskKey(entry.label, entry.shard), entry.job]))
  const labels = [...new Set(jobEntries.map(entry => entry.label))]
  yield* Console.error(
    `[remote] ${testProject}: ${String(totalShards)} shard${totalShards === 1 ? '' : 's'} queued${prior === undefined ? '' : ` (resuming ${String(pendingTestShards.length)} missing)`} on ${connections.map(connection => connection.worker.workerId).join(', ')}; syncing ${String(files.length)} workspace paths`,
  )
  const started = performance.now()
  const connectionsById = new Map(connections.map(connection => [connection.worker.workerId, connection]))
  const runShardOnWorker = (input: {
    readonly shard: Shard
    readonly workerId: string
    readonly job: ReadonlyArray<string>
  }): Effect.Effect<
    | { readonly _tag: 'done'; readonly value: ShardRun }
    | { readonly _tag: 'retry'; readonly message: string; readonly value?: ShardRun }
    | { readonly _tag: 'busy' },
    never
  > =>
    Effect.gen(function* () {
      const connection = connectionsById.get(input.workerId)
      if (connection === undefined) return { _tag: 'retry' as const, message: `${input.workerId}: not connected` }
      const prefix = `[${connection.worker.workerId}] `
      const out = prefixLines({ prefix, write: text => Stream.run(Stream.make(text), stdio.stdout({ endOnDone: false })) })
      const err = prefixLines({ prefix, write: text => Stream.run(Stream.make(text), stdio.stderr({ endOnDone: false })) })
      const shardStarted = performance.now()
      const wallMs = shardTimeoutMs({ project: input.job[0] ?? '', overrideSeconds: shardTimeoutOverride })
      const outcome = yield* runOnWorker({
        kernel,
        wallMs,
        command: {
          workerId: connection.worker.workerId,
          workspace: root,
          binary: 'bash',
          args: ['tooling/test-remote/worker.sh', ...input.job.slice(0, 1), ...shardArgs(input.shard), ...input.job.slice(1)],
          env: {
            NOTRECODE_ENROLLMENT_TOKEN: null,
            NOTRECODE_TEST_REMOTE_SLOTS: String(connection.worker.slots),
            NOTRECODE_TEST_REMOTE_TRY_SLOT: '1',
            ...(configured.screenshots === '' ? {} : { NOTRECODE_SCREENSHOTS: configured.screenshots }),
            ...(configured.commandBudget === '' ? {} : { NOTRE_COMMAND_BUDGET: configured.commandBudget }),
          },
          // The worker's own kill is a backstop, not the wall: the shard wall is enforced here, from the frame that
          // says the shard started. A run that waits for a slot on a busy host is not the shard's time.
          timeoutMs: wallMs + shardQueueAllowanceMs,
        },
        stdout: out.write,
        stderr: err.write,
      }).pipe(Effect.result)
      yield* out.flush()
      yield* err.flush()
      if (outcome._tag === 'Failure') {
        const message = `${connection.worker.workerId}: ${errorReason(outcome.failure)}`
        yield* Console.error(
          `[remote] shard ${String(input.shard.index)}/${String(input.shard.total)} lost ${connection.worker.workerId}: ${errorReason(outcome.failure)}`,
        )
        return { _tag: 'retry' as const, message }
      }
      const result = outcome.success
      if (result.busy) return { _tag: 'busy' as const }
      const run: ShardRun = {
        workerId: connection.worker.workerId,
        shard: input.shard,
        exitCode: result.exitCode,
        timedOut: result.timedOut,
        seconds: (performance.now() - shardStarted) / 1000,
        transcript: result.transcript,
        reds: result.reds,
        hasSummary: result.hasSummary,
      }
      if (result.timedOut || (jobNeedsVitestSummary(input.job[0] ?? '') && !result.hasSummary)) {
        const nextWorker = connections.find(candidate => candidate.worker.workerId !== connection.worker.workerId)?.worker.workerId
        const reason = result.timedOut ? `timed out after ${String(Math.round(wallMs / 1000))}s` : 'ended without a vitest summary'
        yield* Console.error(
          `[remote] shard ${String(input.shard.index)}/${String(input.shard.total)} on ${connection.worker.workerId} ${reason}${nextWorker === undefined ? '' : `; retrying on ${nextWorker}`}`,
        )
        return { _tag: 'retry' as const, message: `${connection.worker.workerId}: ${reason}`, value: run }
      }

      return { _tag: 'done' as const, value: run }
    }).pipe(Effect.catchCause(cause => Effect.succeed({ _tag: 'retry' as const, message: Cause.pretty(cause) })))
  const workerSshTarget = new Map(connections.map(connection => [connection.worker.workerId, connection.worker.sshTarget]))
  const unavailable =
    request.yieldLane === undefined
      ? undefined
      : (workerId: string) =>
          Effect.gen(function* () {
            const text = yield* fs.readFileString(request.yieldLane ?? '').pipe(Effect.orElseSucceed(() => ''))
            const host = workerSshTarget.get(workerId) ?? workerId

            return text.split('\n').some(line => {
              if (line.trim() === '' || line.startsWith('idle')) return false
              const [lineHost = '', , lines = ''] = line.split('\t')
              if (lineHost !== host && lineHost !== workerId) return false
              return lines.trim() !== ''
            })
          })
  const queue = yield* runShardQueue({
    workers: connections.map(connection => ({ workerId: connection.worker.workerId, slots: connection.worker.slots })),
    tasks: jobEntries.map(entry => ({ label: entry.label, shard: entry.shard })),
    busyBackoffMs: workerBusyBackoffMs,
    busyGiveUpMs: configured.workerBusyGiveUpMs,
    unavailable,
    attempt: ({ task, workerId }) =>
      runShardOnWorker({
        shard: task.shard,
        workerId,
        job: jobByKey.get(taskKey(task.label, task.shard)) ?? [],
      }),
  })
  yield* Effect.forEach(
    connections,
    connection => kernel.invoke(fleetDrain, { workerId: connection.worker.workerId, timeoutMs: 0, confirm: true }).pipe(Effect.ignore),
    {
      concurrency: 'unbounded',
    },
  )
  const stopped = yield* Effect.forEach(
    connections,
    connection =>
      connection.ssh.exitCode.pipe(
        Effect.timeoutOrElse({ duration: '10 seconds', orElse: () => new RemoteTestFailure({ message: 'worker did not stop after drain', hint: sshHint }) }),
        Effect.map(code => ({ workerId: connection.worker.workerId, code })),
        Effect.result,
      ),
    { concurrency: 'unbounded' },
  )
  // Every job failed before starting (a disk floor, a dropped link): nothing ran, which is the same as no answer. A
  // fleet that stayed busy through its give-up stretch is the same case, so `--allow-local` gets its run here.
  if (jobEntries.length > 0 && queue.runs.length === 0 && queue.missing.length === jobEntries.length) {
    const reasons = [...new Set(queue.missing.map(missing => missing.message))]
    return yield* runHere({
      request,
      reason: `${reasons.join('; ')}${queue.busyThroughout === true ? ` (no free slot within ${String(configured.workerBusyGiveUpMs / 1000)}s)` : ''}`,
      workersTried: connections.map(connection => connection.worker.workerId),
      contextHint: sshHint,
      allowLocal,
      root,
    })
  }
  let exitCode = 0
  for (const label of labels) {
    const mine = queue.runs.filter(completed => completed.task.label === label)
    const runs: Array<ShardRun> = mine.map(completed => ({
      ...completed.value,
      workerId: completed.workerId,
      shard: completed.task.shard,
      reroutedFrom: completed.movedFrom,
    }))
    const failures: Array<ShardFailure> = queue.missing
      .filter(missing => missing.task.label === label)
      .map(missing => ({ shard: missing.task.shard, workerId: missing.workerId, message: missing.message }))
    const expected = jobEntries.filter(entry => entry.label === label).map(entry => entry.shard)
    const merged = mergeShardRuns({ project: label, runs, failures, unconnected, expected })
    for (const line of merged.lines) yield* Console.error(line)
    if (exitCode === 0) exitCode = merged.exitCode
  }
  if (request.stateFile !== undefined && hasTests) {
    const finished = queue.runs
      .filter(completed => completed.task.label === testProject)
      .map(completed => ({ shard: completed.task.shard, reds: completed.value.reds ?? [] }))
    const missing = queue.missing.filter(entry => entry.task.label === testProject).map(entry => ({ shard: entry.task.shard, message: entry.message }))
    const next = advanceBaselineState({ prior, total: totalShards, finished, missing })
    yield* fs.makeDirectory(path.dirname(request.stateFile), { recursive: true })
    yield* fs.writeFileString(request.stateFile, formatBaselineState(next))
    yield* Console.error(
      next.missing.length === 0
        ? `[remote] ${testProject}: every shard has a summary (${String(next.reds.length)} red); partial result written to ${request.stateFile}`
        : `[remote] ${testProject}: ${String(next.missing.length)} of ${String(next.total)} shards missing (${next.missing.join(', ')}), ${String(next.reds.length)} red from finished shards; partial result written to ${request.stateFile}`,
    )
    if (next.missing.length > 0 && exitCode === 0) exitCode = 1
  }
  yield* Console.error(
    `[remote] ${jobEntries.length} job${jobEntries.length === 1 ? '' : 's'} in ${((performance.now() - started) / 1000).toFixed(1)}s (queue, snapshot + run)`,
  )
  for (const worker of stopped) {
    if (worker._tag === 'Failure') return yield* new RemoteTestFailure({ message: `${errorReason(worker.failure)}`, hint: sshHint })
    if (worker.success.code !== 0)
      return yield* new RemoteTestFailure({ message: `SSH cleanup on ${worker.success.workerId} returned ${worker.success.code}`, hint: sshHint })
  }
  if (identity !== undefined && exitCode === 0) {
    const stamp = yield* PreflightStamp.write({ root, identity, steps: labels })
    yield* Console.error(`[preflight] green: stamped ${path.relative(root, stamp)}`)
  }

  return exitCode
})

const platform = Layer.mergeAll(NodeServices.layer, NodeCrypto.layerDigest, NodeCrypto.layerSecureRandom)
NodeRuntime.runMain(
  program.pipe(
    Effect.scoped,
    Effect.tap(code =>
      Effect.sync(() => {
        process.exitCode = code
      }),
    ),
    Effect.tapError(error => Console.error('hint' in error ? `${error.message}\n${error.hint}` : `${error.message}\n${sshHint}`)),
    Effect.provide(platform),
  ),
  { disableErrorReporting: true },
)
