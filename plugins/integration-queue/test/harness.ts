import { layerSqlite } from '@notrecode/events-bus'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { makeInboxPlugin } from '@notrecode/inbox'
import { contribute } from '@notrecode/kernel/contribution'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { human } from '@notrecode/kernel-test/invocation'
import { eventsPublish, eventsRecent, eventsWatch } from '@notrecode/mcp/contracts/events'
import { projectChecksPlugin } from '@notrecode/project-checks'
import { type CheckDefinition, checksRun } from '@notrecode/project-checks/contracts'
import { runsPlugin } from '@notrecode/runs'
import { runsWatch, RunStates } from '@notrecode/runs/contracts'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { threadsPlugin } from '@notrecode/threads'
import { messagesSend, ThreadsStorageFailure, threadsCreate } from '@notrecode/threads/contracts'
import { ShellJobs, toolsCorePlugin, Workspace } from '@notrecode/tools-core'
import { workspacePlugin } from '@notrecode/workspace'
import { workspacesCreate, workspacesSnapshot } from '@notrecode/workspace/contracts'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { Deferred, Effect, FileSystem, Layer, Path, Stream, Tracer } from 'effect'
import { SqlClient } from 'effect/sql'
// The mcp event hub, taken from its module rather than from `@notrecode/mcp`, which needs the runtime's `Secrets` layer.
import { makeEventHub } from '../../mcp/src/events.ts'
import { type IntegrationEntry, type IntegrationQueueOptions, integrationsWatch, isSettled } from '../src/contracts.ts'
import { integrationQueuePlugin } from '../src/index.ts'
import { queueNotificationKinds } from '../src/notification.ts'
import { makeEntryStore } from '../src/store.ts'
import { readyFolder, withoutMaintenance } from '@notrecode/kernel-test/ready-folder'

/**
 * The jj-and-kernel fixture both integration-queue suites drive: a real project repository per test, a kernel with
 * runs, threads, jj workspaces, the file/shell tools, project checks and the queue itself.
 */
const installationRoot = '/notrecode-installation'
const jjEnvironment = { JJ_USER: 'Notrecode Test', JJ_EMAIL: 'test@notrecode.local' }
export const gitEnvironment = {
  ...jjEnvironment,
  GIT_AUTHOR_NAME: 'Notrecode Test',
  GIT_AUTHOR_EMAIL: 'test@notrecode.local',
  GIT_COMMITTER_NAME: 'Notrecode Test',
  GIT_COMMITTER_EMAIL: 'test@notrecode.local',
  GIT_ALLOW_PROTOCOL: 'file',
}

export const alice = human('alice', { correlationId: 'test' })
export const asThread = (thread: string): Invocation => ({ ...alice, scope: { thread } })

/** The absolute path of an installed binary: a spawned command gets one, which keeps these tests fast on Nix. */
export const executable = (name: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    for (const directory of (globalThis.process.env.PATH ?? '').split(':')) {
      if (directory.length === 0) continue
      const candidate = path.join(directory, name)
      if (yield* fs.exists(candidate).pipe(Effect.orElseSucceed(() => false))) return candidate
    }
    return yield* Effect.die(new Error(`${name} is not installed on PATH`))
  }).pipe(Effect.provide(NodeServices.layer))

/** `jj --no-pager <args>` in `cwd`, with the test identity in the child environment. Dies on a non-zero exit. */
export const jj = (command: string, args: ReadonlyArray<string>, cwd: string) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make(command, ['--no-pager', '--color', 'never', ...args], { cwd, env: jjEnvironment, extendEnv: true }),
        )
        const [exitCode, stdout] = yield* Effect.all([handle.exitCode, Stream.mkString(Stream.decodeText(handle.stdout))], { concurrency: 2 })
        if (Number(exitCode) !== 0) return yield* Effect.die(new Error(`jj ${args.join(' ')} exited ${Number(exitCode)}: ${stdout}`))

        return stdout.trim()
      }),
    )
  })

