import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Host } from '@notrecode/host'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Context, Deferred, Effect, Fiber, Layer, Logger, LogLevel, Option, Queue, Ref, Schema, Stream } from 'effect'
import * as References from 'effect/References'
import {
  type KeepAwakeStatus,
  invocationOf,
  keepAwakePlugin,
  keepAwakeRelease,
  keepAwakeStatus,
  keepAwakeWatch,
  makeKeepAwake,
  SleepInhibitor,
  type SleepInhibitorShape,
} from '../src/index.ts'
import { systemInhibitorLayer } from '../src/inhibitor.ts'

const work = defineOperation({
  id: 'keepAwakeProbe.work',
  kind: 'mutation',
  description: 'The work the tests drive: answers once its gate opens, so the plugin observes a call that is in flight.',
  input: Schema.Struct({ runId: Schema.String }),
  output: Schema.Struct({ done: Schema.Boolean }),
})

/**
 * The observed operation, held open between two deferreds, so a call is genuinely in flight while the test reads the
 * status: the plugin only ever observes it, so the call still answers what the test released.
 */
const probePlugin = (gate: { readonly started: Deferred.Deferred<void>; readonly release: Deferred.Deferred<void> }) =>
  definePlugin({
    id: 'keep-awake-probe',
    version: '1.0.0',
    operations: [work],
    setup: Effect.succeed([
      contribute(work).impl({
        name: 'work',
        run: () =>
          Effect.gen(function* () {
            yield* Deferred.succeed(gate.started, undefined)
            yield* Deferred.await(gate.release)

            return { done: true }
          }),
      }),
    ]),
  })

const watched = [{ operation: 'keepAwakeProbe.work', label: 'a probe work' }]

/** Waits for the detached observation to land: polls the status the plugin reports, bounded so a lost tap fails. */
const awaitStatus = (kernel: KernelShape, done: (status: KeepAwakeStatus) => boolean) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 200; attempt++) {
      const status = yield* kernel.invoke(keepAwakeStatus, {})
      if (done(status)) return status
      // No timer: a detached observer only needs to be scheduled, and a yield hands it the runtime.
      yield* Effect.yieldNow
    }
    return yield* Effect.die(new Error('keepAwake.status never reported what the observation should'))
  })

/** A real inhibitor service substituted through a Layer: it counts what it was asked to hold and release. */
const fakeInhibitor = () =>
  Effect.gen(function* () {
    const holds = yield* Ref.make(0)
    const releases = yield* Ref.make(0)
    const reasons = yield* Ref.make<ReadonlyArray<string>>([])

    const service: SleepInhibitorShape = {
      kind: 'caffeinate',
      unavailable: Effect.succeed(Option.none()),
      hold: request =>
        Effect.gen(function* () {
          yield* Ref.update(holds, count => count + 1)
          yield* Ref.update(reasons, list => [...list, request.reason])

          return { release: Ref.update(releases, count => count + 1) }
        }),
    }
    return { service, holds: () => Ref.get(holds), releases: () => Ref.get(releases), reasons: () => Ref.get(reasons) }
  })

const counter = (options: { readonly enabled: boolean; readonly inhibitor: SleepInhibitorShape }) =>
  makeKeepAwake({ ...options, keepDisplayAwake: false, systemSleepOnAc: false })

const aRun = { key: 'runs.drive:run-1', label: 'a run in flight', operation: 'runs.drive', subject: 'run-1' }

