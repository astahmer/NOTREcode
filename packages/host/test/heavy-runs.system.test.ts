import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { HeavyRuns } from '@notrecode/host'
import type { HeavyMachine } from '../src/heavy-runs.ts'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import type { FileSystem as FileSystemShape } from 'effect/FileSystem'
import { Effect, FileSystem, Option, Path, Schema, Stream } from 'effect'

/**
 * The machine-wide queue, with real processes and a scratch directory (orchestrator's decision, 2026-12-22; the owner may
 * veto). What every case is about is the files two unrelated shells meet in: a slot is its owner's pid and that pid's own
 * start time, so a dead run or a reused pid holds nothing, and a waiting run keeps its place when the same command is run
 * again.
 *
 * The holders are real: a `cat` on an open stdin stays alive until the test kills it, which is exactly the difference
 * between a slot that is held and one whose owner went away. The last case starts real processes, because a claim that
 * only ever happens in one process never meets the race it exists for.
 */

/** A process that lives until it is killed: the owner of a slot in these cases, as an agent's test run would be. */
const liveHolder = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const child = yield* spawner.spawn(ChildProcess.make('/bin/sh', ['-c', 'exec cat'], { stdin: 'pipe', stdout: 'ignore', stderr: 'ignore' }))

  return child
})

/** The directory this case owns: the queue reads no other, so the real one is never met. */
const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-heavy-queue-' })

  return { fs, directory, env: { [HeavyRuns.heavyQueueDirectoryVariable]: directory, HOME: '/nonexistent' } }
})

/** Two slots: what the machine allows when it is not short of memory. */
const twoSlots: HeavyMachine = { cores: 10, pressure: false, outcome: 'test', limit: HeavyRuns.slotsFree }
/** One slot: what a machine under memory pressure allows. */
const oneSlot: HeavyMachine = { cores: 10, pressure: true, outcome: 'test: pressure', limit: HeavyRuns.slotsUnderPressure }

/** A slot as another run would have written it: the holder's pid and the kernel's own start time for it. */
const hold = (input: {
  readonly fs: FileSystemShape
  readonly path: Path.Path
  readonly directory: string
  readonly index: number
  readonly token: string
  readonly pid: number
  readonly holder: string
}) =>
  input.fs.makeDirectory(input.path.join(input.directory, 'slots'), { recursive: true }).pipe(
    Effect.andThen(
      input.fs.writeFileString(
        input.path.join(input.directory, 'slots', HeavyRuns.slotFile(input.index)),
        `${JSON.stringify({
          token: input.token,
          slot: input.index,
          pid: input.pid,
          holder: input.holder,
          since: 1,
          workspace: '/w',
          command: 'vitest:--project system',
        })}\n`,
        { flag: 'wx', mode: 0o600 },
      ),
    ),
  )

/** A ticket in line as another run would have written it: its place, its owner, and the command it waits for. */
const waitInLine = (input: {
  readonly fs: FileSystemShape
  readonly path: Path.Path
  readonly directory: string
  readonly seq: number
  readonly key: string
  readonly pid: number
  readonly holder: string
}) =>
  input.fs
    .makeDirectory(input.path.join(input.directory, 'waiting'), { recursive: true })
    .pipe(
      Effect.andThen(
        input.fs.writeFileString(
          input.path.join(input.directory, 'waiting', `${String(input.seq).padStart(6, '0')}-${input.key}.json`),
          `${JSON.stringify({ key: input.key, seq: input.seq, pid: input.pid, holder: input.holder, since: 1, workspace: '/w', command: 'earlier run' })}\n`,
          { mode: 0o600 },
        ),
      ),
    )

/** The start time the kernel reports for a pid, as a slot records it. */
const holderOf = (pid: number) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const child = yield* spawner.spawn(ChildProcess.make('ps', ['-o', 'lstart=', '-p', String(pid)], { stdout: 'pipe', stdin: 'ignore' }))
    const [text] = yield* Effect.all([child.stdout.pipe(Stream.decodeText, Stream.mkString), child.exitCode], { concurrency: 'unbounded' })

    return text.trim()
  })

/** Two slots held by two runs that really live, and their pids. */
const twoHolders = Effect.gen(function* () {
  const path = yield* Path.Path
  const { fs, directory, env } = yield* scratch
  const first = yield* liveHolder
  const second = yield* liveHolder
  yield* hold({ fs, path, directory, index: 1, token: 'one', pid: Number(first.pid), holder: yield* holderOf(Number(first.pid)) })
  yield* hold({ fs, path, directory, index: 2, token: 'two', pid: Number(second.pid), holder: yield* holderOf(Number(second.pid)) })

  return { fs, path, directory, env, first, second }
})

