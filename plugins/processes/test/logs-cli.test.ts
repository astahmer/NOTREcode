import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import {
  Caller,
  type CallerShape,
  CliFailure,
  CliHost,
  type CliHostShape,
  type CliHostSlot,
  Confirm,
  failure,
  Output,
  type OutputShape,
  Server,
  type ServerShape,
} from '@notrecode/cli-plugin'
import { scratch } from '@notrecode/cli-plugin/testing/scratch'
import { Effect, Fiber, FileSystem, Option, Path, Queue, Ref, Schema, type Scope, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { logsCommand } from '../src/cli/logs.ts'

/**
 * `notre logs` (plans/activity-log.md chunk E): this home's shared server log, redacted and filtered, with `-f` following
 * what the daemon appends. The slots are the CLI host's (`CliHost.serverSlots`, proved against a real home by
 * `apps/cli/test/cli-host.test.ts`); these cases hand the command the slots and drive the log files themselves, so nothing
 * is spawned and the clock is the test's own: no sleeps, no wall-clock assertions.
 */

/** One started daemon's slot: the build and the start time are what the command prints and orders by. */
interface SlotFixture {
  readonly lines: ReadonlyArray<string>
  readonly build?: string
  readonly startedAt?: number
}

/** One slot's log file, written where the slot the CLI host would report names it. */
const writeSlot = (home: string, fixture: SlotFixture) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const build = fixture.build ?? 'source-abc'
    const directory = path.join(home, 'servers', `${build}-k`)
    yield* fs.makeDirectory(directory, { recursive: true })
    const log = path.join(directory, 'server.log')
    yield* fs.writeFileString(log, fixture.lines.join('\n'))

    return { directory, log, build, pid: 4242, startedAt: fixture.startedAt ?? 1_700_000_000_000 } satisfies CliHostSlot
  })

/** What a case reads back from one run: whether it failed, and the two streams kept apart. */
interface Run {
  readonly exit: { readonly _tag: string }
  readonly stdout: string
  readonly stderr: string
}

/**
 * The CLI host as a case hands it over: this home and these slots, which is what `apps/cli/src/cli-host.ts` answers for a
 * real installation. A member `notre logs` never reads refuses loudly instead of pretending, so a case cannot pass by
 * reaching a profile this command declared it does not boot.
 */
const hostOf = (options: { readonly home: string | undefined; readonly slots: ReadonlyArray<CliHostSlot> }): CliHostShape => {
  const notBooted = failure(
    'the logs case handed no profile',
    'Report it: `notre logs` declared `boot: none`, so it reads no kernel, no server and no token.',
    'operation_failed',
  )

  return {
    home: Effect.succeed(options.home),
    serverSlots: Effect.succeed(options.slots),
    withRuntime: () => Effect.fail(notBooted),
    serverAddress: () => Effect.fail(notBooted),
    serverToken: () => Effect.fail(notBooted),
    sharedServer: () => Effect.succeed(Option.none()),
    daemonBuild: () => Effect.succeed(Option.none()),
    buildKey: Effect.fail(notBooted),
    sharedServerMode: () => Effect.succeed('auto'),
    asksOtherBoot: Effect.succeed(false),
    openSetupPage: () => Effect.fail(notBooted),
  }
}

/**
 * What `logsCommand.run` declares and `notre logs` never reaches: it invokes no operation, calls no server and asks no
 * question, because the row declared `boot: none`. A case that reaches one gets the refusal, not a passing stub.
 */
const notCalled = failure(
  '`notre logs` reads no profile',
  'Report it: the command declared `boot: none` and then reached for a caller, a server or a question.',
  'operation_failed',
)

const nothingCaller: CallerShape = {
  remote: false,
  invoke: () => Effect.fail(notCalled),
  invokeTyped: () => Effect.fail(notCalled),
  invokeEncoded: () => Effect.fail(notCalled),
  stream: () => Stream.fail(notCalled),
  streamEncoded: () => Stream.fail(notCalled),
}

const nothingServer: ServerShape = { invoke: () => Effect.fail(notCalled) }

/** A question nobody is asked: `notre logs` reads a file, so asking one is the bug the refusal names. */
const nothingAsked = () => Effect.fail(notCalled)

/** An output sink that keeps stdout and stderr apart, as a transcript marks the second with `! `. */
const buffered = Effect.gen(function* () {
  const stdout = yield* Ref.make('')
  const stderr = yield* Ref.make('')
  const shape: OutputShape = {
    write: text => Ref.update(stdout, current => `${current}${text}`),
    line: text => Ref.update(stdout, current => `${current}${text ?? ''}\n`),
    status: text => Ref.update(stderr, current => `${current}${text ?? ''}\n`),
    diagnostic: text => Ref.update(stderr, current => `${current}${text}\n`),
  }

  return { output: shape, text: { rows: stdout, diagnostics: stderr } }
})

/**
 * One `notre logs` effect with the services it declares but never reaches provided: `Caller`, `Server` and `Confirm`
 * answer the refusal, so a case fails where the real command would be wrong instead of passing on a stub that answers.
 */
