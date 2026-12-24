import * as NodeSocketServer from '@effect/platform-node/NodeSocketServer'
import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Cause, Deferred, Effect, Exit, FileSystem, Option, Path, Queue, Ref, Schedule, Schema, Scope, Stream } from 'effect'
import { ChildProcess } from 'effect/process'
import { Socket } from 'effect/socket'
import { fleetEnroll, fleetPlugin } from '../src/index.ts'
import { CoordinatorMessageJson, type WorkerMessage, WorkerMessageJson } from '../src/protocol.ts'
import { joinWorker } from '../src/worker-main.ts'
import { live } from './cluster.ts'
import { makeTestCoordinator } from '../src/testing.ts'

/**
 * A rebooted worker has to rejoin with the credential it kept (VISION §11.31). F25 keeps the coordinator's half of a
 * rejoin (its `rejoin-tokens.json`), F26 repairs the session a restart replaces and S17 respects a drain, but nothing was
 * ever written on the machine that reboots: the rejoin token lived in the dead process's memory, so the fleet read
 * `enrollment denied: enrollment token unknown or expired` and the machine stayed out until a person issued a fresh
 * enrollment token (the owner's five reboots and twelve kept-alive gateway losses).
 *
 * `<worker home>/join-credential.json` is that record: owner-only, one credential, bound to the exact coordinator origin
 * and worker id it was issued for. Every test here runs a real daemon — as an OS process where the claim is about a cold
 * boot, in this process where it is about a refusal — over a real loopback WebSocket. 30 s bounds a hang; nothing here
 * asserts anything about speed, and no test waits on a fixed sleep.
 */
const deadline = 30_000

/** One record as this suite writes it by hand: the shape `worker-join-credential.ts` keeps, spelled out here on purpose. */
interface RecordFixture {
  readonly version: 1
  readonly coordinator: string
  readonly workerId: string
  readonly token: string
}

/** The credential record a worker keeps: the one file this suite reads, deletes and arms. */
const credentialPath = (path: Path.Path, home: string) => path.join(home, 'join-credential.json')

const exists = (file: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    return yield* fs.exists(file)
  })

/** The record's text, or none: a file a worker was supposed to keep and did not is nothing, not a failure to read. */
const recordText = (file: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const text = yield* fs.readFileString(file).pipe(Effect.option)

    return text
  })

/** The exit code a supervisor reads: what the process ended with, or -1 when a signal took it (the `SIGKILL` cases). */
const exitCodeOf = <A, E>(ended: Exit.Exit<A, E>): number => (Exit.isSuccess(ended) ? Number(ended.value) : -1)

/**
 * Waits until the daemon has written its own record. The coordinator publishes the join before the worker reads the
 * `Welcome` that carries the credential, so the file is the only signal that the record the reboot needs really exists.
 */
const awaitRecord = (file: string) =>
  exists(file).pipe(Effect.repeat({ until: (present: boolean) => present, schedule: Schedule.spaced('20 millis') }), Effect.timeout('20 seconds'))

/**
 * Waits until the record holds something other than `previous`: the join is published before the daemon reads its
 * `Welcome`, so a replaced credential is the file changing, never a read that happens to land after it.
 */
const awaitRecordText = (file: string, previous: string) =>
  recordText(file).pipe(
    Effect.repeat({
      until: (text: Option.Option<string>) => Option.exists(text, current => current !== previous),
      schedule: Schedule.spaced('20 millis'),
    }),
    Effect.timeout('20 seconds'),
  )

/** Waits until the coordinator no longer holds a live session for `workerId`: what a `kill -9` looks like once reaped. */
const goneFrom = (coordinator: { readonly liveWorkers: Effect.Effect<ReadonlyArray<{ readonly id: string }>> }, workerId: string) =>
  coordinator.liveWorkers.pipe(
    Effect.repeat({
      until: (workers: ReadonlyArray<{ readonly id: string }>) => workers.every(worker => worker.id !== workerId),
      schedule: Schedule.spaced('20 millis'),
    }),
    Effect.timeout('20 seconds'),
  )

/**
 * `worker-main.ts` as its own OS process, the way a rebooted machine starts it: no token on the command line and none in
 * its environment unless the test hands one over, both streams collected (the credential must never appear in either),
 * and the SIGKILL that stands for a power cut.
 */
