import { assert, describe, it } from '@effect/vitest'
import * as NodeFileSystem from '@effect/platform-node/NodeFileSystem'
import * as NodePath from '@effect/platform-node/NodePath'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { Effect, Exit, Fiber, FileSystem, Layer, Logger, Path, Ref } from 'effect'
import { TestClock } from 'effect/testing'
import { BackupArchive } from '../src/backup-archive.ts'
import { InstallationBackup } from '../src/backup.ts'
import { BackupFailed } from '../src/backup-contracts.ts'
import { defaultLevel } from '../src/compression.ts'
import { defaultRetry, Gate, type GateAttempt, type GateState, recordName } from '../src/gate-backup.ts'

const node = Layer.mergeAll(NodeFileSystem.layer, NodePath.layer)

interface Logged {
  readonly level: string
  readonly text: string
}

/** Runs `effect` with a logger that keeps each line instead of printing it: the cut's one line is what a boot reads. */
const collecting = <A, E, R>(effect: Effect.Effect<A, E, R>, into: Array<Logged>) => {
  const collector = Logger.make<unknown, void>(options => {
    const message = Array.isArray(options.message) ? options.message : [options.message]
    into.push({ level: options.logLevel, text: message.map(part => String(part)).join(' ') })
  })

  return Effect.provide(effect, Logger.layer([collector], { mergeWithExisting: false }))
}

/** A gate home: a database, and `backups/gate` beside it holding the record and the archives. */
const gateHome = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-gate-' })
  const dataDir = path.join(home, 'data')
  yield* fs.makeDirectory(dataDir, { recursive: true })
  const sqlite = path.join(dataDir, 'notrecode.sqlite')
  const gate = path.join(home, 'backups', 'gate')
  const record = path.join(gate, recordName)

  return { home, dataDir, sqlite, gate, record }
})

/** The working copies a gate attempt leaves behind, by their two prefixes. */
const leftoversOf = (fs: FileSystem.FileSystem, gate: string) =>
  Effect.map(fs.readDirectory(gate).pipe(Effect.orElseSucceed(() => [])), names =>
    names.filter(name => name.startsWith('notrecode-backup-') || name.startsWith('.notrecode-backup-')),
  )

const archiveAt = (gate: string, minute: number) => `${gate}/notrecode-20261222T1254${String(minute % 100).padStart(2, '0')}Z.tar.gz`

/**
 * The child's own work, as `backup-main.ts` does it: name the pid and the two working copies, take the archive, remove
 * the record. Forked by a test, it outlives the server that waits for it exactly as the detached child does.
 */
const takeArchive = (input: {
  readonly home: string
  readonly dataDir: string
  readonly sqlite: string
  readonly gate: string
  readonly record: string
  readonly archive: string
  readonly pid: number
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const attempt: GateAttempt = {
      phase: 'running',
      pid: input.pid,
      startedAt: 0,
      archive: input.archive,
      scratch: [`${input.gate}/notrecode-backup-${input.pid}-abcd`, `${input.gate}/.notrecode-backup-${input.pid}-abcd`],
    }
    yield* Gate.writeState(input.record, { attempt })
    const written = yield* InstallationBackup.backup({
      home: input.home,
      dataDir: input.dataDir,
      sqlite: input.sqlite,
      input: { out: input.archive },
      paths: { scratch: attempt.scratch[0] ?? '', stage: attempt.scratch[1] ?? '' },
      level: defaultLevel,
    })
    yield* fs.remove(input.record, { force: true })

    return written.archive
  })

const attemptAt = (input: Partial<GateAttempt>): GateAttempt => ({
  phase: 'running',
  pid: 424_242,
  startedAt: 1_000,
  archive: '/home/backups/gate/notrecode-20261222T125400Z.tar.gz',
  scratch: [],
  ...input,
})

const stateOf = (input: { readonly attempt?: GateAttempt; readonly cut?: { readonly at: number; readonly attempts: number } }): GateState => ({
  ...(input.attempt === undefined ? {} : { attempt: input.attempt }),
  ...(input.cut === undefined ? {} : { cut: input.cut }),
})