/** `git <args>` in `cwd`, with the test identity in the child environment. Dies on a non-zero exit. */
export const git = (command: string, args: ReadonlyArray<string>, cwd: string) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(ChildProcess.make(command, args, { cwd, env: gitEnvironment, extendEnv: true }))
        const [exitCode, stdout] = yield* Effect.all([handle.exitCode, Stream.mkString(Stream.decodeText(handle.stdout))], { concurrency: 2 })
        if (Number(exitCode) !== 0) return yield* Effect.die(new Error(`git ${args.join(' ')} exited ${Number(exitCode)}: ${stdout}`))

        return stdout.trim()
      }),
    )
  })

/** One kernel on `filename`: runs, threads, jj workspaces, the file/shell tools, project checks and the queue. */
/** `declared` is the project's checks (project-checks config); the queue's own `checks` option names ids, so they differ. */
export const boot = (
  input: {
    readonly filename: string
    readonly declared?: ReadonlyArray<CheckDefinition>
    /** Load a checks plugin that dies in `checks.run`, to prove a crash is not "no checks declared". */
    readonly checksCrash?: boolean | undefined
    /** Load a thread store whose `messages.send` fails, to prove a recovery that cannot be posted is logged. */
    readonly messagesFail?: boolean | undefined
    /** Load the center with this queue's kind, to prove a parked entry still reaches the person who asked. */
    readonly inbox?: boolean | undefined
    /** Load the mcp event seam (`events.watch`/`recent`/`publish` on one hub), to prove a parked entry publishes. */
    readonly events?: boolean | undefined
    /** Put the event bus in the database file, as every process of one home does: two boots on `filename` then hear each other. */
    readonly sharedBus?: boolean | undefined
  } & IntegrationQueueOptions,
) =>
  Effect.gen(function* () {
    const command = yield* executable('jj')
    const git = yield* executable('git')
    const { filename, declared, checksCrash, messagesFail, inbox, events, sharedBus, ...options } = input
    // Built for the whole test, not around this effect: a layer provided to `boot` closes its connection when it returns.
    const services = yield* Layer.build(SqlitePlatform.node({ filename }))
    const plugins = [
      runsPlugin(),
      threadsPlugin,
      workspacePlugin({ command, git: { command: git }, environment: gitEnvironment }),
      toolsCorePlugin(),
      projectChecksPlugin(declared === undefined ? {} : { checks: [...declared] }),
      ...(checksCrash === true ? [crashingChecksPlugin] : []),
      ...(messagesFail === true ? [brokenMessagesPlugin] : []),
      ...(inbox === true ? [makeInboxPlugin({ notificationKinds: [...queueNotificationKinds] })] : []),
      ...(events === true ? [eventHubPlugin()] : []),
      integrationQueuePlugin(options),
    ]
    if (sharedBus !== true) return yield* makeKernelWithBus(plugins).pipe(Effect.provideContext(services))
    const shared = yield* Layer.build(Layer.provide(layerSqlite({ probeIntervalMs: 5 }), Layer.succeedContext(services)))

    return yield* makeKernel(plugins).pipe(Effect.provideContext(shared), Effect.provideContext(services))
  })

/** Every span an effect tree starts, by name: a fiber forked from it inherits the tracer, so a pump's own spans show. */
export const recordingTracer = () => {
  const spans: Array<string> = []
  return {
    spans,
    tracer: Tracer.make({
      span: options => {
        spans.push(options.name)
        return new Tracer.NativeSpan(options)
      },
    }),
  }
}

/** Every gate a batch run ran: the span's batch size and bisection depth, in the order the gates ran. */
export const gateTracer = () => {
  const spans: Array<Tracer.NativeSpan> = []
  return {
    gates: () => spans.map(span => ({ batch: span.attributes.get('batch'), depth: span.attributes.get('depth') })),
    tracer: Tracer.make({
      span: options => {
        const span = new Tracer.NativeSpan(options)
        if (options.name === 'integration queue gate') spans.push(span)
        return span
      },
    }),
  }
}

