import { assert, describe, it } from '@effect/vitest'
import { layerSqlite } from '@notrecode/events-bus'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { invoke, Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import { Host } from '@notrecode/host'
import { withInvocation } from '@notrecode/kernel/invocation'
import { DrivingSettings, HostLifetime } from '@notrecode/runtime-contracts/services'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Clock, Context, Deferred, Effect, Fiber, FileSystem, Layer, Option, Ref, Schedule, Schema, Stream } from 'effect'
import { SqlClient } from 'effect/sql'
import { runsHostHeld, runsTakeHeld } from '@notrecode/runtime-contracts/held-runs'
import { activity, awaitEvent, awaitTimer, runKind } from '../src/authoring.ts'
import {
  runsApprove,
  runsCancel,
  runsCompensate,
  runsDecideMany,
  runsGet,
  runsHandover,
  runsPlugin,
  runsRecover,
  runsReject,
  runsResume,
  runsStart,
  runsWatch,
  type RunsOptions,
} from '../src/index.ts'
import { fileLines, fixtureAppend, linesPlugin, platform, scratch, type Services } from './fixtures.ts'

const AppendResult = Schema.Struct({ idempotencyKey: Schema.String, outcome: Schema.Literals(['appended', 'reconciled']) })

/** Holds the drive before line `B` until the test opens it, in whichever process drives the run. */
const gateAtB = Effect.gen(function* () {
  const reached = yield* Deferred.make<void>()
  const open = yield* Deferred.make<void>()
  const plugin = definePlugin({
    id: 'fixture-gate',
    version: '1.0.0',
    setup: Effect.succeed([
      contribute(fixtureAppend).around({
        name: 'gate',
        band: 'outermost',
        wrap: next => input =>
          input.line === 'B' ? Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(open)), Effect.andThen(next(input))) : next(input),
      }),
    ]),
  })

  return { plugin, reached: Deferred.await(reached), open: Deferred.succeed(open, undefined) }
})

const fileExists = (file: string) => Effect.flatMap(FileSystem.FileSystem, fs => fs.exists(file))

type Lifetime = typeof HostLifetime.Service

/** What `notre serve` and the shared terminal server say of themselves. */
const server: Lifetime = { recoverRuns: true, takesRuns: true }
/** What the CLI says of a one-shot command; whether a server is live is read from the home. */
const shortCommand: Lifetime = { submitOnly: true, recoverRuns: false, takesRuns: false }
/** A REPL, a TUI or a turn a person waits for: beside a live server it still drives what it starts. */
const foreground: Lifetime = { submitOnly: false, recoverRuns: false, takesRuns: undefined }

const plainProject = '/work/plain'
/** Sets `approvals.mode: ask` in its own `.notrecode/`; every other folder runs under the installation's `full-access`. */
const strictProject = '/work/strict'
/** Its settings cannot be read. */
const brokenProject = '/work/broken'
/** Sets nothing itself; the server's own folder is the one with other settings. */
const bareProject = '/work/bare'
const approvalsIn = (project: string) => (project === strictProject ? 'ask' : 'full-access')

const drivingIn = (booted: string): typeof DrivingSettings.Service => ({
  project: booted,
  applied: Effect.succeed(approvalsIn(booted)),
  trusted: () => Effect.succeed(true),
  differs: ({ project, applied }) =>
    Effect.succeed(
      project === brokenProject
        ? { why: 'its settings could not be read', unread: true, untrusted: false }
        : project === bareProject && (applied !== undefined || booted !== bareProject)
          ? { why: `it runs with plugins.builtin.tools from ${booted}, which ${project} does not set`, unread: false, untrusted: false }
          : project === plainProject || approvalsIn(project) === (applied === undefined ? approvalsIn(booted) : applied)
            ? undefined
            : { why: `its approvals are ${approvalsIn(project)} (approvals.mode)`, unread: false, untrusted: false },
    ),
})

/** The caller works in `project`: a run it starts records that project. */
const from = (project: string) => withInvocation({ participant: { id: 'bea', kind: 'human' }, scope: { project }, correlationId: 'command' })

/** One process on the home: its own connection, and the event bus every process of the home shares. */
const process = (options: {
  readonly db: string
  readonly lifetime: Lifetime
  readonly plugins?: ReadonlyArray<Plugin<Services>>
  /** The version of the plugin that holds the `fixture.lines` body: a run pinned on another one cannot run here. */
  readonly lines?: string
  /** The project this process booted in: its settings are the ones it applies. */
  readonly project?: string
  readonly driving?: typeof DrivingSettings.Service
  readonly runs?: RunsOptions
  /** Orders the statements of the process, which still run on the real database. */
  readonly statements?: (client: SqlClient.SqlClient) => SqlClient.SqlClient
}) =>
  Effect.gen(function* () {
    const opened = yield* Layer.build(SqlitePlatform.node({ filename: options.db }))
    const storage =
      options.statements === undefined ? opened : Context.add(opened, SqlClient.SqlClient, options.statements(Context.get(opened, SqlClient.SqlClient)))
    const bus = yield* Layer.build(Layer.provide(layerSqlite({ probeIntervalMs: 5 }), Layer.succeedContext(storage)))
    const plugins: ReadonlyArray<Plugin<Services>> = [
      runsPlugin({ pollInterval: '10 millis', ...options.runs }),
      linesPlugin(options.lines === undefined ? {} : { version: options.lines }),
      ...(options.plugins ?? []),
    ]
    const kernel = yield* makeKernel(plugins).pipe(
      Effect.provideService(HostLifetime, options.lifetime),
      Effect.provideService(DrivingSettings, options.driving ?? drivingIn(options.project ?? plainProject)),
      Effect.provideContext(bus),
      Effect.provideContext(storage),
    )

    return { kernel, sql: SqlClient.SqlClient.pipe(Effect.provideContext(storage)) }
  })

/** Gives a held run's lease back only once the timer loop has read the run with that lease on it. */
const leaseReadBeforeItIsFreed = Effect.gen(function* () {
  const read = yield* Deferred.make<void>()
  let held = false

  return (client: SqlClient.SqlClient) =>
    new Proxy(client, {
      apply: (target, _, [parts, ...values]: [TemplateStringsArray, ...Array<unknown>]) => {
        const statement = target(parts, ...values)
        // `sql('name')` quotes an identifier: a string, no statement.
        const text = Array.isArray(parts) ? parts.join('?') : ''
        if (text.includes('SET held_again_at =')) return Effect.tap(statement, () => Effect.sync(() => (held = true)))
        if (text.includes('SELECT MIN(due)')) return Effect.suspend(() => (held ? Effect.tap(statement, () => Deferred.succeed(read, undefined)) : statement))
        if (text.includes('SET owner = NULL, lease_until = NULL'))
          return Effect.suspend(() => (held ? Effect.andThen(Deferred.await(read), statement) : statement))

        return statement
      },
    })
})

const reaches = (kernel: KernelShape, state: string) =>
  kernel.stream(runsWatch, { runId: 'run-1' }).pipe(
    Stream.filter(entry => entry.event._tag === 'Lifecycle' && entry.event.state === state),
    Stream.runHead,
    Effect.timeout('8 seconds'),
  )

/** A run that waits for an approval, started on `lines` by a terminal that has ended. */
const parkedOn = (options: { readonly db: string; readonly file: string; readonly lines: string }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const ended = yield* process({ db: options.db, lifetime: foreground, lines: options.lines })
      const start = { kind: 'fixture.lines', input: { path: options.file, lines: ['deploy'] }, runId: 'run-1' }
      assert.strictEqual((yield* ended.kernel.invoke(runsStart, start)).state, 'waitingApproval')
    }),
  )

/** `run-1`, written down for `project` by a server that ended before it drove it: a recovery pass of the next one takes it. */
const leftBy = (
  options: { readonly db: string; readonly plugins: ReadonlyArray<Plugin<Services>> },
  start: Pick<typeof runsStart.input.Type, 'kind' | 'input' | 'threadId'>,
  project: string,
) =>
  Effect.scoped(
    Effect.flatMap(process({ ...options, lifetime: server }), ended =>
      ended.kernel.invoke(runsStart, { ...start, runId: 'run-1', deferDrive: true }).pipe(from(project)),
    ),
  )