describe('the gate decides what to do from its record', () => {
  it('joins a live attempt, reaps a dead one, waits out a cut and refuses without room', () => {
    const base = { now: 1_000_000, freeBytes: 10_000_000_000, needBytes: 1_000, retry: defaultRetry }
    assert.deepStrictEqual(Gate.decide({ ...base, state: undefined, alive: false }), { _tag: 'Spawn' }, 'a fresh gate takes one')
    assert.deepStrictEqual(Gate.decide({ ...base, state: stateOf({ attempt: attemptAt({}) }), alive: true })._tag, 'Join', 'a live owner is joined')
    assert.deepStrictEqual(Gate.decide({ ...base, state: stateOf({ attempt: attemptAt({}) }), alive: false })._tag, 'Reap', 'a dead owner is reaped')
    assert.deepStrictEqual(
      Gate.decide({ ...base, state: stateOf({ attempt: attemptAt({ phase: 'claiming', startedAt: base.now - 500 }) }), alive: false })._tag,
      'Join',
      'a claim younger than the grace is still being taken over by its child',
    )
    assert.deepStrictEqual(
      Gate.decide({ ...base, state: stateOf({ attempt: attemptAt({ phase: 'claiming', startedAt: base.now - 120_000 }) }), alive: false })._tag,
      'Reap',
      'a claim no child ever took over is a cut',
    )
    assert.deepStrictEqual(Gate.decide({ ...base, freeBytes: 10, state: undefined, alive: false }), { _tag: 'Full', freeBytes: 10, needBytes: 1_000 })
    assert.deepStrictEqual(Gate.decide({ ...base, state: stateOf({ cut: { at: 900_000, attempts: 1 } }), alive: false }), {
      _tag: 'Wait',
      until: 1_500_000,
      attempts: 1,
    })
    assert.deepStrictEqual(
      Gate.decide({ ...base, now: 1_500_000, state: stateOf({ cut: { at: 900_000, attempts: 1 } }), alive: false }),
      { _tag: 'Spawn' },
      'once the ten minutes are over the attempt runs',
    )
    assert.deepStrictEqual(Gate.decide({ ...base, state: stateOf({ cut: { at: 900_000, attempts: 2 } }), alive: false }), {
      _tag: 'Wait',
      until: 2_100_000,
      attempts: 2,
    })
    assert.deepStrictEqual(
      Gate.decide({ ...base, state: stateOf({ cut: { at: 0, attempts: 40 } }), alive: false }),
      { _tag: 'Wait', until: defaultRetry.maxMinutes * 60_000, attempts: 40 },
      'the wait stops doubling at six hours',
    )
  })
})