const work = (name: string) => ({ command: `vitest:${name}`, workspace: '/w', fleet: 'node --run test:remote -- system <files>' })

/**
 * What one of the fixture processes printed: the admission, as the test needs it. Every field of every admission is
 * named, because the decoder refuses a key it was not told about.
 */
const Admission = Schema.Struct({
  _tag: Schema.String,
  running: Schema.Int,
  limit: Schema.Int,
  token: Schema.optionalKey(Schema.String),
  position: Schema.optionalKey(Schema.Int),
})
const decodeAdmission = Schema.decodeUnknownOption(Schema.fromJsonString(Admission))

/** One heavy run asking for a slot in its own process (`fixtures/admit.ts`). */
const admitOnce = (input: { readonly env: Readonly<Record<string, string | undefined>>; readonly command: string; readonly waitMs: number }) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const fixture = yield* path.fromFileUrl(new URL('./fixtures/admit.ts', import.meta.url))
    const child = yield* spawner.spawn(
      ChildProcess.make(process.execPath, [fixture, '/w', input.command, String(input.waitMs)], {
        // CI and the queue's own off switch belong to the host this case runs on, not to the queue it is testing: the
        // fleet sets `CI=1`, and a child that skipped the queue would prove nothing about a claim.
        env: { ...process.env, CI: '', [HeavyRuns.heavyQueueVariable]: '', ...input.env },
        stdout: 'pipe',
        stderr: 'pipe',
        stdin: 'ignore',
        extendEnv: false,
      }),
    )
    const [text, code] = yield* Effect.all([child.stdout.pipe(Stream.decodeText, Stream.mkString), child.exitCode], { concurrency: 'unbounded' })
    assert.strictEqual(Number(code), 0, `the fixture exited ${Number(code)}: ${text}`)

    return Option.getOrNull(decodeAdmission(text.trim()))
  })