const signalsOf = (sql: Effect.Effect<SqlClient.SqlClient>) =>
  Effect.flatMap(sql, client => client`SELECT kind, consumed_at IS NOT NULL AS applied FROM run_signals WHERE run_id = 'run-1'`)

/** How often the run was claimed, and how many of those claims were a recovery. */
const claimsOf = (sql: Effect.Effect<SqlClient.SqlClient>) =>
  Effect.flatMap(sql, client => Effect.map(client`SELECT epoch, redrives FROM runs WHERE run_id = 'run-1'`, rows => rows[0]))

class ThreadUnreadable extends Schema.TaggedError<ThreadUnreadable>()('ThreadUnreadable', {}) {}

/** A thread read that fails the first `failures` times it is made, and then answers a thread of `plainProject`. */
const threadReads = (failures: number) =>
  Effect.gen(function* () {
    const reads = yield* Ref.make(0)
    const threadsGet = defineOperation({
      id: 'threads.get',
      kind: 'query',
      description: 'Reads one thread.',
      input: Schema.Struct({ thread: Schema.String }),
      output: Schema.Struct({ project: Schema.String }),
      error: ThreadUnreadable,
    })
    const plugin = definePlugin({
      id: 'fixture-threads',
      version: '1.0.0',
      operations: [threadsGet],
      setup: Effect.succeed([
        contribute(threadsGet).impl({
          name: 'fails-first',
          run: () =>
            Effect.flatMap(
              Ref.updateAndGet(reads, count => count + 1),
              (count): Effect.Effect<{ readonly project: string }, ThreadUnreadable> =>
                count <= failures ? Effect.fail(new ThreadUnreadable()) : Effect.succeed({ project: plainProject }),
            ),
        }),
      ]),
    })

    return { plugin, reads: Ref.get(reads) }
  })

/** `fixture.nap` waits for a durable timer, then appends one line. */
const napPlugin = definePlugin({
  id: 'fixture-nap',
  version: '1.0.0',
  setup: Effect.succeed([
    ...runKind({
      kind: 'fixture.nap',
      description: 'Waits for a durable timer.',
      input: Schema.Struct({ millis: Schema.Number }),
      output: Schema.Struct({ firedAt: Schema.Number }),
      run: input => awaitTimer({ duration: `${input.millis} millis` }),
    }),
  ]),
})

/** `fixture.undoable` appends one line that its undo answers with another, then waits for an event. */
const undoablePlugin = definePlugin({
  id: 'fixture-undoable',
  version: '1.0.0',
  setup: Effect.succeed([
    ...runKind({
      kind: 'fixture.undoable',
      description: 'Does one step that can be undone, then waits.',
      input: Schema.Struct({ path: Schema.String }),
      output: Schema.Struct({}),
      run: ({ path }) =>
        activity('line:done', ({ idempotencyKey }) => invoke(fixtureAppend, { path, line: 'done', idempotencyKey }), {
          output: AppendResult,
          compensate: (_, { idempotencyKey }) => invoke(fixtureAppend, { path, line: 'undone', idempotencyKey }),
        }).pipe(Effect.andThen(awaitEvent('never')), Effect.as({})),
    }),
  ]),
})