describe('a gate backup a restart interrupts', () => {
  it.live(
    'keeps its attempt on disk while the server goes, and the next server joins it instead of starting a second one',
    () =>
      Effect.gen(function* () {
        const dirs = yield* gateHome
        yield* Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          // The child lives in the test's scope, not the server's: interrupting the server leaves it running, which is
          // what a detached process does.
          const scope = yield* Effect.scope
          const launches = yield* Ref.make(0)
          const launcher = {
            launch: (input: { readonly args: ReadonlyArray<string> }) =>
              Effect.gen(function* () {
                yield* Ref.update(launches, count => count + 1)
                const child = yield* Effect.forkIn(takeArchive({ ...dirs, archive: input.args[3] ?? '', pid: 4_242 }), scope)

                return { pid: 4_242, exitCode: Fiber.await(child).pipe(Effect.map(exit => (Exit.isSuccess(exit) ? 0 : 1))) }
              }),
          }
          const ask = () =>
            InstallationBackup.recent({
              home: dirs.home,
              dataDir: dirs.dataDir,
              sqlite: dirs.sqlite,
              maxAgeMillis: 24 * 3_600_000,
              launcher,
              alive: () => Effect.succeed(true),
              freeBytes: () => Effect.succeed(10_000_000_000),
              gate: { every: '1 millis', waitFor: '1 minute' },
            })
          const waiting = yield* Effect.forkChild(ask())
          // The attempt is on disk before this server waits on it: a restart from here loses nothing.
          yield* Gate.readState(dirs.record).pipe(Effect.repeat({ until: state => state?.attempt?.phase === 'running' }))
          const claimed = yield* Gate.readState(dirs.record)
          assert.strictEqual(claimed?.attempt?.pid, 4_242)
          assert.lengthOf(claimed?.attempt?.scratch ?? [], 2, 'the child took the claim over and named its two working copies')
          // The restart: the server that was waiting goes away.
          yield* Fiber.interrupt(waiting)
          assert.isTrue(yield* fs.exists(dirs.record), 'the record outlives the server that wrote it')

          // The next server joins the same attempt and takes no second one.
          const joined = yield* ask()
          assert.isTrue(yield* fs.exists(joined.archive))
          assert.strictEqual(joined.archive, claimed?.attempt?.archive)
          assert.strictEqual(yield* Ref.get(launches), 1, 'one child for the whole hand-over')
          assert.isFalse(yield* fs.exists(dirs.record), 'a finished attempt leaves no record')
          assert.deepStrictEqual(yield* leftoversOf(fs, dirs.gate), [], 'a finished attempt leaves no working copy')
        }).pipe(Effect.provide(SqlitePlatform.node({ filename: dirs.sqlite })))
      }).pipe(Effect.provide(node)),
    // A real backup of a small database, and a join that waits for its archive.
    30_000,
  )

  it.live(
    'answers with its next step when the attempt outlasts the join, and starts no second child',
    () =>
      Effect.gen(function* () {
        const dirs = yield* gateHome
        yield* Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          yield* fs.makeDirectory(dirs.gate, { recursive: true })
          const attempt = attemptAt({ pid: 4_242, archive: archiveAt(dirs.gate, 42) })
          yield* Gate.writeState(dirs.record, { attempt })
          const launches = yield* Ref.make(0)
          const waiting = yield* Effect.forkChild(
            InstallationBackup.recent({
              home: dirs.home,
              dataDir: dirs.dataDir,
              sqlite: dirs.sqlite,
              maxAgeMillis: 24 * 3_600_000,
              alive: () => Effect.succeed(true),
              freeBytes: () => Effect.succeed(10_000_000_000),
              launcher: { launch: () => Ref.update(launches, count => count + 1).pipe(Effect.as({ pid: 1, exitCode: Effect.succeed(0) })) },
              gate: { every: '5 millis', waitFor: '100 millis' },
            }).pipe(Effect.flip),
          )
          const outcome = yield* Fiber.join(waiting)
          assert.instanceOf(outcome, BackupFailed)
          assert.include(outcome.message, 'is still being written')
          assert.include(outcome.hint, 'It keeps running on its own')
          assert.strictEqual(yield* Ref.get(launches), 0, 'a join never starts a child')
          assert.deepInclude(yield* Gate.readState(dirs.record), { attempt })
        }).pipe(Effect.provide(SqlitePlatform.node({ filename: dirs.sqlite })))
      }).pipe(Effect.provide(node)),
    30_000,
  )

  it.effect(
    'a server killed mid-backup: the next boot removes the copies it can prove dead, backs off, and says so in one line',
    () =>
      Effect.gen(function* () {
        const dirs = yield* gateHome
        yield* Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          yield* fs.makeDirectory(dirs.gate, { recursive: true })
          // What a `kill -9` leaves: the record, the snapshot's directory and the staged archive.
          const scratch = path.join(dirs.gate, 'notrecode-backup-4242-abcd1234')
          const stage = path.join(dirs.gate, '.notrecode-backup-4242-abcd1234')
          yield* fs.makeDirectory(scratch, { recursive: true })
          yield* fs.makeDirectory(stage, { recursive: true })
          yield* fs.writeFileString(path.join(scratch, 'database.sqlite'), 'half a snapshot')
          yield* fs.writeFileString(path.join(stage, 'archive.tar.gz'), 'half an archive')
          const kept = archiveAt(dirs.gate, 20)
          yield* fs.writeFileString(kept, 'the last archive that finished')
          yield* Gate.writeState(dirs.record, { attempt: attemptAt({ pid: 4_242, scratch: [scratch, stage], archive: archiveAt(dirs.gate, 42) }) })
          const lines: Array<Logged> = []
          const launches = yield* Ref.make(0)
          const ask = () =>
            InstallationBackup.recent({
              home: dirs.home,
              dataDir: dirs.dataDir,
              sqlite: dirs.sqlite,
              maxAgeMillis: 24 * 3_600_000,
              alive: () => Effect.succeed(false),
              freeBytes: () => Effect.succeed(10_000_000_000),
              launcher: {
                launch: (input: { readonly args: ReadonlyArray<string> }) =>
                  Effect.gen(function* () {
                    yield* Ref.update(launches, count => count + 1)
                    yield* takeArchive({ ...dirs, archive: input.args[3] ?? '', pid: 4_244 })

                    return { pid: 4_244, exitCode: Effect.succeed(0) }
                  }),
              },
            })
          const outcome = yield* collecting(ask().pipe(Effect.flip), lines)
          assert.instanceOf(outcome, BackupFailed)
          assert.include(outcome.message, 'cut once')
          assert.include(outcome.message, 'next attempt is in 10 min')
          assert.strictEqual(yield* Ref.get(launches), 0, 'a cut paces the next attempt instead of starting one')
          assert.deepStrictEqual(yield* leftoversOf(fs, dirs.gate), [], 'the working copies of a proven dead attempt are gone')
          assert.isTrue(yield* fs.exists(kept), 'no archive is ever removed for a cut')
          assert.deepStrictEqual(yield* Gate.readState(dirs.record), { cut: { at: 0, attempts: 1 } })
          const cutLines = lines.filter(line => line.text.includes('gate backup was cut'))
          assert.lengthOf(cutLines, 1, 'one log line, with the next step')
          assert.include(cutLines[0]?.text ?? '', '`notre backup create` takes one now')

          // Once the wait is over the next attempt runs, and its archive ends the pacing.
          yield* TestClock.adjust('11 minutes')
          const written = yield* ask()
          assert.isTrue(written.taken)
          assert.strictEqual(yield* Ref.get(launches), 1)
          assert.isUndefined(yield* Gate.readState(dirs.record))
          assert.deepStrictEqual(yield* leftoversOf(fs, dirs.gate), [], 'a finished attempt leaves no working copy')
        }).pipe(Effect.provide(SqlitePlatform.node({ filename: dirs.sqlite })))
      }).pipe(Effect.provide(node)),
    40_000,
  )

  it.effect(
    'two cuts in a row double the wait: the record a claim and a cut leave keep the cut they found',
    () =>
      Effect.gen(function* () {
        const dirs = yield* gateHome
        yield* Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          yield* fs.makeDirectory(dirs.gate, { recursive: true })
          // The cut behind this boot, and an attempt that expires: its child dies without writing a record of its own.
          yield* Gate.writeState(dirs.record, { cut: { at: 0, attempts: 1 } })
          const claims = yield* Ref.make<ReadonlyArray<GateState['cut']>>([])
          const launches = yield* Ref.make(0)
          const ask = () =>
            InstallationBackup.recent({
              home: dirs.home,
              dataDir: dirs.dataDir,
              sqlite: dirs.sqlite,
              maxAgeMillis: 24 * 3_600_000,
              alive: () => Effect.succeed(false),
              freeBytes: () => Effect.succeed(10_000_000_000),
              launcher: {
                launch: () =>
                  Effect.gen(function* () {
                    yield* Ref.update(launches, count => count + 1)
                    const claimed = yield* Gate.readState(dirs.record)
                    yield* Ref.update(claims, all => [...all, claimed?.cut])

                    return { pid: 4_242, exitCode: Effect.succeed(1) }
                  }),
              },
            })
          const first = yield* ask().pipe(Effect.flip)
          assert.include(first.message, 'next attempt is in 10 min')
          assert.strictEqual(yield* Ref.get(launches), 0, 'a cut paces the next attempt instead of starting one')
          yield* TestClock.adjust('10 minutes')
          const lines: Array<Logged> = []
          const second = yield* collecting(ask().pipe(Effect.flip), lines)
          assert.include(second.message, 'exited with 1', 'the child died without a record of its own')
          assert.deepStrictEqual(
            yield* Ref.get(claims),
            [{ at: 0, attempts: 1 }],
            'the claim keeps the cut it found: dropped, every wait would be ten minutes again',
          )
          assert.strictEqual(yield* Ref.get(launches), 1)
          assert.deepStrictEqual((yield* Gate.readState(dirs.record))?.cut, { at: 600_000, attempts: 2 })
          const cuts = lines.filter(line => line.text.includes('gate backup was cut'))
          assert.lengthOf(cuts, 1, 'one line per cut')
          assert.include(cuts[0]?.text ?? '', 'cut 2 times')
          assert.include(cuts[0]?.text ?? '', 'next attempt is in 20 min', 'the second cut waits twice as long as the first')
          // And the longer wait is really waited: a minute before it ends nothing is started.
          yield* TestClock.adjust('19 minutes')
          const third = yield* ask().pipe(Effect.flip)
          assert.include(third.message, 'next attempt is in 1 min')
          assert.strictEqual(yield* Ref.get(launches), 1)
        }).pipe(Effect.provide(SqlitePlatform.node({ filename: dirs.sqlite })))
      }).pipe(Effect.provide(node)),
    40_000,
  )

  it.effect(
    'a join whose owner dies reaps it at once instead of waiting two hours for an archive nobody writes',
    () =>
      Effect.gen(function* () {
        const dirs = yield* gateHome
        yield* Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          yield* fs.makeDirectory(dirs.gate, { recursive: true })
          const scratch = path.join(dirs.gate, 'notrecode-backup-4242-abcd1234')
          const stage = path.join(dirs.gate, '.notrecode-backup-4242-abcd1234')
          yield* fs.makeDirectory(scratch, { recursive: true })
          yield* fs.makeDirectory(stage, { recursive: true })
          yield* fs.writeFileString(path.join(scratch, 'database.sqlite'), 'half a snapshot')
          yield* Gate.writeState(dirs.record, { attempt: attemptAt({ pid: 4_242, scratch: [scratch, stage] }) })
          // Alive when the ask decides to join, killed the first time the join looks again.
          const answers = yield* Ref.make(1)
          const alive = () => Ref.updateAndGet(answers, left => left - 1).pipe(Effect.map(left => left >= 0))
          const launches = yield* Ref.make(0)
          const lines: Array<Logged> = []
          const outcome = yield* collecting(
            InstallationBackup.recent({
              home: dirs.home,
              dataDir: dirs.dataDir,
              sqlite: dirs.sqlite,
              maxAgeMillis: 24 * 3_600_000,
              alive,
              freeBytes: () => Effect.succeed(10_000_000_000),
              launcher: { launch: () => Ref.update(launches, count => count + 1).pipe(Effect.as({ pid: 1, exitCode: Effect.succeed(0) })) },
              gate: { every: '5 minutes', waitFor: '2 hours' },
            }).pipe(Effect.flip),
            lines,
          )
          assert.include(outcome.message, 'next attempt is in 10 min', 'a dead owner is a cut, not a two-hour wait')
          assert.strictEqual(yield* Ref.get(launches), 0, 'a joined attempt is never replaced by a second child')
          assert.deepStrictEqual(yield* leftoversOf(fs, dirs.gate), [], 'the working copies of the dead owner are gone')
          assert.deepStrictEqual((yield* Gate.readState(dirs.record))?.cut, { at: 0, attempts: 1 })
        }).pipe(Effect.provide(SqlitePlatform.node({ filename: dirs.sqlite })))
      }).pipe(Effect.provide(node)),
    40_000,
  )

  it.effect(
    'a claim whose server died is joined through its grace and reaped once it is over, never waited out',
    () =>
      Effect.gen(function* () {
        const dirs = yield* gateHome
        yield* Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          yield* fs.makeDirectory(dirs.gate, { recursive: true })
          // A server that died between naming the attempt and its child taking it over: no child ever ran.
          yield* Gate.writeState(dirs.record, { attempt: attemptAt({ phase: 'claiming', pid: 4_242, startedAt: 0 }) })
          const lines: Array<Logged> = []
          const launches = yield* Ref.make(0)
          const waiting = yield* Effect.forkChild(
            collecting(
              InstallationBackup.recent({
                home: dirs.home,
                dataDir: dirs.dataDir,
                sqlite: dirs.sqlite,
                maxAgeMillis: 24 * 3_600_000,
                alive: () => Effect.succeed(false),
                freeBytes: () => Effect.succeed(10_000_000_000),
                launcher: { launch: () => Ref.update(launches, count => count + 1).pipe(Effect.as({ pid: 1, exitCode: Effect.succeed(0) })) },
                gate: { every: '5 seconds', waitFor: '2 hours' },
              }).pipe(Effect.flip),
              lines,
            ),
          )
          // Inside the grace the join keeps waiting: the child the claim promised may still take it over.
          yield* TestClock.adjust('30 seconds')
          const inside = yield* Gate.readState(dirs.record)
          assert.strictEqual(inside?.attempt?.phase, 'claiming', 'a claim is given its minute before anyone reaps it')
          assert.isUndefined(inside?.cut, 'no cut inside the grace')
          yield* TestClock.adjust('1 minute')
          const outcome = yield* Fiber.join(waiting)
          assert.include(outcome.message, 'next attempt is in 10 min', 'past the grace a claim with no child is a cut')
          assert.strictEqual(yield* Ref.get(launches), 0)
          assert.deepStrictEqual((yield* Gate.readState(dirs.record))?.cut, { at: 90_000, attempts: 1 })
        }).pipe(Effect.provide(SqlitePlatform.node({ filename: dirs.sqlite })))
      }).pipe(Effect.provide(node)),
    40_000,
  )

  it.effect(
    'an attempt written over a record keeps its cut, so a child that dies still doubles the wait',
    () =>
      Effect.gen(function* () {
        const dirs = yield* gateHome
        yield* Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          yield* fs.makeDirectory(dirs.gate, { recursive: true })
          const cut = { at: 1_700_000_000_000, attempts: 3 }
          yield* Gate.writeState(dirs.record, { cut })
          // What the server claims and what the child records are the same write: neither may clear the pace.
          yield* Gate.writeAttempt(dirs.record, attemptAt({ phase: 'claiming' }))
          assert.deepStrictEqual((yield* Gate.readState(dirs.record))?.cut, cut, 'a claim keeps the cut')
          yield* Gate.writeAttempt(dirs.record, attemptAt({ phase: 'failed', message: 'the snapshot failed' }))
          assert.deepStrictEqual((yield* Gate.readState(dirs.record))?.cut, cut, 'a failure keeps the cut')
          const reaped = yield* Gate.reap({ gate: dirs.gate, record: dirs.record, state: (yield* Gate.readState(dirs.record)) ?? {}, now: 0 })
          assert.deepStrictEqual(reaped.state.cut, { at: 0, attempts: 4 }, 'the next cut counts the ones before it')
        }).pipe(Effect.provide(SqlitePlatform.node({ filename: dirs.sqlite })))
      }).pipe(Effect.provide(node)),
    20_000,
  )

  it.live(
    'two servers during a hand-over take one archive between them',
    () =>
      Effect.gen(function* () {
        const dirs = yield* gateHome
        yield* Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const launches = yield* Ref.make(0)
          const ask = () =>
            InstallationBackup.recent({
              home: dirs.home,
              dataDir: dirs.dataDir,
              sqlite: dirs.sqlite,
              maxAgeMillis: 24 * 3_600_000,
              alive: () => Effect.succeed(true),
              freeBytes: () => Effect.succeed(10_000_000_000),
              launcher: {
                launch: (input: { readonly args: ReadonlyArray<string> }) =>
                  Effect.gen(function* () {
                    yield* Ref.update(launches, count => count + 1)
                    const child = yield* Effect.forkChild(takeArchive({ ...dirs, archive: input.args[3] ?? '', pid: 4_242 }))

                    return { pid: 4_242, exitCode: Fiber.await(child).pipe(Effect.map(exit => (Exit.isSuccess(exit) ? 0 : 1))) }
                  }),
              },
              gate: { every: '1 millis', waitFor: '1 minute' },
            })
          const first = yield* Effect.forkChild(ask())
          yield* Gate.readState(dirs.record).pipe(Effect.repeat({ until: state => state?.attempt?.phase === 'running' }))
          // The successor asks while the first server still waits: it joins the same attempt.
          const second = yield* Effect.forkChild(ask())
          const both = yield* Effect.all([Fiber.join(first), Fiber.join(second)])
          assert.strictEqual(yield* Ref.get(launches), 1, 'one child, whichever server asked first')
          assert.strictEqual(both[0].archive, both[1].archive)
          assert.deepStrictEqual(
            (yield* fs.readDirectory(dirs.gate)).filter(name => name.endsWith('.tar.gz')),
            [both[0].archive.split('/').at(-1) ?? ''],
          )
        }).pipe(Effect.provide(SqlitePlatform.node({ filename: dirs.sqlite })))
      }).pipe(Effect.provide(node)),
    30_000,
  )

  it.effect(
    'a full disk refuses before anything is started, and a full disk is not a cut',
    () =>
      Effect.gen(function* () {
        const dirs = yield* gateHome
        yield* Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const lines: Array<Logged> = []
          const launches = yield* Ref.make(0)
          const outcome = yield* collecting(
            InstallationBackup.recent({
              home: dirs.home,
              dataDir: dirs.dataDir,
              sqlite: dirs.sqlite,
              maxAgeMillis: 24 * 3_600_000,
              alive: () => Effect.succeed(false),
              freeBytes: () => Effect.succeed(1_024),
              launcher: { launch: () => Ref.update(launches, count => count + 1).pipe(Effect.as({ pid: 1, exitCode: Effect.succeed(0) })) },
            }).pipe(Effect.flip),
            lines,
          )
          assert.instanceOf(outcome, BackupFailed)
          assert.include(outcome.message, 'bytes are free beside')
          assert.include(outcome.hint, 'Free disk space')
          assert.strictEqual(yield* Ref.get(launches), 0, 'nothing is spawned on a full disk')
          assert.deepStrictEqual(yield* fs.readDirectory(dirs.gate), [], 'no record, no working copy')
          assert.isEmpty(lines, 'a full disk is not a cut: no line about pacing')
        }).pipe(Effect.provide(SqlitePlatform.node({ filename: dirs.sqlite })))
      }).pipe(Effect.provide(node)),
    30_000,
  )
})