describe('makeKeepAwake: one assertion, reference-counted', () => {
  it.live('counts a second work of the same key without asking the platform twice, and releases once', () =>
    Effect.gen(function* () {
      const fake = yield* fakeInhibitor()
      const keepAwake = yield* counter({ enabled: true, inhibitor: fake.service })
      yield* keepAwake.retain(aRun)
      yield* keepAwake.retain(aRun)
      assert.strictEqual(yield* fake.holds(), 1, 'one assertion, not one per piece of work')
      yield* keepAwake.release(aRun.key)
      assert.strictEqual(yield* fake.releases(), 0, 'the work still holding keeps it')
      yield* keepAwake.release(aRun.key)
      assert.strictEqual(yield* fake.releases(), 1)
      assert.deepStrictEqual((yield* keepAwake.status).holders, [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('pushes a change only when the status moves: another work of a held key moves nothing', () =>
    Effect.gen(function* () {
      const fake = yield* fakeInhibitor()
      const keepAwake = yield* counter({ enabled: true, inhibitor: fake.service })
      const pushed = yield* Queue.unbounded<KeepAwakeStatus>()
      yield* Effect.forkScoped(Stream.runForEach(keepAwake.changes, status => Queue.offer(pushed, status)))
      const holders = Effect.map(Queue.take(pushed), status => status.holders.length)

      assert.strictEqual(yield* holders, 0)
      yield* keepAwake.retain(aRun)
      assert.strictEqual(yield* holders, 1)
      yield* keepAwake.retain(aRun)
      yield* keepAwake.release(aRun.key)
      yield* keepAwake.release(aRun.key)
      assert.strictEqual(yield* holders, 0, 'the joined work and its release pushed nothing')
      assert.strictEqual(Option.isNone(yield* Queue.poll(pushed)), true)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('reports who holds it and why, and never a command line or a path', () =>
    Effect.gen(function* () {
      const fake = yield* fakeInhibitor()
      const keepAwake = yield* counter({ enabled: true, inhibitor: fake.service })
      yield* keepAwake.retain(aRun)
      yield* keepAwake.retain({ key: 'fleet.run', label: 'a command on a fleet worker', operation: 'fleet.run', subject: null })
      const status = yield* keepAwake.status
      assert.strictEqual(status.inhibited, true)
      assert.strictEqual(status.inhibitor, 'caffeinate')
      assert.deepStrictEqual(
        status.holders.map(holder => ({ label: holder.label, operation: holder.operation, subject: holder.subject })),
        [
          { label: 'a run in flight', operation: 'runs.drive', subject: 'run-1' },
          { label: 'a command on a fleet worker', operation: 'fleet.run', subject: null },
        ],
      )
      assert.deepStrictEqual(yield* fake.reasons(), ['a run in flight (runs.drive)'])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('holds nothing when the plugin is off, and still says what is running', () =>
    Effect.gen(function* () {
      const fake = yield* fakeInhibitor()
      const keepAwake = yield* counter({ enabled: false, inhibitor: fake.service })
      yield* keepAwake.retain(aRun)
      const status = yield* keepAwake.status
      assert.strictEqual(status.enabled, false)
      assert.strictEqual(status.inhibited, false)
      assert.strictEqual(status.holders.length, 1)
      assert.strictEqual(yield* fake.holds(), 0)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('releases the assertion when the scope closes with work still in flight', () =>
    Effect.gen(function* () {
      const fake = yield* fakeInhibitor()
      yield* Effect.scoped(
        Effect.gen(function* () {
          const keepAwake = yield* counter({ enabled: true, inhibitor: fake.service })
          yield* keepAwake.retain(aRun)
          assert.strictEqual(yield* fake.holds(), 1)
        }),
      )
      assert.strictEqual(yield* fake.releases(), 1)
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})

describe('makeKeepAwake: letting the machine sleep', () => {
  const aFleetCommand = { key: 'fleet.run:mini', label: 'a command on a fleet worker', operation: 'fleet.run', subject: 'mini' }

  it.live('releases the assertion now, keeps the released work released, and holds again for new work', () =>
    Effect.gen(function* () {
      const fake = yield* fakeInhibitor()
      const keepAwake = yield* counter({ enabled: true, inhibitor: fake.service })
      yield* keepAwake.retain(aRun)
      const released = yield* keepAwake.letSleep
      assert.strictEqual(yield* fake.releases(), 1, 'the OS hold goes at once, with the run still in flight')
      assert.strictEqual(released.inhibited, false)
      assert.deepStrictEqual(released.holders, [], 'released work no longer holds the machine awake')

      // The same run joined again (a second drive of it) is the work that was released: it does not hold again.
      yield* keepAwake.retain(aRun)
      assert.strictEqual(yield* fake.holds(), 1)
      assert.deepStrictEqual((yield* keepAwake.status).holders, [])

      // Work that starts after the release holds the machine awake again (Amphetamine's End Session).
      yield* keepAwake.retain(aFleetCommand)
      assert.strictEqual(yield* fake.holds(), 2)
      const status = yield* keepAwake.status
      assert.strictEqual(status.inhibited, true)
      assert.deepStrictEqual(
        status.holders.map(holder => holder.key),
        [aFleetCommand.key],
      )
      assert.deepStrictEqual((yield* fake.reasons()).at(-1), 'a command on a fleet worker (fleet.run)')

      // The released run ends, then runs again later: a fresh start of the key is new work, so it holds.
      yield* keepAwake.release(aRun.key)
      yield* keepAwake.release(aRun.key)
      yield* keepAwake.retain(aRun)
      assert.deepStrictEqual(
        (yield* keepAwake.status).holders.map(holder => holder.key),
        [aFleetCommand.key, aRun.key],
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('is idempotent: a second release, or one with nothing held, asks the platform for nothing', () =>
    Effect.gen(function* () {
      const fake = yield* fakeInhibitor()
      const keepAwake = yield* counter({ enabled: true, inhibitor: fake.service })
      yield* keepAwake.letSleep
      yield* keepAwake.retain(aRun)
      yield* keepAwake.letSleep
      yield* keepAwake.letSleep
      assert.strictEqual(yield* fake.holds(), 1)
      assert.strictEqual(yield* fake.releases(), 1)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})

/** Everything a region logs, so a test can say what a person would have seen on stderr. */
const collected = () => {
  const entries: Array<{ readonly shown: boolean; readonly message: string }> = []
  const logger = Logger.make(options => {
    entries.push({ shown: LogLevel.isGreaterThanOrEqualTo(options.logLevel, 'Warn'), message: String(options.message) })
  })
  return { entries, logger }
}

/** Tools no machine has: the hold fails however the platform picks its command. */
const missingTools = {
  caffeinate: '/nonexistent/notrecode-inhibitor',
  systemdInhibit: '/nonexistent/notrecode-inhibitor',
  powershell: '/nonexistent/notrecode-inhibitor',
}

describe('a missing inhibitor tool', () => {
  it.live('never shows a warning: the hold answers a handle, and the status carries the failure with its fix', () =>
    Effect.gen(function* () {
      const logs = collected()
      yield* Effect.scoped(
        Effect.gen(function* () {
          const services = yield* Layer.build(systemInhibitorLayer({ commands: missingTools }))
          const inhibitor = Context.get(services, SleepInhibitor)
          const keepAwake = yield* counter({ enabled: true, inhibitor })
          const logging = Effect.provideService(Logger.CurrentLoggers, new Set([logs.logger]))

          // The work it was protecting still runs: a hold that cannot start answers a handle that holds nothing.
          yield* keepAwake.retain(aRun).pipe(logging)
          const status = yield* keepAwake.status.pipe(logging)
          assert.deepStrictEqual(
            status.holders.map(holder => holder.operation),
            ['runs.drive'],
          )
          const failure = Option.getOrThrow(yield* inhibitor.unavailable)
          assert.match(failure.summary, /could not start/u)
          assert.include(status.unavailable ?? '', failure.hint, 'the status names the fix a person applies')
          assert.deepStrictEqual(logs.entries, [], 'nothing reaches the loggers a one-shot command prints')
          // Below the level a person sees is still a record: a second hold logs the same failure for a debug run.
          yield* keepAwake.release(aRun.key).pipe(logging)
          yield* keepAwake.retain(aRun).pipe(logging, Effect.provideService(References.MinimumLogLevel, 'Debug'))
          assert.deepStrictEqual(
            logs.entries.filter(entry => entry.shown),
            [],
            'a one-shot command must not warn about an optional tool',
          )
          assert.isTrue(
            logs.entries.some(entry => entry.message.includes('could not start')),
            'the failure is still logged, below the level a person sees',
          )
        }),
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.live('reports a platform with no inhibitor before any work, and holds nothing for it', () =>
    Effect.gen(function* () {
      const host = yield* Host
      yield* Effect.scoped(
        Effect.gen(function* () {
          const services = yield* Layer.build(systemInhibitorLayer({}))
          const uninhibited = Context.get(services, SleepInhibitor)
          assert.strictEqual(uninhibited.kind, 'none', 'a platform with no tool holds nothing')
          const failure = Option.getOrThrow(yield* uninhibited.unavailable)
          assert.include(failure.summary, 'no sleep inhibitor for aix')
          assert.include(failure.hint, 'No sleep inhibitor is known')
          const keepAwake = yield* counter({ enabled: true, inhibitor: uninhibited })
          const status = yield* keepAwake.status
          assert.strictEqual(status.inhibited, false)
          assert.include(status.unavailable ?? '', failure.hint, 'the status names it before any work asked')
        }).pipe(Effect.provideService(Host, { ...host, platform: 'aix' })),
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})

describe('keep-awake argv', () => {
  const request = { reason: 'a run is in flight', keepDisplayAwake: false, systemSleepOnAc: false }

  it('builds the macOS, Linux and Windows invocations, and no others', () => {
    assert.deepStrictEqual(invocationOf({ platform: 'darwin', pid: 42, request }), { command: 'caffeinate', args: ['-i', '-w', '42'] })
    assert.deepStrictEqual(invocationOf({ platform: 'darwin', pid: 42, request: { ...request, keepDisplayAwake: true, systemSleepOnAc: true } })?.args, [
      '-i',
      '-d',
      '-s',
      '-w',
      '42',
    ])
    const linux = invocationOf({ platform: 'linux', pid: 42, request })
    assert.strictEqual(linux?.command, 'systemd-inhibit')
    assert.deepStrictEqual(linux?.args.slice(0, 4), ['--what=idle:sleep', '--who=notrecode', '--why=a run is in flight', '--mode=block'])
    assert.strictEqual(linux?.args.at(-1), '42', 'the held child polls notrecode, so an assertion never outlives it')
    const windows = invocationOf({ platform: 'win32', pid: 42, request })
    assert.strictEqual(windows?.command, 'powershell')
    assert.match(windows?.args.at(-1) ?? '', /SetThreadExecutionState/u)
    assert.match(windows?.args.at(-1) ?? '', /Get-Process -Id 42/u)
    assert.strictEqual(invocationOf({ platform: 'aix', pid: 42, request }), null)
  })

  it('keeps the reason one bounded line', () => {
    const why = (reason: string) => invocationOf({ platform: 'linux', pid: 42, request: { ...request, reason } })?.args[2]
    assert.strictEqual(why('  a run\nis in flight  '), '--why=a run is in flight')
    assert.strictEqual(why('x'.repeat(500))?.length, '--why='.length + 200)
  })
})

describe('the keep-awake plugin', () => {
  it.live('a call in flight holds the assertion, and releasing it gives the assertion back', () =>
    Effect.gen(function* () {
      const fake = yield* fakeInhibitor()
      const started = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const kernel = yield* makeKernel([probePlugin({ started, release }), keepAwakePlugin({ watched })], {}).pipe(
        Effect.provide(Layer.succeed(SleepInhibitor, fake.service)),
      )
      const running = yield* Effect.forkChild(kernel.invoke(work, { runId: 'run-1' }))
      yield* Deferred.await(started)

      // Observers are detached (the kernel never puts an observation on the result path): the holder appears a tick later.
      const held = yield* awaitStatus(kernel, status => status.holders.length > 0)
      assert.deepStrictEqual(
        held.holders.map(holder => holder.subject),
        ['run-1'],
      )
      assert.strictEqual(yield* fake.holds(), 1)

      yield* Deferred.succeed(release, undefined)
      assert.deepStrictEqual(yield* Fiber.join(running), { done: true }, 'the observed call still answered what it does')
      const after = yield* awaitStatus(kernel, status => status.holders.length === 0)
      assert.strictEqual(after.inhibited, false)
      assert.strictEqual(yield* fake.releases(), 1)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('keepAwake.watch pushes the status on subscribing, then when work starts and when it ends', () =>
    Effect.gen(function* () {
      const fake = yield* fakeInhibitor()
      const first = { started: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() }
      const kernel = yield* makeKernel([probePlugin(first), keepAwakePlugin({ watched })], {}).pipe(Effect.provide(Layer.succeed(SleepInhibitor, fake.service)))
      const pushed = yield* Queue.unbounded<KeepAwakeStatus>()
      yield* Effect.forkScoped(Stream.runForEach(kernel.stream(keepAwakeWatch, {}), status => Queue.offer(pushed, status)))
      const subjects = Effect.map(Queue.take(pushed), status => status.holders.map(holder => holder.subject))

      assert.deepStrictEqual(yield* subjects, [], 'the first push is the status itself')
      const running = yield* Effect.forkChild(kernel.invoke(work, { runId: 'run-1' }))
      assert.deepStrictEqual(yield* subjects, ['run-1'])
      yield* Deferred.succeed(first.release, undefined)
      yield* Fiber.join(running)
      assert.deepStrictEqual(yield* subjects, [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('keepAwake.release lets the machine sleep with the call still in flight, and the next call holds it again', () =>
    Effect.gen(function* () {
      const fake = yield* fakeInhibitor()
      const first = { started: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() }
      const kernel = yield* makeKernel([probePlugin(first), keepAwakePlugin({ watched })], {}).pipe(Effect.provide(Layer.succeed(SleepInhibitor, fake.service)))
      const running = yield* Effect.forkChild(kernel.invoke(work, { runId: 'run-1' }))
      yield* Deferred.await(first.started)
      yield* awaitStatus(kernel, status => status.inhibited)

      const released = yield* kernel.invoke(keepAwakeRelease, {})
      assert.strictEqual(released.inhibited, false)
      assert.deepStrictEqual(released.holders, [])
      assert.strictEqual(yield* fake.releases(), 1)

      // A new call is new work: it holds the machine awake again while the released one still runs.
      const next = yield* Effect.forkChild(kernel.invoke(work, { runId: 'run-2' }))
      const held = yield* awaitStatus(kernel, status => status.inhibited)
      assert.deepStrictEqual(
        held.holders.map(holder => holder.subject),
        ['run-2'],
      )
      assert.strictEqual(yield* fake.holds(), 2)

      yield* Deferred.succeed(first.release, undefined)
      yield* Fiber.join(running)
      yield* Fiber.join(next)
      const after = yield* awaitStatus(kernel, status => status.holders.length === 0)
      assert.strictEqual(after.inhibited, false)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live("mode 'on' holds from boot, and closing the kernel's scope releases it", () =>
    Effect.gen(function* () {
      const fake = yield* fakeInhibitor()
      yield* Effect.scoped(
        Effect.gen(function* () {
          const kernel = yield* makeKernel([keepAwakePlugin({ mode: 'on' })], {}).pipe(Effect.provide(Layer.succeed(SleepInhibitor, fake.service)))
          const status = yield* kernel.invoke(keepAwakeStatus, {})
          assert.strictEqual(status.inhibited, true)
          assert.deepStrictEqual(
            status.holders.map(holder => holder.operation),
            ['keep-awake'],
          )
        }),
      )
      assert.strictEqual(yield* fake.releases(), 1)
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