/** A thread store whose `messages.send` fails: the queue must log the unsent recovery, not drop it silently. */
const brokenMessagesPlugin = definePlugin({
  id: 'fixture-broken-messages',
  version: '1.0.0',
  setup: Effect.succeed([
    contribute(messagesSend).impl({
      name: 'broken',
      strength: 'force',
      run: () => Effect.fail(new ThreadsStorageFailure({ message: 'the thread store is read-only', hint: 'Fix the database file.' })),
    }),
  ]),
})

/**
 * The mcp event seam as a plugin: one hub per boot, behind the three operations mcp contributes. Wired here instead of
 * loading `mcpPlugin`, which needs the runtime's `Secrets` layer, a dependency this test package does not carry.
 */
const eventHubPlugin = () => {
  const hub = makeEventHub({ retain: 64 })
  return definePlugin({
    id: 'events-hub',
    version: '1.0.0',
    operations: [eventsWatch, eventsRecent, eventsPublish],
    setup: Effect.succeed([
      contribute(eventsWatch).impl({ name: 'hub', run: hub.watch }),
      contribute(eventsRecent).impl({ name: 'hub', run: hub.recent }),
      contribute(eventsPublish).impl({ name: 'hub', run: hub.publish }),
    ]),
  })
}

/** A project-checks stand-in whose `checks.run` dies: the queue must refuse, never call it "nothing to check". */
const crashingChecksPlugin = definePlugin({
  id: 'fixture-crashing-checks',
  version: '1.0.0',
  setup: Effect.succeed([
    contribute(checksRun).impl({
      name: 'crashing',
      strength: 'force',
      run: () => Effect.die(new Error('the checks runner crashed')),
    }),
  ]),
})

/** The instant every seeded row is queued at: a fixed one, since the rows are read in insertion order (`rowid` breaks the tie). */
const seededAt = 1_700_000_000_000

/** A queued entry written straight to the table, for an id this test chose instead of one the queue minted. */
export const seededEntry = (input: { readonly id: string; readonly thread: string }): IntegrationEntry => ({
  id: input.id,
  thread: input.thread,
  project: 'proj',
  base: 'main',
  target: 'proj#main',
  status: 'queued',
  attempts: 0,
  runId: null,
  description: null,
  requestedBy: { id: 'alice', kind: 'human', installation: null },
  enqueuedAt: seededAt,
  startedAt: null,
  settledAt: null,
  checkRunId: null,
  conflicts: [],
  failedChecks: [],
  note: null,
})

/** Seeds entries through the queue's own store on the same database file the kernel reads. */
export const seedEntries = (filename: string, entries: ReadonlyArray<IntegrationEntry>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const store = makeEntryStore(yield* SqlClient.SqlClient)
      yield* Effect.forEach(entries, entry => store.insert(entry), { discard: true })
    }).pipe(Effect.provide(SqlitePlatform.node({ filename }))),
  )

/** Waits until the integration run `runId` is final: the recovery is logged inside the run, before it ends. */
export const runSettled = (kernel: KernelShape, runId: string) =>
  kernel.stream(runsWatch, { runId }).pipe(
    Stream.takeUntil(event => event.event._tag === 'Lifecycle' && RunStates.isTerminal(event.event.state)),
    Stream.runDrain,
  )

const copyRepository = readyFolder(
  root =>
    Effect.gen(function* () {
      const command = yield* executable('jj')
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      yield* jj(command, ['git', 'init'], root)
      yield* withoutMaintenance(path.join(root, '.git', 'config'))
      yield* fs.writeFileString(path.join(root, 'README.md'), 'base\n')
      yield* jj(command, ['describe', '-m', 'base'], root)
      yield* jj(command, ['bookmark', 'create', 'main', '-r', '@'], root)
      yield* jj(command, ['new'], root)
    }),
  { onFirstUse: true },
)