const unreached = <A, E, R>(effect: Effect.Effect<A, E, R | Caller | Server | Confirm>) =>
  effect.pipe(Effect.provideService(Caller, nothingCaller), Effect.provideService(Server, nothingServer), Effect.provideService(Confirm, nothingAsked))

/**
 * `notre logs` against one home: the CLI host answers this home and these slots, exactly as `apps/cli/src/cli-host.ts`
 * does for a real installation (`home`, then `serverSlots`), and the command writes to a sink the case keeps.
 */
const run = (options: { readonly home: string; readonly slots: ReadonlyArray<CliHostSlot>; readonly lines?: number; readonly level?: string }) =>
  Effect.gen(function* () {
    const out = yield* buffered
    // The contributed parser omits a flag nobody typed, so a case does too: `optionalKey` fields are absent, not `undefined`.
    const flags = {
      ...(options.lines === undefined ? {} : { lines: options.lines }),
      follow: false,
      ...(options.level === undefined ? {} : { level: options.level }),
    }
    const exit = yield* Effect.exit(
      unreached(logsCommand.run({ args: {}, flags, usage: 'notre logs', prepared: undefined })).pipe(
        Effect.provideService(Output, out.output),
        Effect.provideService(CliHost, hostOf({ home: options.home, slots: options.slots })),
      ),
    )

    return { exit, stdout: yield* Ref.get(out.text.rows), stderr: yield* Ref.get(out.text.diagnostics) } satisfies Run
  }).pipe(Effect.provide(NodeServices.layer))

const live = (name: string, body: () => Effect.Effect<void, unknown, Scope.Scope | FileSystem.FileSystem | Path.Path>, timeout = 15_000) =>
  it.live(name, () => body().pipe(Effect.scoped, Effect.provide(NodeServices.layer)), timeout)