describe('the level of the archive', () => {
  it.effect(
    'an archive written at any level reads back byte for byte, so a level is a cost choice and not a format one',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-level-' })
        const body = new TextEncoder().encode('a run journal line, its step result, its ids. '.repeat(8_000))
        const source = path.join(dir, 'database.sqlite')
        yield* fs.writeFile(source, body)
        const sha256 = yield* BackupArchive.hash(fs.stream(source))
        const sizes = yield* Effect.forEach([1, defaultLevel, 9], level =>
          Effect.gen(function* () {
            const target = path.join(dir, `archive-${level}.tar.gz`)
            const written = yield* BackupArchive.write({ target, mtime: 0, level, entries: [{ path: 'database.sqlite', file: source, size: body.length }] })
            const readBack = yield* Effect.scoped(
              Effect.flatMap(BackupArchive.open(target), opened => Effect.flatMap(opened.streamOf('database.sqlite'), BackupArchive.hash)),
            )
            assert.strictEqual(readBack, sha256, `level ${level} reads back byte for byte through the restore's decompressor`)
            assert.strictEqual(written.sha256, yield* BackupArchive.hash(fs.stream(target)), 'the archive digest covers the compressed bytes')

            return written.bytes
          }),
        )
        assert.isAtMost(sizes[2] ?? 0, sizes[0] ?? 0, 'a smaller level never writes more bytes than a larger one')
      }).pipe(Effect.provide(node)),
    30_000,
  )
})