const spawnWorker = (input: { readonly url: string; readonly id: string; readonly home: string; readonly token?: string | undefined }) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const workerMain = yield* path.fromFileUrl(new URL('../src/worker-main.ts', import.meta.url))
    const collected = yield* Ref.make('')
    const handle = yield* ChildProcess.make(globalThis.process.execPath, [workerMain, '--url', input.url, '--id', input.id, '--home', input.home], {
      // `undefined` removes the variable from the inherited environment: a worker with no token must really have none.
      env: { NOTRECODE_ENROLLMENT_TOKEN: input.token },
      extendEnv: true,
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const collect = (stream: Stream.Stream<Uint8Array, unknown>) =>
      stream.pipe(
        Stream.decodeText(),
        Stream.runForEach(chunk => Ref.update(collected, text => text + chunk)),
        Effect.ignore,
      )
    yield* Effect.forkScoped(collect(handle.stdout))
    yield* Effect.forkScoped(collect(handle.stderr))

    return {
      pid: handle.pid,
      /** Everything the process has printed so far, both streams, in order. */
      output: Ref.get(collected),
      /** How the process ended. A worker a `kill -9` takes fails this, so the exit is read as the value it is. */
      ended: Effect.exit(handle.exitCode),
      kill: (signal: ChildProcess.Signal) => Effect.ignore(handle.kill({ killSignal: signal })),
    }
  })

/**
 * The wire, without the product's coordinator: it records every `Hello` it reads, greets each connection with its own
 * rejoin token, and can end the first connection with the ordinary `1001` a lost socket carries — which is how a test
 * separates "the connection went away" (keep the credential) from "the coordinator refused it" (drop it).
 */
const greetingCoordinator = (input: { readonly heartbeatMs: number; readonly endFirst: boolean }) =>
  Effect.gen(function* () {
    const server = yield* NodeSocketServer.makeWebSocket({ port: 0, host: '127.0.0.1', maxPayload: 1024 * 1024 })
    const hellos = yield* Queue.unbounded<Extract<WorkerMessage, { _tag: 'Hello' }>>()
    const greeted = yield* Ref.make(0)
    const encode = Schema.encodeSync(CoordinatorMessageJson)
    yield* Effect.forkScoped(
      server
        .run(socket =>
          Effect.scoped(
            Effect.gen(function* () {
              const count = yield* Ref.updateAndGet(greeted, previous => previous + 1)
              const writer = yield* socket.writer
              const pull = yield* Socket.readerString(socket)
              for (const text of yield* pull) {
                const frame = Schema.decodeUnknownOption(WorkerMessageJson)(text)
                if (Option.isNone(frame) || frame.value._tag !== 'Hello') continue
                yield* Queue.offer(hellos, frame.value)
                yield* writer.write(encode({ _tag: 'Welcome', heartbeatMs: input.heartbeatMs, wireVersion: 2, rejoinToken: `rejoin-${count}` }))
                if (input.endFirst && count === 1) yield* writer.write(new Socket.CloseEvent(1001, 'lost'))
              }
            }),
          ),
        )
        .pipe(Effect.ignore),
    )

    const address = server.address
    const port = address._tag === 'InetAddressV4' || address._tag === 'InetAddressV6' ? address.port : 0
    return { url: `ws://127.0.0.1:${port}`, hellos }
  })