describe('notre logs: the shared server log', () => {
  live('prints the tail redacted, including a secret-looking value the daemon wrote', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const slot = yield* writeSlot(dirs.home, {
        lines: [
          'level=info boot: shared server starting',
          'level=warn retrying the plugin host',
          'level=error request failed with token sk-proj-AbCdEfGhIjKlMnOpQrStUv',
        ],
      })
      const result = yield* run({ home: dirs.home, slots: [slot] })
      assert.strictEqual(result.exit._tag, 'Success', 'a log file prints and exits 0')
      assert.include(result.stdout, '[REDACTED:api-key]', 'the key never reaches the terminal')
      assert.notInclude(result.stdout, 'sk-proj-AbCdEfGhIjKlMnOpQrStUv')
      assert.include(result.stdout, 'level=error request failed')
      assert.include(result.stderr, slot.log, 'the header names the file it read')
    }),
  )

  live('keeps only the lines at or above --level, and the last --lines lines', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const slot = yield* writeSlot(dirs.home, { lines: ['level=info one', 'level=error two', 'level=info three', 'no level at all'] })
      const errors = yield* run({ home: dirs.home, slots: [slot], level: 'error' })
      assert.strictEqual(errors.stdout.trim(), 'level=error two')
      const last = yield* run({ home: dirs.home, slots: [slot], lines: 1 })
      assert.strictEqual(last.stdout.trim(), 'no level at all')
    }),
  )

  live('leads with the counts and the file, and names the older slot it did not read', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      // Two slots of one home: `notre logs` reads the newest start, so the other one's log is a source it skipped.
      const newest = yield* writeSlot(dirs.home, { lines: ['level=info ready', 'level=warn slow'], startedAt: 1_700_000_000_200 })
      const older = yield* writeSlot(dirs.home, { build: 'source-old', lines: ['level=info old build'], startedAt: 1_700_000_000_100 })
      const result = yield* run({ home: dirs.home, slots: [older, newest] })
      assert.strictEqual(result.exit._tag, 'Success')
      // The rows stay the command's answer; the counts and the file it read are diagnostics.
      assert.strictEqual(result.stdout, 'level=info ready\nlevel=warn slow\n')
      const counts = result.stderr.indexOf('2 lines')
      assert.isAbove(counts, -1, 'the aggregate comes before the rows')
      assert.isAbove(result.stderr.indexOf(newest.log), counts, 'the exact file link follows the counts')
      assert.include(result.stderr, '1 older shared server slot not read', 'the skipped source is named')
      assert.include(result.stderr, 'notre server status', 'and the command that lists the rest')
    }),
  )

  live('says nothing is at or above --level, and names the flag that widens it', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const slot = yield* writeSlot(dirs.home, { lines: ['level=info one', 'level=info two'] })
      const result = yield* run({ home: dirs.home, slots: [slot], level: 'error' })
      assert.strictEqual(result.exit._tag, 'Success')
      assert.strictEqual(result.stdout, '', 'a filter that keeps nothing prints no row')
      assert.include(result.stderr, 'nothing at or above error')
      assert.include(result.stderr, '2 lines are below it')
      assert.include(result.stderr, '--level info', 'the next action is the flag to drop or widen')
    }),
  )

  live('an empty log names how it fills and how to watch it grow', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const slot = yield* writeSlot(dirs.home, { lines: [] })
      const result = yield* run({ home: dirs.home, slots: [slot] })
      assert.strictEqual(result.exit._tag, 'Success')
      assert.include(result.stderr, 'the log is empty so far')
      assert.include(result.stderr, 'notre logs -f')
    }),
  )

  live('with no shared server it names what to run instead and exits 0', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const result = yield* run({ home: dirs.home, slots: [] })
      assert.strictEqual(result.exit._tag, 'Success', 'nothing is broken: no server has started in this home yet')
      assert.include(result.stdout, 'No shared server')
      // The hint is a diagnostic line: it goes to stderr, so a script never reads it as the command's answer.
      assert.include(result.stderr, 'notre server status')
    }),
  )

  it.effect('no installation home is a refusal that names the variable to set', () =>
    Effect.gen(function* () {
      const out = yield* buffered
      const refused = yield* Effect.flip(
        unreached(logsCommand.run({ args: {}, flags: { follow: false }, usage: 'notre logs', prepared: undefined })).pipe(
          Effect.provideService(Output, out.output),
          Effect.provideService(CliHost, hostOf({ home: undefined, slots: [] })),
        ),
      )
      if (!Schema.is(CliFailure)(refused)) return yield* Effect.die(new Error(`not a CliFailure: ${String(refused)}`))
      assert.strictEqual(refused.code, 'missing_required')
      assert.include(refused.hint, 'NOTRECODE_HOME')
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('follow prints what the daemon appends, once, on the test clock', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const dirs = yield* scratch
      const slot = yield* writeSlot(dirs.home, { lines: ['level=info boot', 'level=info ready'] })
      // The command's own output, one Ref per stream: what a pipe reads must be the rows alone, nothing else.
      const rows = yield* Ref.make('')
      const diagnostics = yield* Ref.make('')
      // Each row the command prints is a signal: a step waits on the rows themselves, never on a count of scheduler turns.
      const printedRow = yield* Queue.unbounded<void>()
      const output: OutputShape = {
        write: text => Ref.update(rows, current => `${current}${text}`).pipe(Effect.andThen(Queue.offer(printedRow, undefined))),
        line: text => Ref.update(rows, current => `${current}${text ?? ''}\n`).pipe(Effect.andThen(Queue.offer(printedRow, undefined))),
        status: text => Ref.update(diagnostics, current => `${current}${text ?? ''}\n`),
        diagnostic: text => Ref.update(diagnostics, current => `${current}${text}\n`),
      }
      const printed = () => Ref.get(rows)
      // Waits until the rows hold what the step expects; the file reads are real I/O, so how many turns that takes is not fixed.
      const settle = (done: (text: string) => boolean): Effect.Effect<void> =>
        Effect.gen(function* () {
          while (!done(yield* printed())) yield* Queue.take(printedRow)
        })
      const host = hostOf({ home: dirs.home, slots: [slot] })
      const fiber = yield* Effect.forkScoped(
        unreached(logsCommand.run({ args: {}, flags: { lines: 200, follow: true }, usage: 'notre logs', prepared: undefined })).pipe(
          Effect.provideService(Output, output),
          Effect.provideService(CliHost, host),
        ),
      )
      // The daemon's clock: the poll interval elapses on the test clock, as often as the follow loop sleeps on it.
      yield* Effect.forkScoped(Effect.forever(TestClock.adjust(1000).pipe(Effect.andThen(Effect.yieldNow))))
      yield* settle(text => text.includes('level=info ready'))
      const before = yield* printed()
      assert.strictEqual(before.split('level=info ready').length - 1, 1, 'the tail that already existed prints once')
      assert.strictEqual(before, 'level=info boot\nlevel=info ready\n', 'the tail is the file’s own bytes, line for line')
      // The daemon appends a complete line (a logfmt write ends in a newline): a poll prints exactly that line.
      yield* fs.writeFileString(slot.log, 'level=info boot\nlevel=info ready\nlevel=error late failure\n')
      yield* settle(text => text.includes('late failure'))
      // A later append proves later polls ran: had one reprinted the followed line, it would show before this one.
      yield* fs.writeFileString(slot.log, 'level=info boot\nlevel=info ready\nlevel=error late failure\nlevel=info later\n')
      yield* settle(text => text.includes('level=info later'))
      const after = yield* printed()
      assert.strictEqual(after.split('level=error late failure').length - 1, 1, 'a followed line prints once, never twice')
      // Piped, the rows are stable: no padding, no colour, no repeat of the header between polls.
      assert.strictEqual(after, 'level=info boot\nlevel=info ready\nlevel=error late failure\nlevel=info later\n')
      assert.notInclude(after, '\u001b', 'a pipe gets no terminal control codes')
      const head = yield* Ref.get(diagnostics)
      assert.strictEqual(head.split('source-abc pid 4242').length - 1, 1, 'the counts are a header, printed once, on stderr')
      yield* Fiber.interrupt(fiber)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
