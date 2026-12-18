import { assert, describe, it } from '@effect/vitest'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { layerEnvSecrets } from '@notrecode/runtime-contracts/secrets'
import { secretsAudit, secretsGrantsApprove, secretsGrantsPropose, secretsGrantsRevoke } from '@notrecode/secret-sharing/contracts'
import { makeSecretSharingPlugin } from '@notrecode/secret-sharing'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { ConfigProvider, Deferred, Effect, Exit, Fiber, FileSystem, Layer, Option, Path, Queue, Schedule, Schema, Stream } from 'effect'
import { type FleetExecEvent, fleetExec } from '../src/contracts.ts'
import { fleetEnroll, fleetPlugin } from '../src/index.ts'
import { type CoordinatorMessage, CoordinatorMessageJson } from '../src/protocol.ts'
import { makeTestCoordinator } from '../src/testing.ts'
import { runWorker } from '../src/worker.ts'
import { live } from './cluster.ts'

/**
 * A real coordinator, a real worker over loopback and the real secret-sharing plugin on one installation: the value is
 * resolved for `fleet:<id>`, sealed to the worker's session key and opened only in its memory. A sentinel proves it never
 * reaches a frame, an output event or the worker's disk.
 */

// 20 s: a worker over a loopback WebSocket and a real `node` process.
const deadline = 20_000
const sentinel = 'sentinel-fleet-api-token-4be1d0'

const as = (id: string, kind: 'human' | 'agent'): Invocation => ({ participant: { id, kind }, scope: {}, correlationId: `corr-${id}` })
const owner = as('local', 'human')
const agent = as('claude', 'agent')

const encodeFrame = Schema.encodeSync(CoordinatorMessageJson)

const start = Effect.fn('exec secrets installation start')(function* (input: { readonly bound: boolean }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-exec-secrets-' })
  const sharing = makeSecretSharingPlugin()
  // Built in the test's scope, not the plugin's setup: the store's connection outlives the setup that opens it.
  const services = yield* Layer.build(
    Layer.mergeAll(
      SqlitePlatform.node({ filename: path.join(directory, 'owner.sqlite') }),
      layerEnvSecrets().pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_SECRET_API_TOKEN: sentinel } })))),
    ),
  )
  const coordinator = yield* makeTestCoordinator({ leaseTtlMs: 10_000, heartbeatMs: 1_000 })
  const kernel = yield* makeKernel([
    fleetPlugin({ coordinator, secretLeaseCheckMs: 50 }),
    definePlugin({ id: sharing.id, version: sharing.version, operations: sharing.operations ?? [], setup: sharing.setup.pipe(Effect.provide(services)) }),
  ])
  const enrollment = yield* kernel.invoke(fleetEnroll, input.bound ? { workerId: 'w1' } : {})
  const home = path.join(directory, 'worker-home')
  const joined = yield* Deferred.make<void>()
  const cancelled = yield* Deferred.make<void>()
  const frames: Array<CoordinatorMessage> = []
  yield* Effect.forkScoped(
    Effect.scoped(
      runWorker({
        url: enrollment.url,
        token: enrollment.token,
        workerId: 'w1',
        homeDirectory: home,
        onJoined: Deferred.succeed(joined, undefined),
        onMessage: message =>
          Effect.gen(function* () {
            frames.push(message)
            if (message._tag === 'Cancel') yield* Deferred.succeed(cancelled, undefined)
          }),
      }),
    ),
  )
  yield* Deferred.await(joined)
  const proposed = yield* kernel
    .invoke(secretsGrantsPropose, { secret: 'API_TOKEN', machine: 'fleet:w1', machineLabel: 'w1', scope: 'fleet' })
    .pipe(withInvocation(agent))
  yield* kernel.invoke(secretsGrantsApprove, { id: proposed.grant.id }).pipe(withInvocation(owner))

  return { kernel, home, frames, cancelled, grant: proposed.grant.id }
})

/** Every file the worker left under its home, read back: where a leaked value would sit. */
const filesUnder = (directory: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const entries = yield* fs.readDirectory(directory, { recursive: true })
    const contents = yield* Effect.forEach(entries, entry =>
      Effect.flatMap(fs.stat(path.join(directory, entry)), info =>
        info.type === 'File' ? Effect.map(fs.readFileString(path.join(directory, entry)), text => [text]) : Effect.succeed([]),
      ),
    )

    return contents.flat()
  })