describe('fleet worker cold rejoin', () => {
  // 30 s: three OS processes, a real coordinator, and the SIGKILL that stands for a reboot.
  it.live(
    'a clean worker process rejoins after losing all memory',
    () =>
      live(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-cold-rejoin-' })
          const home = path.join(root, 'worker')
          const file = credentialPath(path, home)
          const coordinator = yield* makeTestCoordinator({ leaseTtlMs: 10_000, heartbeatMs: 100 })
          const kernel = yield* makeKernel([fleetPlugin({ coordinator })])
          const enrollment = yield* kernel.invoke(fleetEnroll, { workerId: 'cold-1' })

          // Worker A: what a person starts by hand, with the enrollment token `notre fleet enroll` issued.
          const first = yield* spawnWorker({ url: enrollment.url, id: 'cold-1', home, token: enrollment.token })
          yield* coordinator.awaitWorker('cold-1').pipe(Effect.timeout('20 seconds'))
          yield* awaitRecord(file)
          const kept = yield* recordText(file)
          assert.isTrue(Option.isSome(kept), 'the Welcome this session was handed is kept on disk, or a reboot has nothing to present')
          assert.include(Option.getOrThrow(kept), '"workerId":"cold-1"', 'the record names the worker it belongs to')
          assert.notInclude(Option.getOrThrow(kept), enrollment.token, 'the enrollment token is spent by the join and is never what is kept')
          const firstMode = (yield* fs.stat(file)).mode & 0o777
          assert.strictEqual(firstMode, 0o600, 'only the account that runs this worker can read its credential')

          // The power cut: the process is gone with no drain, no cleanup and nothing in memory, and its enrollment token
          // was spent by the join it made, so no token a person holds can bring this worker back.
          yield* first.kill('SIGKILL')
          yield* first.ended
          yield* goneFrom(coordinator, 'cold-1')

          // The reboot: a new process, the same home and URL, and no token typed or exported anywhere.
          const second = yield* spawnWorker({ url: enrollment.url, id: 'cold-1', home })
          const back = yield* coordinator.awaitWorker('cold-1').pipe(Effect.timeoutOption('20 seconds'))
          assert.isTrue(Option.isSome(back), `a clean worker process rejoined with the credential this machine kept: ${yield* second.output}`)
          const rejoinedWith = yield* recordText(file)
          assert.isTrue(Option.isSome(rejoinedWith), 'the session it rejoined kept a credential of its own')

          // Re-enrolling supersedes the record: a token a person hands over always wins, and replaces what was kept.
          yield* second.kill('SIGKILL')
          yield* second.ended
          yield* goneFrom(coordinator, 'cold-1')
          const fresh = yield* kernel.invoke(fleetEnroll, { workerId: 'cold-1' })
          const third = yield* spawnWorker({ url: enrollment.url, id: 'cold-1', home, token: fresh.token })
          yield* coordinator.awaitWorker('cold-1').pipe(Effect.timeout('20 seconds'))
          const superseded = yield* awaitRecordText(file, Option.getOrThrow(rejoinedWith))
          assert.isTrue(Option.isSome(superseded))
          assert.notStrictEqual(Option.getOrThrow(superseded), Option.getOrThrow(rejoinedWith), 'the re-enrollment replaced the credential it superseded')
          assert.notInclude(Option.getOrThrow(superseded), fresh.token, 'the enrollment token itself is never written down')

          // A completed drain is the operator taking this machine out of the fleet: the credential it ends with is gone,
          // so the next boot cannot silently undo the drain by joining again.
          yield* coordinator.drain('cold-1', 5_000)
          const drained = yield* third.ended
          const drainedOutput = yield* third.output
          assert.strictEqual(exitCodeOf(drained), 0, 'a drained worker says how it ended and stops')
          assert.include(drainedOutput, 'drained at')
          assert.isFalse(yield* exists(file), 'the drain drops the credential of the worker it drained')
          assert.notInclude(drainedOutput, Option.getOrThrow(superseded), 'the credential never reaches a log line')

          // A drained machine with no credential and no token is not a join at all: it fails before it dials.
          const fourth = yield* spawnWorker({ url: enrollment.url, id: 'cold-1', home })
          const refused = yield* fourth.ended.pipe(Effect.timeoutOption('20 seconds'))
          assert.isTrue(Option.isSome(refused), 'a worker with no credential and no token does not hang')
          assert.notStrictEqual(exitCodeOf(Option.getOrThrow(refused)), 0, 'a drained worker cannot rejoin by itself')
          assert.notInclude(yield* fourth.output, Option.getOrThrow(superseded))
        }),
      ),
    deadline,
  )

  // 30 s: three coordinators behind one listener, and two OS processes that present what the record holds.
  it.live(
    'a refused credential is kept and retried until the coordinator that issued it answers again',
    () =>
      live(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-refused-credential-' })
          const home = path.join(root, 'worker')
          const file = credentialPath(path, home)
          const rejoinFile = path.join(root, 'coordinator', 'fleet', 'rejoin-tokens.json')
          // The credential is bound to the coordinator's origin, port included, so every coordinator answers on one port.
          // Closing the listener and binding its port again races every outbound socket for that freed ephemeral port
          // (EADDRINUSE on CircleCI #878): the listener outlives each coordinator and serves the next one instead.
          const listener = yield* NodeSocketServer.makeWebSocket({ port: 0, host: '127.0.0.1', maxPayload: 256 * 1024 * 1024 })
          const coordinatorOn = (rejoin: string | undefined) =>
            makeTestCoordinator({ leaseTtlMs: 10_000, heartbeatMs: 100, rejoinFile: rejoin, listen: () => Effect.succeed(listener) })
          const issuerScope = yield* Scope.make()
          const issuer = yield* coordinatorOn(rejoinFile).pipe(Scope.provide(issuerScope))
          const kernel = yield* makeKernel([fleetPlugin({ coordinator: issuer })])
          const enrollment = yield* kernel.invoke(fleetEnroll, { workerId: 'cold-1' })
          const worker = yield* spawnWorker({ url: enrollment.url, id: 'cold-1', home, token: enrollment.token })
          yield* issuer.awaitWorker('cold-1').pipe(Effect.timeout('20 seconds'))
          yield* awaitRecord(file)
          yield* worker.kill('SIGKILL')
          yield* worker.ended
          yield* goneFrom(issuer, 'cold-1')
          const kept = Option.getOrThrow(yield* recordText(file))
          yield* Scope.close(issuerScope, Exit.void)

          // Another coordinator answers the origin — a scratch serve that took the fleet port, or one that lost its rejoin
          // file. It never issued this credential, so its refusal says nothing about whether the issuer still honours it.
          const strangerScope = yield* Scope.make()
          yield* coordinatorOn(undefined).pipe(Scope.provide(strangerScope))
          const refused = yield* spawnWorker({ url: enrollment.url, id: 'cold-1', home })
          yield* refused.output.pipe(
            Effect.repeat({ until: (text: string) => text.includes('enrollment denied'), schedule: Schedule.spaced('20 millis') }),
            Effect.timeout('20 seconds'),
          )
          const stillRunning = yield* refused.ended.pipe(Effect.timeout('2 seconds'), Effect.option)
          assert.isTrue(Option.isNone(stillRunning), `a refused credential keeps the daemon retrying: ${yield* refused.output}`)
          assert.isTrue(Option.contains(yield* recordText(file), kept), 'a refused credential is kept for the coordinator that issued it')
          yield* Scope.close(strangerScope, Exit.void)

          // The issuer is back with the rejoin file it kept: the same daemon rejoins on its own, no person and no token.
          const returned = yield* coordinatorOn(rejoinFile)
          yield* returned.awaitWorker('cold-1').pipe(Effect.timeout('20 seconds'))
          assert.notInclude(yield* refused.output, kept, 'the credential it presented never reaches the log')
          yield* refused.kill('SIGTERM')
        }),
      ),
    deadline,
  )

  // 15 s: a wire-level greeting coordinator and one in-process daemon, as `worker-reconnect.test.ts` runs them.
  it.live(
    'an explicit token wins and a lost connection keeps the record',
    () =>
      live(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-kept-credential-' })
          const home = path.join(root, 'worker')
          const file = credentialPath(path, home)
          const greeting = yield* greetingCoordinator({ heartbeatMs: 1_000, endFirst: true })
          yield* fs.makeDirectory(home, { recursive: true })
          // A credential an earlier boot kept here: the explicit token has to supersede it, and the record has to survive
          // the connection that ends afterwards.
          yield* fs.writeFileString(file, JSON.stringify({ version: 1, coordinator: greeting.url, workerId: 'w1', token: 'recorded-token' }), { mode: 0o600 })
          const joins = yield* Ref.make(0)
          const rejoined = yield* Deferred.make<void>()
          const statuses = yield* Queue.unbounded<string>()
          yield* Effect.forkScoped(
            joinWorker(
              { url: greeting.url, workerId: 'w1', home, token: 'explicit-token' },
              {
                onJoined: Effect.gen(function* () {
                  const count = yield* Ref.updateAndGet(joins, joined => joined + 1)
                  if (count === 2) yield* Deferred.succeed(rejoined, undefined)
                }),
                onStatus: line => Queue.offer(statuses, line).pipe(Effect.asVoid),
                reconnect: Schedule.spaced('10 millis'),
              },
            ),
          )
          yield* Deferred.await(rejoined).pipe(Effect.timeout('10 seconds'))
          const firstHello = yield* Queue.take(greeting.hellos).pipe(Effect.timeout('10 seconds'))
          const secondHello = yield* Queue.take(greeting.hellos).pipe(Effect.timeout('10 seconds'))
          assert.strictEqual(firstHello.token, 'explicit-token', 'an explicit enrollment token wins over the record it supersedes')
          assert.strictEqual(secondHello.token, 'rejoin-1', 'the rejoin presents the token the lost session was handed')
          const kept = Option.getOrThrow(yield* recordText(file))
          assert.notInclude(kept, 'recorded-token', 'the record holds the newest credential, not the one it replaced')
          assert.include(kept, 'rejoin-2', 'a lost connection keeps the record, and the replacement it was handed with it')
          const lines = yield* Queue.takeAll(statuses)
          const printed = [...lines].join('\n')
          assert.notInclude(printed, 'explicit-token', 'a status line never carries a credential')
          assert.notInclude(printed, 'recorded-token')
        }),
      ),
    deadline,
  )

  // 15 s: refusals decided before a socket is dialled, plus one greeting coordinator for the record that cannot be written.
  it.live(
    'a record that is not this worker\u2019s, or cannot be kept, fails before dialling',
    () =>
      live(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-refused-credential-' })
          /** A join that must fail on its record: the URL answers nothing, so dialling it would be a different error. */
          const refusal = (home: string, workerId: string) =>
            joinWorker({ url: 'ws://127.0.0.1:1', workerId, home }).pipe(
              Effect.flip,
              Effect.map(error => (error._tag === 'JoinCredentialError' ? error : { _tag: error._tag, message: '', hint: '' })),
            )
          const write = (home: string, record: RecordFixture, mode: number) =>
            Effect.gen(function* () {
              yield* fs.makeDirectory(home, { recursive: true })
              yield* fs.writeFileString(credentialPath(path, home), JSON.stringify(record))
              // Set afterwards: the mode of a new file is cut by the umask, and a fleet test run has 077.
              yield* fs.chmod(credentialPath(path, home), mode)
            })

          // No record at all: the machine has never joined, so a token is the only way in and the hint says how.
          const missing = yield* refusal(path.join(root, 'never-joined'), 'w1')
          assert.strictEqual(missing._tag, 'JoinCredentialError', 'a home with no credential refuses the join before dialling')
          assert.include(missing.hint, 'notre fleet enroll --worker-id w1')

          // A record for another coordinator, and one for another worker id: neither is this worker's credential.
          const elsewhere = path.join(root, 'elsewhere')
          yield* write(elsewhere, { version: 1, coordinator: 'ws://other.example:7340', workerId: 'w1', token: 'other-token' }, 0o600)
          const foreignCoordinator = yield* refusal(elsewhere, 'w1')
          assert.strictEqual(foreignCoordinator._tag, 'JoinCredentialError')
          assert.include(foreignCoordinator.message, 'ws://other.example:7340')
          assert.notInclude(foreignCoordinator.message, 'other-token', 'a refusal never prints the credential it refused')
          const foreignWorker = yield* refusal(elsewhere, 'w2')
          assert.strictEqual(foreignWorker._tag, 'JoinCredentialError')
          assert.include(foreignWorker.message, 'w1')

          // A record another account can read is not a credential: joining with it would hand them the fleet.
          const open = path.join(root, 'open')
          yield* write(open, { version: 1, coordinator: 'ws://127.0.0.1:1', workerId: 'w1', token: 'open-token' }, 0o644)
          const readable = yield* refusal(open, 'w1')
          assert.strictEqual(readable._tag, 'JoinCredentialError')
          assert.include(readable.hint, 'chmod 600')

          // A record that cannot be written is not a durable join: the session ends before the ready line, with the fix.
          const blocked = path.join(root, 'blocked')
          yield* fs.makeDirectory(credentialPath(path, blocked), { recursive: true })
          const greeting = yield* greetingCoordinator({ heartbeatMs: 1_000, endFirst: false })
          const joined = yield* Ref.make(false)
          const ended = yield* joinWorker(
            { url: greeting.url, workerId: 'w1', home: blocked, token: 'enrollment-token' },
            { onJoined: Ref.set(joined, true), onStatus: () => Effect.void, reconnect: Schedule.spaced('10 millis') },
          ).pipe(Effect.exit)
          assert.isTrue(Exit.isFailure(ended), 'a session whose credential cannot be recorded does not look like a join')
          assert.isFalse(yield* Ref.get(joined), 'the daemon never announced a join it could not make durable')
          const reported = Exit.isFailure(ended) ? Cause.pretty(ended.cause) : ''
          assert.include(reported, 'join credential for', `the session ends with the record it could not write: ${reported}`)
        }),
      ),
    deadline,
  )
})