describe('a short command beside a live server', () => {
  it.live('starts a run that the server drives once, and its exit takes nothing down', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      const gate = yield* gateAtB
      const live = yield* process({ db, lifetime: server, plugins: [gate.plugin] })
      yield* Effect.scoped(
        Effect.gen(function* () {
          const command = yield* process({ db, lifetime: shortCommand, plugins: [gate.plugin] })
          const start = { kind: 'fixture.lines', input: { path: file, lines: ['A', 'B'] }, runId: 'run-1' }
          // What `agent.run` does for a mail's wake: write the turn down, answer, and start it on a fork.
          assert.strictEqual((yield* command.kernel.invoke(runsStart, { ...start, deferDrive: true })).state, 'queued')
          const fork = yield* Effect.forkChild(command.kernel.invoke(runsStart, start))
          yield* gate.reached.pipe(Effect.timeout('8 seconds'))
          // The command is done and its process ends, while the run is in the middle of its work.
          yield* Fiber.interrupt(fork)
        }),
      )
      assert.strictEqual((yield* live.kernel.invoke(runsGet, { runId: 'run-1' })).state, 'running')
      assert.deepInclude(yield* claimsOf(live.sql), { epoch: 1, redrives: 0 })
      yield* gate.open
      yield* reaches(live.kernel, 'completed')
      assert.deepInclude(yield* claimsOf(live.sql), { epoch: 1, redrives: 0 })
      assert.strictEqual((yield* fileLines(file)).length, 2)
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('that waits for its run gets the result the server reached', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      const live = yield* process({ db, lifetime: server })
      const command = yield* process({ db, lifetime: shortCommand })
      const run = yield* command.kernel
        .invoke(runsStart, { kind: 'fixture.lines', input: { path: file, lines: ['A'] }, runId: 'run-1' })
        .pipe(Effect.timeout('8 seconds'))
      assert.strictEqual(run.state, 'completed')
      assert.deepInclude(yield* claimsOf(live.sql), { epoch: 1, redrives: 0 })
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('starting and exiting beside a run that has just started leaves it its claim', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      const gate = yield* gateAtB
      const live = yield* process({ db, lifetime: server, plugins: [gate.plugin] })
      const driving = yield* Effect.forkChild(
        live.kernel.invoke(runsStart, { kind: 'fixture.lines', input: { path: file, lines: ['A', 'B'] }, runId: 'run-1' }),
      )
      yield* gate.reached
      yield* Effect.scoped(
        Effect.gen(function* () {
          const command = yield* process({ db, lifetime: shortCommand, plugins: [gate.plugin] })
          const refused = yield* Effect.flip(command.kernel.invoke(runsResume, { runId: 'run-1' }))
          assert.strictEqual(refused._tag, 'RunStateConflict')
          assert.include('hint' in refused ? refused.hint : '', 'notre runs resume run-1')
        }),
      )
      assert.deepInclude(yield* claimsOf(live.sql), { epoch: 1, redrives: 0 })
      yield* gate.open
      assert.strictEqual((yield* Fiber.join(driving)).state, 'completed')
      assert.deepInclude(yield* claimsOf(live.sql), { epoch: 1, redrives: 0 })
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('answers and cancels parked runs through the server', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      const live = yield* process({ db, lifetime: server })
      yield* live.kernel.invoke(runsStart, { kind: 'fixture.lines', input: { path: file, lines: ['deploy', 'deploy again'] }, runId: 'run-1' })
      const command = yield* process({ db, lifetime: shortCommand })
      const before = yield* claimsOf(live.sql)
      yield* command.kernel.invoke(runsApprove, { runId: 'run-1' })
      // The second approval: the server took the first answer and drove on to the next wait.
      const parked = yield* command.kernel.invoke(runsGet, { runId: 'run-1' })
      assert.strictEqual(parked.state, 'waitingApproval')
      assert.deepStrictEqual((yield* fileLines(file)).length, 1)
      assert.strictEqual((yield* command.kernel.invoke(runsCancel, { runId: 'run-1' })).run.state, 'cancelled')
      assert.notDeepEqual(yield* claimsOf(live.sql), before)
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('loses no run when the server dies before it takes it: the next server drives it as its first drive', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      yield* Effect.scoped(
        Effect.gen(function* () {
          // A server that said it takes runs and was killed since: its row stays and nobody reads the notice.
          const killed = yield* process({ db, lifetime: server })
          const sql = yield* killed.sql
          yield* sql`INSERT INTO run_takers (taker, pid, seen_at) VALUES ('killed', ${(yield* Host).pid}, ${yield* Clock.currentTimeMillis})`
        }),
      )
      yield* Effect.scoped(
        Effect.gen(function* () {
          const command = yield* process({ db, lifetime: shortCommand })
          const start = { kind: 'fixture.lines', input: { path: file, lines: ['A'] }, runId: 'run-1' }
          yield* command.kernel.invoke(runsStart, { ...start, deferDrive: true })
          yield* Fiber.interrupt(yield* Effect.forkChild(command.kernel.invoke(runsStart, start)))
          assert.deepInclude(yield* claimsOf(command.sql), { epoch: 0, redrives: 0 })
        }),
      )
      const restarted = yield* process({ db, lifetime: server })
      yield* restarted.kernel.invoke(runsRecover, {})
      yield* reaches(restarted.kernel, 'completed')
      assert.deepInclude(yield* claimsOf(restarted.sql), { epoch: 1, redrives: 0 })
      assert.strictEqual((yield* fileLines(file)).length, 1)
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('drives its run itself once no server is left', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      yield* Effect.scoped(process({ db, lifetime: server }))
      const command = yield* process({ db, lifetime: shortCommand })
      const run = yield* command.kernel.invoke(runsStart, { kind: 'fixture.lines', input: { path: file, lines: ['A'] }, runId: 'run-1' })
      assert.strictEqual(run.state, 'completed')
      assert.deepInclude(yield* claimsOf(command.sql), { epoch: 1, redrives: 0 })
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  for (const [kind, answer, state, lines] of [
    ['approve', (kernel: KernelShape) => kernel.invoke(runsApprove, { runId: 'run-1' }), 'completed', 1],
    ['reject', (kernel: KernelShape) => kernel.invoke(runsReject, { runId: 'run-1' }), 'failed', 0],
  ] as const) {
    it.live(`with no server running, its ${kind} is recorded and it drives the run on itself`, () =>
      Effect.gen(function* () {
        const { db, file } = yield* scratch
        yield* Effect.scoped(
          Effect.gen(function* () {
            const live = yield* process({ db, lifetime: server })
            yield* live.kernel.invoke(runsStart, { kind: 'fixture.lines', input: { path: file, lines: ['deploy'] }, runId: 'run-1' })
          }),
        )
        const command = yield* process({ db, lifetime: shortCommand })
        const answered = yield* answer(command.kernel)
        assert.isTrue(answered.recorded)
        assert.strictEqual(answered.run.state, state)
        assert.deepStrictEqual(yield* signalsOf(command.sql), [{ kind, applied: 1 }])
        assert.strictEqual((yield* fileExists(file)) ? (yield* fileLines(file)).length : 0, lines)
      }).pipe(Effect.scoped, Effect.provide(platform)),
    )

    it.live(`with no server running and other plugins, its ${kind} is refused, says to start the server, and stays open`, () =>
      Effect.gen(function* () {
        const { db, file } = yield* scratch
        yield* parkedOn({ db, file, lines: '2.0.0' })
        const command = yield* process({ db, lifetime: shortCommand })
        const refused = yield* Effect.result(answer(command.kernel))
        if (refused._tag !== 'Failure' || refused.failure._tag !== 'RunStateConflict') return assert.fail('expected RunStateConflict')
        assert.include(refused.failure.message, 'fixture-lines@2.0.0', 'the refusal names the missing plugin')
        assert.include(refused.failure.hint, '`notre serve`', 'and the command to run next')
        assert.deepStrictEqual(yield* signalsOf(command.sql), [], 'nothing was recorded')
        // Following the hint works: a server with the plugin is started, and the same command answers again.
        const live = yield* process({ db, lifetime: server, lines: '2.0.0' })
        const again = yield* process({ db, lifetime: shortCommand })
        assert.isTrue((yield* answer(again.kernel)).recorded)
        yield* reaches(live.kernel, state)
      }).pipe(Effect.scoped, Effect.provide(platform)),
    )
  }

  it.live('drives a run of a stricter project itself: the server would run it under looser settings', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      const gate = yield* gateAtB
      const live = yield* process({ db, lifetime: server })
      const command = yield* process({ db, lifetime: shortCommand, project: strictProject, plugins: [gate.plugin] })
      const driving = yield* Effect.forkChild(
        command.kernel.invoke(runsStart, { kind: 'fixture.lines', input: { path: file, lines: ['A', 'B'] }, runId: 'run-1' }).pipe(from(strictProject)),
      )
      // Only the command's kernel has the gate: the run reaching it is the command driving.
      yield* gate.reached.pipe(Effect.timeout('8 seconds'))
      assert.strictEqual((yield* live.kernel.invoke(runsRecover, {})).resumed.length, 0)
      yield* gate.open
      assert.strictEqual((yield* Fiber.join(driving)).state, 'completed')
      assert.deepInclude(yield* claimsOf(live.sql), { epoch: 1, redrives: 0 })
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('a run a command of a stricter project only wrote down says at once why no server takes it', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      const start = { kind: 'fixture.lines', input: { path: file, lines: ['A'] }, runId: 'run-1' }
      const live = yield* process({ db, lifetime: server })
      const command = yield* process({ db, lifetime: shortCommand, project: strictProject })
      yield* command.kernel.invoke(runsStart, { ...start, deferDrive: true }).pipe(from(strictProject))
      const written = yield* live.kernel.invoke(runsGet, { runId: 'run-1' })
      assert.strictEqual(written.state, 'queued')
      assert.include(written.reason ?? '', 'approvals.mode')
      assert.include(written.reason ?? '', `cd '${strictProject}' && notre runs resume run-1`)
      assert.isUndefined(written.held, 'nobody is asked while the command itself is about to drive it')
      // The command lives on and drives it: the reason goes with its claim.
      const done = yield* command.kernel.invoke(runsStart, start).pipe(from(strictProject))
      assert.strictEqual(done.state, 'completed')
      assert.notInclude(done.reason ?? '', 'waits')
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  for (const [project, why, plain] of [
    [strictProject, 'approvals.mode', 'This project has other settings than this server, so this run was not started here.'],
    [bareProject, 'plugins.builtin.tools', 'This project has other settings than this server, so this run was not started here.'],
    [brokenProject, 'could not be read', "This project's settings could not be checked, so this run was not started yet."],
  ] as const)
    it.live(`leaves a run of ${project} waiting when it dies: a restarted server does not take it back, and says why`, () =>
      Effect.gen(function* () {
        const { db, file } = yield* scratch
        const start = { kind: 'fixture.lines', input: { path: file, lines: ['A'] }, runId: 'run-1' }
        yield* Effect.scoped(
          Effect.gen(function* () {
            const command = yield* process({ db, lifetime: shortCommand, project })
            yield* command.kernel.invoke(runsStart, { ...start, deferDrive: true }).pipe(from(project))
          }),
        )
        const restarted = yield* process({ db, lifetime: server })
        const report = yield* restarted.kernel.invoke(runsRecover, {})
        assert.deepStrictEqual(
          report.parked.map(parked => [parked.runId, parked.project]),
          [['run-1', project]],
        )
        const waiting = yield* restarted.kernel.invoke(runsGet, { runId: 'run-1' })
        assert.strictEqual(waiting.state, 'queued')
        assert.include(waiting.reason ?? '', why)
        assert.include(waiting.reason ?? '', `cd '${project}' && notre runs resume run-1`)
        assert.deepStrictEqual(waiting.held, {
          needsYou: project !== brokenProject,
          why: plain,
          command: `cd '${project}' && notre runs resume run-1`,
          project,
          untrusted: false,
        })
        const said = yield* restarted.kernel.stream(runsWatch, { runId: 'run-1' }).pipe(
          Stream.filter(entry => entry.event._tag === 'Lifecycle' && entry.event.held !== undefined),
          Stream.runHead,
          Effect.timeout('8 seconds'),
        )
        assert.isTrue(Option.isSome(said), 'the thread is told that the run waits')
        assert.deepInclude(yield* claimsOf(restarted.sql), { epoch: 0, redrives: 0 })
        const refused = yield* Effect.flip(restarted.kernel.invoke(runsResume, { runId: 'run-1' }))
        assert.strictEqual(refused._tag, 'RunStateConflict')
        assert.isFalse(yield* fileExists(file), 'nothing of it ran')

        // The one next step the reason names, in the project itself, beside the same server.
        const own = yield* process({ db, lifetime: shortCommand, project })
        if (project !== brokenProject) {
          const done = yield* own.kernel.invoke(runsResume, { runId: 'run-1' }).pipe(from(project))
          assert.strictEqual(done.state, 'completed')
          assert.notInclude(done.reason ?? '', 'waits')
          assert.isUndefined(done.held, 'the hold is over with the claim')
        } else assert.strictEqual((yield* restarted.kernel.invoke(runsCancel, { runId: 'run-1' })).run.state, 'cancelled')
      }).pipe(Effect.scoped, Effect.provide(platform)),
    )

  it.live('a run of a project nobody trusts yet waits, and is checked again as soon as a person trusts it', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      const trusted = yield* Ref.make(false)
      const trustGrant = defineOperation({
        id: 'trust.grant',
        kind: 'mutation',
        description: 'Trusts one project.',
        input: Schema.Struct({ project: Schema.String }),
        output: Schema.Struct({}),
      })
      const trust = definePlugin({
        id: 'fixture-trust',
        version: '1.0.0',
        operations: [trustGrant],
        setup: Effect.succeed([contribute(trustGrant).impl({ name: 'grant', run: () => Effect.as(Ref.set(trusted, true), {}) })]),
      })
      // Left by an earlier process: a recovery pass leaves a run its own process has just written down to that starter.
      yield* Effect.scoped(
        Effect.gen(function* () {
          const command = yield* process({ db, lifetime: shortCommand, project: strictProject })
          yield* command.kernel
            .invoke(runsStart, { kind: 'fixture.lines', input: { path: file, lines: ['A'] }, runId: 'run-1', deferDrive: true })
            .pipe(from(strictProject))
        }),
      )
      const live = yield* process({
        db,
        lifetime: server,
        plugins: [trust],
        driving: {
          ...drivingIn(plainProject),
          differs: () =>
            Effect.map(Ref.get(trusted), known => (known ? undefined : { why: 'its .notrecode/config.json is not trusted', unread: false, untrusted: true })),
        },
      })
      assert.strictEqual((yield* live.kernel.invoke(runsRecover, {})).resumed.length, 0)
      assert.deepStrictEqual((yield* live.kernel.invoke(runsGet, { runId: 'run-1' })).held, {
        needsYou: true,
        why: 'This project has its own settings and is not trusted yet, so this run was not started here.',
        command: `cd '${strictProject}' && notre runs resume run-1`,
        project: strictProject,
        untrusted: true,
      })
      assert.isFalse(yield* fileExists(file), 'nothing of it ran before')
      yield* live.kernel.invoke(trustGrant, { project: strictProject })
      yield* reaches(live.kernel, 'completed')
      assert.deepInclude(yield* claimsOf(live.sql), { epoch: 1 })
      assert.strictEqual((yield* fileLines(file)).length, 1)
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('starts a run whose thread could not be read once by itself, and once', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      const threads = yield* threadReads(1)
      const live = yield* process({ db, lifetime: server, plugins: [threads.plugin] })
      const started = yield* live.kernel
        .invoke(runsStart, { kind: 'fixture.lines', input: { path: file, lines: ['A'] }, runId: 'run-1', threadId: 'thread-1' })
        .pipe(Effect.timeout('8 seconds'))
      assert.strictEqual(started.state, 'completed')
      assert.deepInclude(yield* claimsOf(live.sql), { epoch: 1, redrives: 0 })
      assert.strictEqual(yield* threads.reads, 2)
      assert.strictEqual((yield* fileLines(file)).length, 1)
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('takes a run a dead command left when the thread read works again', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      yield* Effect.scoped(
        Effect.gen(function* () {
          const command = yield* process({ db, lifetime: shortCommand })
          const start = { kind: 'fixture.lines', input: { path: file, lines: ['A'] }, runId: 'run-1', threadId: 'thread-1' }
          yield* command.kernel.invoke(runsStart, { ...start, deferDrive: true })
        }),
      )
      const threads = yield* threadReads(2)
      const live = yield* process({ db, lifetime: server, plugins: [threads.plugin] })
      yield* live.kernel.invoke(runsRecover, {})
      yield* reaches(live.kernel, 'completed')
      const claims = yield* claimsOf(live.sql)
      assert.deepInclude(claims, { epoch: 1 })
      assert.strictEqual((yield* fileLines(file)).length, 1)
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('a turn whose settings could be read again waits for a run slot like any other, and then runs once', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const readable = yield* Ref.make(false)
      const reached = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const drives = yield* Ref.make(0)
      const turns = definePlugin({
        id: 'fixture-turns',
        version: '1.0.0',
        setup: Effect.succeed(
          runKind({
            kind: 'fixture.turn',
            description: 'An agent turn; the one that is told to stay runs until the test releases it.',
            input: Schema.Struct({ stay: Schema.Boolean }),
            output: Schema.Struct({ ok: Schema.Boolean }),
            startOperation: 'agent.run',
            run: ({ stay }) =>
              (stay ? Effect.andThen(Deferred.succeed(reached, undefined), Deferred.await(release)) : Ref.update(drives, count => count + 1)).pipe(
                Effect.as({ ok: true }),
              ),
          }),
        ),
      })
      yield* leftBy({ db, plugins: [turns] }, { kind: 'fixture.turn', input: { stay: false } }, brokenProject)
      const applied = drivingIn(plainProject)
      const live = yield* process({
        db,
        lifetime: server,
        plugins: [turns],
        runs: { maxRunningTurns: 1 },
        statements: yield* leaseReadBeforeItIsFreed,
        driving: {
          ...applied,
          differs: request =>
            Effect.flatMap(Ref.get(readable), can => (can && request.project === brokenProject ? Effect.succeed(undefined) : applied.differs(request))),
        },
      })
      assert.strictEqual((yield* live.kernel.invoke(runsRecover, {})).resumed.length, 0)
      // Only now is the one slot taken: a recovery waits for a free slot itself.
      yield* Effect.forkChild(live.kernel.invoke(runsStart, { kind: 'fixture.turn', input: { stay: true }, runId: 'busy' }).pipe(from(plainProject)))
      yield* Deferred.await(reached).pipe(Effect.timeout('8 seconds'))
      yield* Ref.set(readable, true)
      const reason = Effect.map(live.kernel.invoke(runsGet, { runId: 'run-1' }), run => run.reason ?? '')
      yield* reason.pipe(
        Effect.repeat({ until: text => text.startsWith('Waiting to start'), schedule: Schedule.spaced('10 millis') }),
        Effect.timeout('8 seconds'),
      )
      assert.strictEqual(yield* Ref.get(drives), 0)
      yield* Deferred.succeed(release, undefined)
      yield* reaches(live.kernel, 'completed')
      assert.strictEqual(yield* Ref.get(drives), 1)
      assert.deepInclude(yield* claimsOf(live.sql), { epoch: 1 })
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('a due timer of a run it may not drive is looked at now and then, not without pause', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      yield* Effect.scoped(
        Effect.gen(function* () {
          const command = yield* process({ db, lifetime: shortCommand, project: strictProject, plugins: [napPlugin] })
          const parked = yield* command.kernel.invoke(runsStart, { kind: 'fixture.nap', input: { millis: 200 }, runId: 'strict-nap' }).pipe(from(strictProject))
          assert.strictEqual(parked.state, 'waiting')
        }),
      )
      const checks = yield* Ref.make(0)
      const applied = drivingIn(plainProject)
      const live = yield* process({
        db,
        lifetime: server,
        plugins: [napPlugin],
        driving: {
          ...applied,
          differs: request =>
            Effect.andThen(
              Ref.update(checks, count => (request.project === strictProject ? count + 1 : count)),
              applied.differs(request),
            ),
        },
      })
      // Its timer comes due well after the strict one: the server went round its timers in between.
      yield* live.kernel.invoke(runsStart, { kind: 'fixture.nap', input: { millis: 1_000 }, runId: 'run-1' })
      yield* reaches(live.kernel, 'completed')
      const seen = yield* Ref.get(checks)
      assert.isAtLeast(seen, 1)
      assert.isAtMost(seen, 5)
      const held = yield* live.kernel.invoke(runsGet, { runId: 'strict-nap' })
      assert.strictEqual(held.state, 'waiting')
      assert.include(held.reason ?? '', 'approvals.mode')
      // The next step the reason names runs it.
      const own = yield* process({ db, lifetime: shortCommand, project: strictProject, plugins: [napPlugin] })
      assert.strictEqual((yield* own.kernel.invoke(runsResume, { runId: 'strict-nap' }).pipe(from(strictProject))).state, 'completed')
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('an answer it may not act on waits for the project, whose own command then goes on from it', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      yield* Effect.scoped(
        Effect.gen(function* () {
          const command = yield* process({ db, lifetime: shortCommand, project: strictProject })
          const parked = yield* command.kernel
            .invoke(runsStart, { kind: 'fixture.lines', input: { path: file, lines: ['deploy'] }, runId: 'run-1' })
            .pipe(from(strictProject))
          assert.strictEqual(parked.state, 'waitingApproval')
        }),
      )
      const live = yield* process({ db, lifetime: server })
      const answered = yield* live.kernel.invoke(runsApprove, { runId: 'run-1' })
      assert.strictEqual(answered.run.state, 'waitingApproval')
      assert.isFalse(yield* fileExists(file), 'nothing of it ran here')
      const own = yield* process({ db, lifetime: shortCommand, project: strictProject })
      assert.strictEqual((yield* own.kernel.invoke(runsResume, { runId: 'run-1' }).pipe(from(strictProject))).state, 'completed')
      assert.strictEqual((yield* fileLines(file)).length, 1)
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )
})

/** Another folder than the thread's: it has no settings of its own until a test gives it some. */
const senderProject = '/work/sender'

/** `agent.run` as the agent loop starts a turn, on threads of `plainProject`: it writes the run down, then drives it. */
const turns = Effect.gen(function* () {
  const threads = yield* threadReads(0)
  const agentRun = defineOperation({
    id: 'agent.run',
    kind: 'mutation',
    description: 'Starts an agent turn on a thread.',
    input: Schema.Struct({ threadId: Schema.String, defer: Schema.optional(Schema.Boolean) }),
    output: Schema.Struct({ state: Schema.String }),
    error: Schema.Json,
  })
  const plugin = definePlugin({
    id: 'fixture-turns',
    version: '1.0.0',
    operations: [agentRun],
    setup: Effect.succeed([
      contribute(agentRun).impl({
        name: 'turn',
        run: ({ threadId, defer }) =>
          Effect.flatMap(Kernel, kernel =>
            kernel.invoke(runsStart, { kind: 'fixture.turn', input: {}, runId: 'run-1', threadId, ...(defer === true ? { deferDrive: true } : {}) }),
          ).pipe(
            Effect.map(({ state }) => ({ state })),
            Effect.mapError(error => String(error)),
          ),
      }),
      ...runKind({
        kind: 'fixture.turn',
        description: 'An agent turn.',
        input: Schema.Struct({}),
        output: Schema.Struct({ ok: Schema.Boolean }),
        startOperation: 'agent.run',
        run: () => Effect.succeed({ ok: true }),
      }),
    ]),
  })

  return { agentRun, plugins: [threads.plugin, plugin] }
})

const projectsOf = (sql: Effect.Effect<SqlClient.SqlClient>) =>
  Effect.flatMap(sql, client => Effect.map(client<{ readonly project: string | null }>`SELECT project FROM runs`, rows => rows.map(row => row.project)))

describe('a turn started from another project than its thread’s', () => {
  it.live('is a run of the thread’s project', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const { agentRun, plugins } = yield* turns
      const live = yield* process({ db, lifetime: server, plugins })
      assert.strictEqual((yield* live.kernel.invoke(agentRun, { threadId: 'thread-1' }).pipe(from(senderProject))).state, 'completed')
      assert.deepStrictEqual(yield* projectsOf(live.sql), [plainProject])
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  for (const [project, why] of [
    [strictProject, 'approvals.mode'],
    [brokenProject, 'could not be read'],
  ] as const)
    it.live(`is refused from ${project}, says why, and leaves no run in the thread’s way`, () =>
      Effect.gen(function* () {
        const { db } = yield* scratch
        const { agentRun, plugins } = yield* turns
        const live = yield* process({ db, lifetime: server, plugins })
        const refused = yield* Effect.flip(live.kernel.invoke(agentRun, { threadId: 'thread-1' }).pipe(from(project)))
        const said = JSON.stringify(refused)
        assert.include(said, why)
        assert.include(said, `from ${plainProject}, the thread's own project`)
        assert.deepStrictEqual(yield* projectsOf(live.sql), [])
        assert.strictEqual((yield* live.kernel.invoke(agentRun, { threadId: 'thread-1' }).pipe(from(plainProject))).state, 'completed')
      }).pipe(Effect.scoped, Effect.provide(platform)),
    )

  it.live('is driven by a command of the stricter project itself, and keeps that project', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const { agentRun, plugins } = yield* turns
      const live = yield* process({ db, lifetime: server, plugins })
      const command = yield* process({ db, lifetime: shortCommand, project: strictProject, plugins })
      assert.strictEqual((yield* command.kernel.invoke(agentRun, { threadId: 'thread-1' }).pipe(from(strictProject))).state, 'completed')
      assert.deepStrictEqual(yield* projectsOf(live.sql), [strictProject])
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('waits with the caller’s project when its start passed no agent.run', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const { plugins } = yield* turns
      yield* leftBy({ db, plugins }, { kind: 'fixture.turn', input: {}, threadId: 'thread-1' }, strictProject)
      const live = yield* process({ db, lifetime: server, plugins })
      assert.strictEqual((yield* live.kernel.invoke(runsRecover, {})).resumed.length, 0)
      assert.include((yield* live.kernel.invoke(runsGet, { runId: 'run-1' })).reason ?? '', `cd '${strictProject}'`)
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('goes on after a restart, whatever became of the sender’s folder since', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const { agentRun, plugins } = yield* turns
      yield* Effect.scoped(
        Effect.gen(function* () {
          const ended = yield* process({ db, lifetime: shortCommand, plugins })
          yield* ended.kernel.invoke(agentRun, { threadId: 'thread-1', defer: true }).pipe(from(senderProject))
        }),
      )
      const applied = drivingIn(plainProject)
      const restarted = yield* process({
        db,
        lifetime: server,
        plugins,
        driving: { ...applied, differs: request => applied.differs(request.project === senderProject ? { ...request, project: brokenProject } : request) },
      })
      yield* restarted.kernel.invoke(runsRecover, {})
      yield* reaches(restarted.kernel, 'completed')
      assert.deepStrictEqual(yield* projectsOf(restarted.sql), [plainProject])
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )
})

describe('a command a person watches, beside a live server', () => {
  it.live('drives the run it created and leaves every other waiting run to the server', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      yield* Effect.scoped(
        Effect.gen(function* () {
          const live = yield* process({ db, lifetime: server })
          yield* live.kernel.invoke(runsStart, { kind: 'fixture.lines', input: { path: file, lines: ['deploy'] }, runId: 'run-1' })
        }),
      )
      const command = yield* process({ db, lifetime: foreground, runs: { timerPollInterval: '5 millis' } })
      const sql = yield* command.sql
      // The home says a server is live, but none runs here: its timer may time the run out, so only the command is left to do it.
      yield* sql`INSERT INTO run_takers (taker, pid, seen_at) VALUES ('live', ${(yield* Host).pid}, ${yield* Clock.currentTimeMillis})`
      const before = yield* claimsOf(command.sql)
      // Its deadline passed: a timer that looks after every run takes it first, as the oldest.
      yield* sql`UPDATE runs SET deadline_at = 1, timeout_millis = 1 WHERE run_id = 'run-1'`
      const own = yield* command.kernel.invoke(runsStart, { kind: 'fixture.lines', input: { path: file, lines: ['deploy too'] }, runId: 'own' })
      assert.strictEqual(own.state, 'waitingApproval')
      // Its own run's deadline passed too: once that one is timed out, the timer has looked and left the other alone.
      yield* sql`UPDATE runs SET deadline_at = 2, timeout_millis = 1 WHERE run_id = 'own'`
      yield* command.kernel.stream(runsWatch, { runId: 'own' }).pipe(
        Stream.filter(entry => entry.event._tag === 'Lifecycle' && entry.event.state === 'cancelled'),
        Stream.runHead,
        Effect.timeout('8 seconds'),
      )
      assert.strictEqual((yield* command.kernel.invoke(runsGet, { runId: 'run-1' })).state, 'waitingApproval')
      assert.deepStrictEqual(yield* sql`SELECT deadline_at FROM runs WHERE run_id = 'run-1'`, [{ deadline_at: 1 }])
      assert.deepStrictEqual(yield* claimsOf(command.sql), before)
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('answers a run of the server through the server', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      const inCommand = yield* Ref.make(0)
      const counting = definePlugin({
        id: 'fixture-count',
        version: '1.0.0',
        setup: Effect.succeed([
          contribute(fixtureAppend).around({
            name: 'count',
            wrap: next => input =>
              Effect.andThen(
                Ref.update(inCommand, count => count + 1),
                next(input),
              ),
          }),
        ]),
      })
      const live = yield* process({ db, lifetime: server })
      yield* live.kernel.invoke(runsStart, { kind: 'fixture.lines', input: { path: file, lines: ['deploy'] }, runId: 'run-1' })
      const command = yield* process({ db, lifetime: foreground, plugins: [counting] })
      yield* command.kernel.invoke(runsApprove, { runId: 'run-1' })
      yield* reaches(live.kernel, 'completed')
      assert.strictEqual((yield* fileLines(file)).length, 1)
      assert.strictEqual(yield* Ref.get(inCommand), 0, 'the server drove it on, not the command')
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  for (const [caller, lifetime] of [
    ['a short command', shortCommand],
    ['a terminal', foreground],
  ] as const) {
    it.live(`${caller} may not answer a run no live server can continue, and the answer stays open`, () =>
      Effect.gen(function* () {
        const { db, file } = yield* scratch
        yield* parkedOn({ db, file, lines: '2.0.0' })
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* process({ db, lifetime: server })
            const command = yield* process({ db, lifetime })
            const approved = yield* Effect.result(command.kernel.invoke(runsApprove, { runId: 'run-1' }))
            const rejected = yield* Effect.result(command.kernel.invoke(runsReject, { runId: 'run-1' }))
            const { outcomes } = yield* command.kernel.invoke(runsDecideMany, { decisions: [{ runId: 'run-1', kind: 'reject' }] })
            assert.deepStrictEqual(yield* signalsOf(command.sql), [], 'nothing was recorded')
            for (const refused of [approved, rejected]) {
              if (refused._tag !== 'Failure' || refused.failure._tag !== 'RunStateConflict') return assert.fail('expected RunStateConflict')
              assert.include(refused.failure.message, 'fixture-lines@2.0.0', 'the refusal names the missing plugin')
              assert.include(refused.failure.hint, 'nothing was changed')
            }
            assert.deepStrictEqual(
              outcomes.map(outcome => outcome._tag),
              ['Refused'],
            )
            assert.strictEqual((yield* command.kernel.invoke(runsGet, { runId: 'run-1' })).state, 'waitingApproval')
          }),
        )
        // The decision is still open: a server with the plugin takes it.
        const live = yield* process({ db, lifetime: server, lines: '2.0.0' })
        const command = yield* process({ db, lifetime })
        yield* command.kernel.invoke(runsApprove, { runId: 'run-1' })
        yield* reaches(live.kernel, 'completed')
        assert.strictEqual((yield* fileLines(file)).length, 1)
      }).pipe(Effect.scoped, Effect.provide(platform)),
    )
  }

  it.live('an answer from a command with other plugins goes through when one of two servers can continue the run', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      yield* parkedOn({ db, file, lines: '2.0.0' })
      yield* process({ db, lifetime: server })
      const able = yield* process({ db, lifetime: server, lines: '2.0.0' })
      const command = yield* process({ db, lifetime: shortCommand, lines: '3.0.0' })
      assert.isTrue((yield* command.kernel.invoke(runsApprove, { runId: 'run-1' })).recorded)
      yield* reaches(able.kernel, 'completed')
      assert.strictEqual((yield* fileLines(file)).length, 1)
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('a server that reloaded onto other plugins still continues a run it parked before', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      const live = yield* process({ db, lifetime: server })
      yield* live.kernel.invoke(runsStart, { kind: 'fixture.lines', input: { path: file, lines: ['deploy'] }, runId: 'run-1' })
      yield* live.kernel.reload([runsPlugin({ pollInterval: '10 millis' }), linesPlugin({ version: '2.0.0' })])
      const command = yield* process({ db, lifetime: shortCommand, lines: '3.0.0' })
      yield* command.kernel.invoke(runsApprove, { runId: 'run-1' })
      yield* reaches(live.kernel, 'completed')
      assert.strictEqual((yield* fileLines(file)).length, 1)
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('a terminal with the plugins of a run no live server can continue answers and drives it itself', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      yield* parkedOn({ db, file, lines: '2.0.0' })
      yield* process({ db, lifetime: server })
      const terminal = yield* process({ db, lifetime: foreground, lines: '2.0.0' })
      assert.strictEqual((yield* terminal.kernel.invoke(runsApprove, { runId: 'run-1' })).run.state, 'completed')
      assert.strictEqual((yield* fileLines(file)).length, 1)
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('answers a run of a stricter project itself: the live server would only hold it', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      yield* process({ db, lifetime: server })
      yield* Effect.scoped(
        Effect.gen(function* () {
          const ended = yield* process({ db, lifetime: foreground, project: strictProject })
          yield* ended.kernel.invoke(runsStart, { kind: 'fixture.lines', input: { path: file, lines: ['deploy'] }, runId: 'run-1' }).pipe(from(strictProject))
        }),
      )
      const command = yield* process({ db, lifetime: foreground, project: strictProject })
      const answered = yield* command.kernel.invoke(runsApprove, { runId: 'run-1' }).pipe(from(strictProject))
      assert.strictEqual(answered.run.state, 'completed')
      assert.strictEqual((yield* fileLines(file)).length, 1)
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('that ends in the middle of its turn leaves it to the server, which finishes it', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      const gate = yield* gateAtB
      const live = yield* process({ db, lifetime: server, plugins: [gate.plugin], runs: { timerPollInterval: '10 millis' } })
      yield* Effect.scoped(
        Effect.gen(function* () {
          const command = yield* process({ db, lifetime: foreground, plugins: [gate.plugin] })
          const drive = yield* Effect.forkChild(
            command.kernel.invoke(runsStart, { kind: 'fixture.lines', input: { path: file, lines: ['A', 'B'] }, runId: 'run-1' }),
          )
          yield* gate.reached.pipe(Effect.timeout('8 seconds'))
          assert.deepInclude(yield* claimsOf(command.sql), { epoch: 1, redrives: 0 }, 'the command drives its own run')
          // Ctrl-C: the process stops its drive and ends.
          yield* Fiber.interrupt(drive)
        }),
      )
      yield* gate.open
      yield* reaches(live.kernel, 'completed')
      assert.deepInclude(yield* claimsOf(live.sql), { epoch: 2, redrives: 1 })
      assert.strictEqual((yield* fileLines(file)).length, 2, 'the line the command wrote is not written again')
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  /** A host that answers `runs.hostHeld` with a process of `project`, and which runs it was asked for. */
  const hostStarting = (options: { readonly db: string; readonly project: string; readonly plugins?: ReadonlyArray<Plugin<Services>> }) =>
    Effect.gen(function* () {
      const asked = yield* Ref.make<ReadonlyArray<{ readonly runId: string; readonly project: string; readonly limit: number }>>([])
      const scope = yield* Effect.scope
      const context = yield* Effect.context<Effect.Services<ReturnType<typeof process>>>()
      const plugin: Plugin<Services> = definePlugin({
        id: 'fixture-host',
        version: '1.0.0',
        setup: Effect.succeed([
          contribute(runsHostHeld).around({
            name: 'process',
            wrap: () => input =>
              Effect.gen(function* () {
                const before = yield* Ref.getAndUpdate(asked, all => [...all, input])
                if (before.length === 0)
                  yield* Effect.gen(function* () {
                    const own = yield* process({
                      db: options.db,
                      lifetime: foreground,
                      project: options.project,
                      plugins: [...(options.plugins ?? []), plugin],
                    })
                    yield* own.kernel.invoke(runsTakeHeld, { runId: input.runId })
                  }).pipe(Effect.provideContext(context), Effect.forkIn(scope))

                return { outcome: 'started' as const }
              }),
          }),
        ]),
      })

      return { plugin, asked: Ref.get(asked) }
    })

  it.live('a turn of a trusted stricter project runs by itself, in a process of that project', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      const host = yield* hostStarting({ db, project: strictProject })
      const live = yield* process({ db, lifetime: server, plugins: [host.plugin], runs: { hostedRuns: 2 } })
      const started = yield* live.kernel
        .invoke(runsStart, { kind: 'fixture.lines', input: { path: file, lines: ['A'] }, runId: 'run-1' })
        .pipe(from(strictProject), Effect.exit)
      assert.isDefined(started)
      yield* reaches(live.kernel, 'completed')
      assert.deepStrictEqual((yield* host.asked)[0], { runId: 'run-1', project: strictProject, limit: 2 })
      assert.strictEqual((yield* fileLines(file)).length, 1)
      assert.deepInclude(yield* claimsOf(live.sql), { epoch: 1, redrives: 0 })
      assert.isUndefined((yield* live.kernel.invoke(runsGet, { runId: 'run-1' })).held)
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  for (const [name, trusted, hostedRuns] of [
    ['nobody trusts', false, 4],
    ['the installation keeps for a person (hostedRuns 0)', true, 0],
  ] as const)
    it.live(`a turn of a stricter project ${name} starts no process and waits for a person`, () =>
      Effect.gen(function* () {
        const { db, file } = yield* scratch
        const host = yield* hostStarting({ db, project: strictProject })
        const live = yield* process({
          db,
          lifetime: server,
          plugins: [host.plugin],
          runs: { hostedRuns },
          driving: { ...drivingIn(plainProject), trusted: () => Effect.succeed(trusted) },
        })
        yield* live.kernel
          .invoke(runsStart, { kind: 'fixture.lines', input: { path: file, lines: ['A'] }, runId: 'run-1' })
          .pipe(from(strictProject), Effect.exit)
        const waiting = yield* live.kernel.invoke(runsGet, { runId: 'run-1' })
        assert.deepInclude(waiting.held ?? {}, { needsYou: true })
        assert.deepStrictEqual(yield* host.asked, [])
        assert.isFalse(yield* fileExists(file))
      }).pipe(Effect.scoped, Effect.provide(platform)),
    )

  for (const trusted of [true, false])
    it.live(
      `a run a command of a stricter project wrote down before it ended ${trusted ? 'is started there by the server' : 'asks a person when nobody trusts the project'}`,
      () =>
        Effect.gen(function* () {
          const { db, file } = yield* scratch
          const host = yield* hostStarting({ db, project: strictProject })
          const live = yield* process({
            db,
            lifetime: server,
            plugins: [host.plugin],
            runs: { timerPollInterval: '20 millis' },
            driving: { ...drivingIn(plainProject), trusted: () => Effect.succeed(trusted) },
          })
          yield* Effect.scoped(
            Effect.gen(function* () {
              const command = yield* process({ db, lifetime: shortCommand, project: strictProject, runs: { lease: 50 } })
              yield* command.kernel
                .invoke(runsStart, { kind: 'fixture.lines', input: { path: file, lines: ['A'] }, runId: 'run-1', deferDrive: true })
                .pipe(from(strictProject))
            }),
          )
          if (trusted) {
            yield* reaches(live.kernel, 'completed')
            assert.strictEqual((yield* fileLines(file)).length, 1)
            return
          }
          const held = yield* live.kernel.invoke(runsGet, { runId: 'run-1' }).pipe(
            Effect.map(run => run.held),
            Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: hold => hold !== undefined }),
            Effect.timeout('8 seconds'),
          )
          assert.strictEqual(held?.needsYou, true)
          assert.deepStrictEqual(yield* host.asked, [])
          assert.isFalse(yield* fileExists(file))
        }).pipe(Effect.scoped, Effect.provide(platform)),
    )

  it.live('a process started for a turn takes it although the server is just looking at the turn again', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const drives = yield* Ref.make(0)
      const turns = definePlugin({
        id: 'fixture-turns',
        version: '1.0.0',
        setup: Effect.succeed(
          runKind({
            kind: 'fixture.turn',
            description: 'An agent turn that counts its drives.',
            startOperation: 'agent.run',
            input: Schema.Struct({}),
            output: Schema.Struct({ ok: Schema.Boolean }),
            run: () =>
              Effect.as(
                Ref.update(drives, count => count + 1),
                { ok: true },
              ),
          }),
        ),
      })
      const idle = definePlugin({
        id: 'fixture-idle-host',
        version: '1.0.0',
        setup: Effect.succeed([contribute(runsHostHeld).around({ name: 'process', wrap: () => () => Effect.succeed({ outcome: 'started' as const }) })]),
      })
      const live = yield* process({ db, lifetime: server, plugins: [turns, idle] })
      yield* live.kernel.invoke(runsStart, { kind: 'fixture.turn', input: {}, runId: 'run-1' }).pipe(from(strictProject), Effect.exit, Effect.forkScoped)
      const sql = yield* live.sql
      // Held, and its place given back: the server reads the settings again in a second at the earliest.
      yield* sql`SELECT run_id FROM runs WHERE run_id = 'run-1' AND held_back IS NOT NULL AND lease_until IS NULL`.pipe(
        Effect.repeat({ schedule: Schedule.spaced('10 millis'), until: rows => rows.length > 0 }),
        Effect.timeout('8 seconds'),
      )

      // What the server's next look does: it takes a place for the turn until it has read the settings.
      const at = yield* Clock.currentTimeMillis
      yield* sql`UPDATE runs SET owner = 'the server', lease_until = ${at + 300}, held_again_at = ${at + 60_000} WHERE run_id = 'run-1'`
      const own = yield* process({ db, lifetime: foreground, project: strictProject, plugins: [turns, idle], runs: { maxRunningTurns: 4, lease: 1_000 } })
      yield* own.kernel.invoke(runsTakeHeld, { runId: 'run-1' })

      const run = yield* own.kernel.invoke(runsGet, { runId: 'run-1' })
      assert.strictEqual(run.state, 'completed', run.reason ?? '')
      assert.strictEqual(yield* Ref.get(drives), 1)
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('a run that no started process takes is told as held after a few checks', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      const idle = definePlugin({
        id: 'fixture-idle-host',
        version: '1.0.0',
        setup: Effect.succeed([contribute(runsHostHeld).around({ name: 'process', wrap: () => () => Effect.succeed({ outcome: 'started' as const }) })]),
      })
      const live = yield* process({ db, lifetime: server, plugins: [idle] })
      // The start follows its held run for longer than this test takes.
      yield* live.kernel
        .invoke(runsStart, { kind: 'fixture.lines', input: { path: file, lines: ['A'] }, runId: 'run-1' })
        .pipe(from(strictProject), Effect.exit, Effect.forkScoped)
      const sql = yield* live.sql
      const row = Effect.map(
        sql<{ readonly held_back: string | null; readonly held_shown: number }>`SELECT held_back, held_shown FROM runs WHERE run_id = 'run-1'`,
        rows => rows[0],
      )
      yield* row.pipe(Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: run => typeof run?.held_back === 'string' }), Effect.timeout('8 seconds'))
      const shown = Effect.map(row, run => run?.held_shown)
      assert.strictEqual(yield* shown, 0, 'a process needs a moment to boot')

      // Two checks went by; the next one is due within a second.
      yield* sql`UPDATE runs SET held_tries = 2 WHERE run_id = 'run-1'`
      yield* shown.pipe(Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: level => level === 1 }), Effect.timeout('8 seconds'))
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('a run that waits for a free place is looked at again within seconds however long it waited, and asks no person', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      const asked = yield* Ref.make(0)
      const full = definePlugin({
        id: 'fixture-full-host',
        version: '1.0.0',
        setup: Effect.succeed([
          contribute(runsHostHeld).around({
            name: 'process',
            wrap: () => () =>
              Effect.as(
                Ref.update(asked, count => count + 1),
                { outcome: 'busy' as const },
              ),
          }),
        ]),
      })
      const live = yield* process({ db, lifetime: server, plugins: [full] })
      yield* live.kernel
        .invoke(runsStart, { kind: 'fixture.lines', input: { path: file, lines: ['A'] }, runId: 'run-1' })
        .pipe(from(strictProject), Effect.exit, Effect.forkScoped)
      const askedTimes = (times: number) =>
        Ref.get(asked).pipe(Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: count => count >= times }), Effect.timeout('8 seconds'))
      yield* askedTimes(1)

      // As after many checks: a failed check would now be made again in minutes, and a person asked.
      const sql = yield* live.sql
      yield* sql`UPDATE runs SET held_tries = 9 WHERE run_id = 'run-1'`
      yield* askedTimes((yield* Ref.get(asked)) + 3)
      const run = yield* live.kernel.invoke(runsGet, { runId: 'run-1' })
      assert.strictEqual(run.state, 'queued')
      assert.strictEqual(run.held?.needsYou, false)
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('a caller that names a project nobody trusts gets no process there, and one started there by hand drives nothing', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      const started = yield* Ref.make<ReadonlyArray<string>>([])
      const hostHeld: Lifetime['hostHeld'] = input =>
        Effect.as(
          Ref.update(started, all => [...all, input.project]),
          { outcome: 'started' as const },
        )
      const trusts = (booted: string) => ({ ...drivingIn(booted), trusted: (project: string) => Effect.succeed(project !== strictProject) })
      const live = yield* process({ db, lifetime: { ...server, hostHeld }, driving: trusts(plainProject) })
      yield* live.kernel
        .invoke(runsStart, { kind: 'fixture.lines', input: { path: file, lines: ['A'] }, runId: 'run-1' })
        .pipe(from(strictProject), Effect.exit)

      const refused = yield* live.kernel.invoke(runsHostHeld, { runId: 'run-1', project: strictProject, limit: 4 })
      assert.deepStrictEqual(refused, { outcome: 'noHost' })
      const taken = yield* live.kernel.invoke(runsHostHeld, { runId: 'run-1', project: plainProject, limit: 4 })
      assert.deepStrictEqual(taken, { outcome: 'started' })
      assert.deepStrictEqual(yield* Ref.get(started), [plainProject])

      const own = yield* process({ db, lifetime: foreground, project: strictProject, driving: trusts(strictProject) })
      yield* own.kernel.invoke(runsTakeHeld, { runId: 'run-1' })
      assert.deepInclude((yield* live.kernel.invoke(runsGet, { runId: 'run-1' })).held ?? {}, { needsYou: true })
      assert.isFalse(yield* fileExists(file))
      assert.deepInclude(yield* claimsOf(live.sql), { epoch: 0 })
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('a process started in the wrong project drives nothing', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      const host = yield* hostStarting({ db, project: plainProject })
      const live = yield* process({ db, lifetime: server, plugins: [host.plugin] })
      yield* live.kernel
        .invoke(runsStart, { kind: 'fixture.lines', input: { path: file, lines: ['A'] }, runId: 'run-1' })
        .pipe(from(strictProject), Effect.exit)
      const waiting = yield* live.kernel
        .invoke(runsGet, { runId: 'run-1' })
        .pipe(Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: run => run.held?.needsYou === true }), Effect.timeout('8 seconds'))
      assert.strictEqual(waiting.state, 'queued')
      assert.isFalse(yield* fileExists(file))
      assert.deepInclude(yield* claimsOf(live.sql), { epoch: 0 })
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  /** A run of the stricter project that did its step in a process of that project, which then ended. */
  const doneInStrict = (options: { readonly db: string; readonly file: string; readonly plugins: ReadonlyArray<Plugin<Services>> }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const own = yield* process({ db: options.db, lifetime: foreground, project: strictProject, plugins: options.plugins })
        const run = yield* own.kernel.invoke(runsStart, { kind: 'fixture.undoable', input: { path: options.file }, runId: 'run-1' }).pipe(from(strictProject))
        assert.strictEqual(run.state, 'waiting')
      }),
    )

  /** What only the server loads: its plugins are not the ones the run was started with. */
  const elsewhere = definePlugin({ id: 'fixture-elsewhere', version: '1.0.0', setup: Effect.succeed([]) })

  for (const [name, extra] of [
    ['settles the run, and has its steps undone', []],
    ['has the run stopped and its steps undone, when it does not load the plugins of the run,', [elsewhere]],
  ] as const)
    it.live(`a server that cancels a run of a trusted stricter project ${name} in a process of that project`, () =>
      Effect.gen(function* () {
        const { db, file } = yield* scratch
        const host = yield* hostStarting({ db, project: strictProject, plugins: [undoablePlugin] })
        yield* doneInStrict({ db, file, plugins: [undoablePlugin, host.plugin] })
        const live = yield* process({ db, lifetime: server, plugins: [undoablePlugin, host.plugin, ...extra] })
        yield* live.kernel.invoke(runsCancel, { runId: 'run-1' })
        const undone = yield* live.kernel
          .invoke(runsGet, { runId: 'run-1' })
          .pipe(Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: run => run.compensation?.state === 'done' }), Effect.timeout('8 seconds'))
        assert.strictEqual(undone.state, 'cancelled')
        assert.isNull(undone.compensation?.error)
        assert.strictEqual((yield* fileLines(file)).length, 2)
        const { runId, project } = (yield* host.asked)[0] ?? {}
        assert.deepStrictEqual({ runId, project }, { runId: 'run-1', project: strictProject })
      }).pipe(Effect.scoped, Effect.provide(platform)),
    )

  it.live('the steps of a cancelled run stay done, with the reason and the command, when nobody trusts its project', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      const host = yield* hostStarting({ db, project: strictProject, plugins: [undoablePlugin] })
      yield* doneInStrict({ db, file, plugins: [undoablePlugin, host.plugin] })
      const live = yield* process({
        db,
        lifetime: server,
        plugins: [undoablePlugin, host.plugin],
        driving: { ...drivingIn(plainProject), trusted: () => Effect.succeed(false) },
      })
      yield* live.kernel.invoke(runsCancel, { runId: 'run-1' })
      const waiting = yield* live.kernel.invoke(runsGet, { runId: 'run-1' })
      assert.strictEqual(waiting.compensation?.state, 'pending')
      assert.include(waiting.compensation?.error ?? '', `cd '${strictProject}' && notre runs compensate run-1 --yes`)
      assert.deepStrictEqual(yield* host.asked, [])
      assert.strictEqual((yield* fileLines(file)).length, 1)

      // The command it names: a process of that project undoes the step under that project's settings.
      const own = yield* process({ db, lifetime: foreground, project: strictProject, plugins: [undoablePlugin, host.plugin] })
      yield* own.kernel.invoke(runsCompensate, { runId: 'run-1', confirm: true })
      assert.strictEqual((yield* own.kernel.invoke(runsGet, { runId: 'run-1' })).compensation?.state, 'done')
      assert.strictEqual((yield* fileLines(file)).length, 2)
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )
})

describe('a server that hands its runs to a newer one', () => {
  it.live('keeps a run whose project has settings the newer one does not apply, and hands it over when it does', () =>
    Effect.gen(function* () {
      const { pid } = yield* Host
      /** The older server drives a run of the strict project; the newer one applies the settings of `project`, or never said which. */
      const handOverTo = (project: string | undefined) =>
        Effect.gen(function* () {
          const { db, file } = yield* scratch
          const gate = yield* gateAtB
          const older = yield* process({ db, lifetime: { recoverRuns: true }, project: strictProject, plugins: [gate.plugin] })
          if (project !== undefined) yield* process({ db, lifetime: server, project, plugins: [gate.plugin] })
          const driving = yield* Effect.forkChild(
            older.kernel.invoke(runsStart, { kind: 'fixture.lines', input: { path: file, lines: ['A', 'B', 'C'] }, runId: 'run-1' }).pipe(from(strictProject)),
          )
          yield* gate.reached.pipe(Effect.timeout('8 seconds'))
          const pin = yield* Effect.acquireRelease(older.kernel.pin, held => held.release)
          const handed = yield* older.kernel.invoke(runsHandover, { taker: { pid, plugins: pin.plugins, repins: [] } })
          yield* gate.open
          const { state } = yield* Fiber.join(driving)

          return { ...handed, state }
        }).pipe(Effect.scoped)
      const stays = { runIds: [], staying: ['run-1'], state: 'completed' as const }
      assert.deepStrictEqual(yield* handOverTo(plainProject), stays)
      assert.deepStrictEqual(yield* handOverTo(undefined), stays, 'a server that wrote nothing down is not trusted to apply them')
      assert.deepStrictEqual(yield* handOverTo(strictProject), { runIds: ['run-1'], staying: [], state: 'running' })
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )
})