const isAlive = (pid: number) =>
  Effect.sync(() => {
    try {
      // Signal 0 probes for the process without sending anything.
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  })

describe('fleet.exec with secrets', () => {
  it.live(
    'opens a granted secret only in the worker: never in a frame, an output event or on its disk',
    () =>
      live(
        Effect.gen(function* () {
          const installation = yield* start({ bound: true })
          const events = Array.from(
            yield* Stream.runCollect(
              installation.kernel.stream(fleetExec, {
                workerId: 'w1',
                binary: process.execPath,
                args: ['-e', 'console.log("token:" + process.env.TOKEN); console.log("length:" + process.env.TOKEN.length)'],
                secrets: [{ secret: 'API_TOKEN', env: 'TOKEN' }],
                timeoutMs: 10_000,
              }),
            ),
          )
          const stdout = events.flatMap(event => (event._tag === 'Stdout' ? [event.text] : [])).join('')
          assert.include(stdout, 'token:[redacted:TOKEN]')
          assert.include(stdout, `length:${sentinel.length}`)
          assert.notInclude(JSON.stringify(events), sentinel)
          const runStream = installation.frames.find(frame => frame._tag === 'RunStream')
          assert.isDefined(runStream)
          assert.strictEqual(runStream?._tag === 'RunStream' ? runStream.secrets?.length : 0, 1)
          assert.notInclude(installation.frames.map(frame => encodeFrame(frame)).join('\n'), sentinel)
          for (const contents of yield* filesUnder(installation.home)) assert.notInclude(contents, sentinel)
        }),
      ),
    deadline,
  )

  it.live(
    'revoking the grant stops the run and cancels its program on the worker',
    () =>
      live(
        Effect.gen(function* () {
          const installation = yield* start({ bound: true })
          const events = yield* Queue.unbounded<FleetExecEvent>()
          const consuming = yield* Effect.forkScoped(
            Stream.runForEach(
              installation.kernel.stream(fleetExec, {
                workerId: 'w1',
                binary: process.execPath,
                args: ['-e', 'console.log("pid:" + process.pid); setInterval(() => {}, 1_000)'],
                secrets: [{ secret: 'API_TOKEN' }],
                timeoutMs: 60_000,
              }),
              event => Queue.offer(events, event),
            ),
          )
          const first = yield* Queue.take(events).pipe(Effect.timeoutOption('10 seconds'))
          const pid = Option.isSome(first) && first.value._tag === 'Stdout' ? Number(/pid:(\d+)/u.exec(first.value.text)?.[1]) : Number.NaN
          assert.isTrue(Number.isInteger(pid), 'the program printed its pid before the revoke')

          yield* installation.kernel.invoke(secretsGrantsRevoke, { id: installation.grant, confirm: true }).pipe(withInvocation(owner))
          const exit = yield* Fiber.await(consuming).pipe(Effect.timeout('5 seconds'))
          assert.isTrue(Exit.isFailure(exit))
          assert.include(JSON.stringify(exit), 'was revoked')
          yield* Deferred.await(installation.cancelled).pipe(Effect.timeout('5 seconds'))
          yield* isAlive(pid).pipe(Effect.repeat({ schedule: Schedule.spaced('25 millis'), while: alive => alive }), Effect.timeout('5 seconds'))
        }),
      ),
    deadline,
  )

  it.live(
    'an unbound join claiming an offline id gets no secrets, and its run fails saying to bind or rejoin the worker',
    () =>
      live(
        Effect.gen(function* () {
          const installation = yield* start({ bound: false })
          const exit = yield* Effect.exit(
            Stream.runCollect(
              installation.kernel.stream(fleetExec, {
                workerId: 'w1',
                binary: process.execPath,
                args: ['-e', 'console.log(process.env.API_TOKEN)'],
                secrets: [{ secret: 'API_TOKEN' }],
                timeoutMs: 10_000,
              }),
            ),
          )
          assert.isTrue(Exit.isFailure(exit))
          const error = Exit.isFailure(exit) ? exit.cause.reasons.flatMap(reason => (reason._tag === 'Fail' ? [reason.error] : []))[0] : undefined
          assert.strictEqual(error?._tag, 'WorkerNotBound')
          assert.include(error?._tag === 'WorkerNotBound' ? error.hint : '', 'Bind or rejoin')
          assert.isFalse(installation.frames.some(frame => frame._tag === 'RunStream'))
          const audit = yield* installation.kernel.invoke(secretsAudit, {}).pipe(withInvocation(owner))
          assert.deepStrictEqual(audit.entries, [])
        }),
      ),
    deadline,
  )
})