/** A project repository with a `main` bookmark and an empty working-copy change on top of it. */
export const initRepo = Effect.gen(function* () {
  const command = yield* executable('jj')
  const fs = yield* FileSystem.FileSystem
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-repo-' })
  // A thread workspace defaults to the sibling `<root>-threads`, and a bare `origin` a test adds sits at
  // `<root>-origin.git`: neither is under the scoped temporary directory, so each is removed here.
  yield* Effect.addFinalizer(() =>
    Effect.forEach([`${root}-threads`, `${root}-origin.git`], directory => fs.remove(directory, { recursive: true, force: true }).pipe(Effect.ignore), {
      discard: true,
    }),
  )
  yield* copyRepository(root)

  return { root, command }
})

export const database = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path

  return path.join(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-integration-queue-' }), 'queue.db')
})

/** A thread with a workspace branched from `root`, its file changed and snapshotted under `message`. */
export const preparedThread = (
  kernel: KernelShape,
  input: { readonly root: string; readonly title: string; readonly file: string; readonly content: string; readonly message: string },
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const thread = yield* kernel.invoke(threadsCreate, { title: input.title })
    const workspace = yield* kernel.invoke(workspacesCreate, { thread: thread.id, project: input.root }).pipe(withInvocation(asThread(thread.id)))
    yield* fs.writeFileString(path.join(workspace.path, input.file), input.content)
    yield* kernel.invoke(workspacesSnapshot, { thread: thread.id, message: input.message }).pipe(withInvocation(asThread(thread.id)))

    return { id: thread.id, workspace: workspace.path }
  })

interface Watched {
  readonly latest: ReadonlyMap<string, IntegrationEntry>
  /** One entry per target that had two batches running at once; empty when the claim holds. */
  readonly overlaps: ReadonlyArray<string>
}

/**
 * Follows `integrations.watch` until `count` entries exist and all settled, remembering every transition. `ready`
 * completes once the collector has started, so a test enqueues after that instead of sleeping. The watch re-sends the
 * current rows when it subscribes, so a transition that happened in between is not lost.
 */
const watchUntilSettled = (kernel: KernelShape, count: number, ready: Deferred.Deferred<void>) => {
  const latest = new Map<string, IntegrationEntry>()
  /** Every entry still running, and the batch run that holds it: two batches on one target is the bug this looks for. */
  const active = new Map<string, { readonly target: string; readonly runId: string }>()
  const overlaps: Array<string> = []
  const batchesOf = () => {
    const batches = new Map<string, Set<string>>()
    for (const current of active.values()) {
      const runs = batches.get(current.target) ?? new Set<string>()
      runs.add(current.runId)
      batches.set(current.target, runs)
    }
    return batches
  }
  const started = Stream.fromEffect(Deferred.succeed(ready, void 0).pipe(Effect.ignore)).pipe(Stream.drain)
  const changes = kernel.stream(integrationsWatch, {}).pipe(
    Stream.takeUntil(entry => {
      latest.set(entry.id, entry)
      if (entry.status === 'running') active.set(entry.id, { target: entry.target, runId: entry.runId ?? entry.id })
      else active.delete(entry.id)
      for (const [target, runs] of batchesOf()) if (runs.size > 1) overlaps.push(`${target}: ${[...runs].join(', ')}`)
      return latest.size >= count && [...latest.values()].every(current => isSettled(current.status))
    }),
  )
  return Stream.concat(started, changes).pipe(Stream.runDrain, Effect.as({ latest, overlaps } satisfies Watched))
}

/** Starts the collector, waits until it runs, then lets the test enqueue. */
export const collect = (kernel: KernelShape, count: number) =>
  Effect.gen(function* () {
    const ready = yield* Deferred.make<void>()
    const fiber = yield* Effect.forkChild(watchUntilSettled(kernel, count, ready), { startImmediately: true })
    yield* Deferred.await(ready)

    return fiber
  })

/** The host's platform services plus the two services tools-core needs. */
export const platform = Layer.mergeAll(NodeServices.layer, Workspace.layer(installationRoot), ShellJobs.layer)