describe('the machine-wide heavy queue', () => {
  it.layer(NodeServices.layer)(it => {
    it.effect(
      'admits two runs and makes the third wait, in order',
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const { env } = yield* twoHolders
            const third = yield* HeavyRuns.admit({ ...work('third'), env, waitMs: 0, quota: twoSlots })
            assert.strictEqual(third._tag, 'Queued', `a third run must wait, not run: ${JSON.stringify(third)}`)
            const read = yield* HeavyRuns.read({ env })
            assert.strictEqual(read.slots.length, 2)
            assert.strictEqual(read.waiting.length, 1, 'the queued run keeps its place in the line')
          }),
        ),
      30_000,
    )

    it.effect(
      'admits a run when a slot is free',
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const path = yield* Path.Path
            const { fs, directory, env } = yield* scratch
            const first = yield* liveHolder
            yield* hold({ fs, path, directory, index: 1, token: 'one', pid: Number(first.pid), holder: yield* holderOf(Number(first.pid)) })
            const admitted = yield* HeavyRuns.admit({ ...work('second'), env, waitMs: 0, quota: twoSlots })
            assert.strictEqual(admitted._tag, 'Admitted', `one of two slots is free: ${JSON.stringify(admitted)}`)
            if (admitted._tag !== 'Admitted') return
            const read = yield* HeavyRuns.read({ env })
            assert.strictEqual(read.slots.length, 2, 'the run holds a slot of its own')
            assert.strictEqual(read.waiting.length, 0, 'an admitted run is no longer in the line')
          }),
        ),
      30_000,
    )

    it.effect(
      'frees the slot of an owner that died',
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const { env, first } = yield* twoHolders
            yield* first.kill()
            const admitted = yield* HeavyRuns.admit({ ...work('third'), env, waitMs: 0, quota: twoSlots })
            assert.strictEqual(admitted._tag, 'Admitted', `a dead owner holds nothing: ${JSON.stringify(admitted)}`)
            // The dead slot's file is gone: whoever noticed removed it, and no run had to clean up after a crash.
            const read = yield* HeavyRuns.read({ env })
            assert.strictEqual(read.slots.length, 2)
            assert.isFalse(
              read.slots.some(slot => slot.pid === Number(first.pid)),
              'the slot of the run that died is not counted',
            )
          }),
        ),
      30_000,
    )

    it.effect(
      'does not let a reused pid hold a slot',
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const path = yield* Path.Path
            const { fs, directory, env } = yield* scratch
            const first = yield* liveHolder
            const second = yield* liveHolder
            // Both pids are alive, but the start time is another process's: the kernel handed the number over.
            yield* hold({ fs, path, directory, index: 1, token: 'one', pid: Number(first.pid), holder: 'Thu Jan  1 00:00:00 1970' })
            yield* hold({ fs, path, directory, index: 2, token: 'two', pid: Number(second.pid), holder: 'Thu Jan  1 00:00:00 1970' })
            const admitted = yield* HeavyRuns.admit({ ...work('third'), env, waitMs: 0, quota: twoSlots })
            assert.strictEqual(admitted._tag, 'Admitted', `a reused pid holds nothing: ${JSON.stringify(admitted)}`)
          }),
        ),
      30_000,
    )

    it.effect(
      'lets nested heavy work inherit the slot its run holds',
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const path = yield* Path.Path
            const { fs, directory, env } = yield* scratch
            const holder = yield* liveHolder
            yield* hold({ fs, path, directory, index: 1, token: 'inherited', pid: Number(holder.pid), holder: yield* holderOf(Number(holder.pid)) })
            const nested = yield* HeavyRuns.admit({
              ...work('web build'),
              env: { ...env, [HeavyRuns.heavySlotVariable]: 'inherited' },
              waitMs: 0,
              quota: twoSlots,
            })
            assert.strictEqual(nested._tag, 'Inherited', `a build inside an admitted run takes no second slot: ${JSON.stringify(nested)}`)
            const read = yield* HeavyRuns.read({ env })
            assert.strictEqual(read.slots.length, 1, 'an inherited run adds no slot')
          }),
        ),
      30_000,
    )

    it.effect(
      'queues nested work whose token names no slot file',
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const { env } = yield* twoHolders
            const stale = yield* HeavyRuns.admit({
              ...work('web build'),
              env: { ...env, [HeavyRuns.heavySlotVariable]: 'a-token-from-a-run-that-ended' },
              waitMs: 0,
              quota: twoSlots,
            })
            // Checked against the files: a token whose slot is gone is no admission, so this one waits like any other.
            assert.strictEqual(stale._tag, 'Queued', `a stale token is no slot: ${JSON.stringify(stale)}`)
          }),
        ),
      30_000,
    )

    it.effect(
      'queues nested work whose slot names an owner that is gone',
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const path = yield* Path.Path
            const { fs, directory, env } = yield* scratch
            const gone = yield* liveHolder
            yield* hold({ fs, path, directory, index: 1, token: 'inherited', pid: Number(gone.pid), holder: yield* holderOf(Number(gone.pid)) })
            yield* gone.kill()
            // A token is a claim on a slot someone still holds, not on a file that happens to exist: the slot's owner is
            // dead, so this run is not admitted and takes its place like any other.
            const stale = yield* HeavyRuns.admit({
              ...work('web build'),
              env: { ...env, [HeavyRuns.heavySlotVariable]: 'inherited' },
              waitMs: 0,
              quota: twoSlots,
            })
            assert.strictEqual(stale._tag, 'Admitted', `a dead owner's token inherits nothing: ${JSON.stringify(stale)}`)
          }),
        ),
      30_000,
    )

    it.effect(
      'keeps its place while it waits, and runs once a slot frees',
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const { env, second } = yield* twoHolders
            // Both slots are taken: the run takes a place in line and gives up, as the four-minute wait does.
            const gaveUp = yield* HeavyRuns.admit({ ...work('system run'), env, waitMs: 0, quota: twoSlots })
            assert.strictEqual(gaveUp._tag, 'Queued', `both slots are taken: ${JSON.stringify(gaveUp)}`)
            const kept = yield* HeavyRuns.read({ env })
            assert.strictEqual(kept.waiting.length, 1, 'the run that gave up kept its place')
            const place = kept.waiting[0]?.seq
            // A slot frees, and the same command runs again: it goes back to the place it already had, and runs.
            yield* second.kill()
            const admitted = yield* HeavyRuns.admit({ ...work('system run'), env, waitMs: 0, quota: twoSlots })
            assert.strictEqual(admitted._tag, 'Admitted', `a freed slot admits the run that waited: ${JSON.stringify(admitted)}`)
            const after = yield* HeavyRuns.read({ env })
            assert.strictEqual(after.waiting.length, 0, 'the admitted run left the line')
            assert.isFalse(
              after.waiting.some(waiter => waiter.seq === place),
              'the place it kept was used, not duplicated',
            )
          }),
        ),
      30_000,
    )

    it.effect(
      'does not let a waiter whose run died hold back a live one while a slot is free',
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const path = yield* Path.Path
            const { fs, directory, env } = yield* scratch
            const first = yield* liveHolder
            const second = yield* liveHolder
            yield* hold({ fs, path, directory, index: 1, token: 'one', pid: Number(first.pid), holder: yield* holderOf(Number(first.pid)) })
            // A ticket at the head of the line whose run was killed: it keeps its place for a retry, and holds nothing.
            yield* waitInLine({
              fs,
              path,
              directory,
              seq: 1,
              key: HeavyRuns.keyOf({ workspace: '/w', command: 'a run that was killed' }),
              pid: Number(second.pid),
              holder: yield* holderOf(Number(second.pid)),
            })
            yield* second.kill()
            const admitted = yield* HeavyRuns.admit({ ...work('live run'), env, waitMs: 0, quota: twoSlots })
            assert.strictEqual(admitted._tag, 'Admitted', `a dead waiter blocks nobody: ${JSON.stringify(admitted)}`)
          }),
        ),
      30_000,
    )

    it.effect(
      'gives one of two runs that took the same ticket the first place, instead of holding both',
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const path = yield* Path.Path
            const { fs, directory, env } = yield* scratch
            const first = yield* liveHolder
            const second = yield* liveHolder
            // Two tickets written in the same millisecond carry the same place (`seq`): before the tie-break neither was
            // first and the whole line waited for a slot that was free.
            // The tie-break's own order: the lower key goes first, so this case asks for the one that must win.
            const ordered = ['queue tie b', 'queue tie a']
              .map(command => ({ command, key: HeavyRuns.keyOf({ workspace: '/w', command }) }))
              .sort((left, right) => left.key.localeCompare(right.key))
            const [mine, other] = ordered
            assert.isDefined(mine)
            assert.isDefined(other)
            if (mine === undefined || other === undefined) return
            yield* waitInLine({ fs, path, directory, seq: 1, key: mine.key, pid: Number(first.pid), holder: yield* holderOf(Number(first.pid)) })
            yield* waitInLine({ fs, path, directory, seq: 1, key: other.key, pid: Number(second.pid), holder: yield* holderOf(Number(second.pid)) })
            const admitted = yield* HeavyRuns.admit({ command: mine.command, workspace: '/w', fleet: work('tie').fleet, env, waitMs: 0, quota: twoSlots })
            assert.strictEqual(admitted._tag, 'Admitted', `one of two tickets at place 1 goes first: ${JSON.stringify(admitted)}`)
          }),
        ),
      30_000,
    )

    it.effect(
      'holds the line to one slot while the kernel reports memory pressure',
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const path = yield* Path.Path
            const { fs, directory, env } = yield* scratch
            const first = yield* liveHolder
            yield* hold({ fs, path, directory, index: 1, token: 'one', pid: Number(first.pid), holder: yield* holderOf(Number(first.pid)) })
            const admitted = yield* HeavyRuns.admit({ ...work('second'), env, waitMs: 0, quota: twoSlots })
            assert.strictEqual(admitted._tag, 'Admitted', 'two slots leave one free')
            const pressurised = yield* HeavyRuns.admit({ ...work('third'), env, waitMs: 0, quota: oneSlot })
            assert.strictEqual(pressurised._tag, 'Queued', `one slot under pressure: ${JSON.stringify(pressurised)}`)
          }),
        ),
      30_000,
    )

    it.effect(
      'admits no more than its quota when several real runs ask at once, and admits them all in the end',
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const { env } = yield* scratch
            const asked = yield* Effect.forEach(
              ['one', 'two', 'three', 'four'],
              command =>
                admitOnce({
                  env,
                  command,
                  // Long enough for a slow first claim to free a slot, short enough to end the case: the fixture polls
                  // every 20 ms.
                  waitMs: 10_000,
                }),
              { concurrency: 'unbounded' },
            )
            for (const admission of asked) {
              assert.isNotNull(admission, `every process printed an admission: ${JSON.stringify(asked)}`)
              if (admission === null) return
              assert.strictEqual(admission._tag, 'Admitted', `every run is admitted in the end: ${JSON.stringify(admission)}`)
              // What it saw running, its own included: never more than the machine allowed, whoever asked first.
              assert.isAtMost(admission.running, admission.limit, `a run ran over the quota: ${JSON.stringify(admission)}`)
            }
            const read = yield* HeavyRuns.read({ env })
            assert.strictEqual(read.slots.length, 0, 'every process ended, so no slot is held any more')
          }),
        ),
      60_000,
    )

    it.effect(
      'says the place it kept in one line that names the fleet',
      () =>
        Effect.gen(function* () {
          const { env } = yield* twoHolders
          const queued = yield* HeavyRuns.admit({ ...work('third'), env, waitMs: 0, quota: twoSlots })
          assert.strictEqual(queued._tag, 'Queued')
          if (queued._tag !== 'Queued') return
          const line = HeavyRuns.queuedLine({ position: queued.position, running: queued.running, fleet: work('third').fleet })
          assert.strictEqual(
            line,
            'Queued, position 1, not a failure: 2 heavy runs are using this machine. Run the same command again to keep your place, or use the fleet: node --run test:remote -- system <files>',
          )
        }),
      30_000,
    )
  })
})
