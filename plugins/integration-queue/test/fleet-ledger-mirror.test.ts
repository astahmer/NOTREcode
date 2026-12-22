import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { human } from '@notrecode/kernel-test/invocation'
import { runsPlugin } from '@notrecode/runs'
import { toolsExposed } from '@notrecode/runtime-contracts/exposure'
import { uiHostPlugin } from '@notrecode/runtime-contracts/ui-host'
import { migrate } from '@notrecode/storage'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { messagesSend } from '@notrecode/threads/contracts'
import { Effect, Fiber, FileSystem, Layer, Path, Ref, Schedule } from 'effect'
import { SqlClient } from 'effect/sql'
import { type IntegrationEntry, integrationsList, landingHistory, landingWait } from '../src/contracts.ts'
import { integrationQueuePlugin } from '../src/index.ts'
import { LandingQueueFiles } from '../src/landing-fleet.ts'
import { type LedgerMirror, makeLedgerMirror } from '../src/landing-ledger-mirror.ts'
import { makeEntryStore, migrations } from '../src/store.ts'

/**
 * R3a: the integration queue keeps a read-only mirror of the fleet ledger (`ledger.tsv`) in plugin storage, which stays
 * the source of truth. These are the import's own claims: every complete line lands once, in file order, a rotation
 * replaces the rows in one transaction, a damaged line is named and never blocks the rows after it, and the two readers
 * (`landing.history`, the verdict by seq) catch the mirror up before answering so a verdict already in the file is never
 * missing from the reply.
 */

const alice = human('alice', { correlationId: 'test' })

/** A ledger in the real format: several events per seq, newest event last, exactly as `landq.sh` appends it. */
const fixture = [
  '1701\t2026-12-22 09:00:00\tl-alpha\tqueued\tby=thread-t1aaaaaaaa entry=e-alpha',
  '1701\t2026-12-22 09:01:00\tl-alpha\trunning\tbatch of 1 on cachyos (lane 2) mode=selected',
  '1701\t2026-12-22 09:04:12\tl-alpha\tpushed\t(git batch of 1) 8f3a2c1d gate 3m12s',
  '1702\t2026-12-22 09:05:00\tl-beta\tqueued\tby=lead',
  '1702\t2026-12-22 09:06:00\tl-beta\trunning\tbatch of 1 on m1 (lane 1) mode=selected',
  '1702\t2026-12-22 09:09:40\tl-beta\trefused\tNOT_PUSHED gate=tests reds=tests; first new: apps/a.test.ts > breaks',
  '1703\t2026-12-22 09:10:00\tl-gamma\tqueued\tby=lead',
  '1703\t2026-12-22 09:11:00\tl-gamma\thost-failed\tlander m1 answered nothing (ssh 255)',
]

/** The rows those lines import as: ordinal, seq, time, bookmark, state, detail. */
const fixtureRows = fixture.map((line, index) => {
  const [n = '', at = '', bookmark = '', state = '', detail = ''] = line.split('\t')
  return { ordinal: index + 1, seq: Number(n), time: at, bookmark, state, detail }
})

const entry = (id: string, thread: string): IntegrationEntry => ({
  id,
  thread,
  project: '/repo',
  base: 'main',
  target: '/repo#main',
  status: 'queued',
  attempts: 0,
  runId: null,
  description: 'land the thread',
  requestedBy: { id: 'alice', kind: 'human', installation: null },
  enqueuedAt: 0,
  startedAt: null,
  settledAt: null,
  checkRunId: null,
  conflicts: [],
  failedChecks: [],
  note: null,
})

const exposureBase = definePlugin({
  id: 'exposure-base',
  version: '1.0.0',
  operations: [toolsExposed],
  setup: Effect.succeed([contribute(toolsExposed).impl({ name: 'base', strength: 'default', run: () => Effect.succeed([]) })]),
})

/** Every message the queue posts: the proof of "one settle, one message". */
const messagesFixture = (posted: Ref.Ref<ReadonlyArray<{ readonly thread: string; readonly text: string }>>) =>
  definePlugin({
    id: 'messages-fixture',
    version: '1.0.0',
    operations: [messagesSend],
    setup: Effect.succeed([
      contribute(messagesSend).impl({
        name: 'fixture',
        strength: 'default',
        run: input =>
          Effect.gen(function* () {
            const text = input.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : [])).join('')
            yield* Ref.update(posted, all => [...all, { thread: input.thread, text }])

            return {
              id: `m-${input.thread}`,
              thread: input.thread,
              seq: 1,
              parts: input.parts,
              author: { id: 'queue', kind: 'service' as const, installation: null },
              onBehalfOf: null,
              correlationId: 'test',
              at: 0,
            }
          }),
      }),
    ]),
  })

/** One scratch world: a ledger and a queue file under a temporary directory, and the database beside them. */
const world = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-fleet-mirror-' })
  const ledger = path.join(directory, 'landq', 'ledger.tsv')
  const queue = path.join(directory, 'landq', 'land-queue.txt')
  yield* fs.makeDirectory(path.dirname(ledger), { recursive: true })
  yield* fs.writeFileString(ledger, '')
  yield* fs.writeFileString(queue, '')
  const filename = path.join(directory, 'integrations.db')
  const fleet = { queue, ledger }
  const posted = yield* Ref.make<ReadonlyArray<{ readonly thread: string; readonly text: string }>>([])
  /** The ledger as text: `write` replaces it, `append` grows it, like the consumer and the landers do. */
  const write = (lines: ReadonlyArray<string>) => fs.writeFileString(ledger, lines.length === 0 ? '' : `${lines.join('\n')}\n`)
  const append = (lines: ReadonlyArray<string>) => fs.writeFileString(ledger, lines.map(line => `${line}\n`).join(''), { flag: 'a' })
  const verdict = (seq: number, bookmark: string, state: string, detail: string) =>
    append([`${String(seq)}\t2026-12-22 10:00:00\t${bookmark}\t${state}\t${detail}`])
  const lines = Effect.map(fs.readFileString(ledger), text => text.split('\n').filter(line => line !== ''))
  /** The plugin booted on this world's database, with the fleet configured unless the caller says otherwise. */
  const boot = (options: { readonly fleet?: boolean; readonly paused?: boolean } = {}) =>
    Layer.build(SqlitePlatform.node({ filename })).pipe(
      Effect.flatMap(database =>
        makeKernel([
          exposureBase,
          uiHostPlugin(),
          runsPlugin(),
          messagesFixture(posted),
          integrationQueuePlugin(options.fleet === false ? { paused: options.paused ?? false } : { paused: options.paused ?? false, fleet }),
        ]).pipe(Effect.provideContext(database)),
      ),
    )

  return { fs, path, directory, ledger, queue, filename, fleet, posted, write, append, verdict, lines, boot }
})

/** A mirror on its own connection to the world's database: the import under test, with nothing else running. */
const withMirror = <A, E>(
  input: { readonly filename: string; readonly ledger: string },
  body: (mirror: LedgerMirror) => Effect.Effect<A, E, FileSystem.FileSystem | SqlClient.SqlClient>,
) =>
  Effect.gen(function* () {
    yield* migrate({ plugin: 'integration-queue', migrations })
    const mirror = yield* makeLedgerMirror({ ledger: input.ledger })
    return yield* body(mirror)
  }).pipe(Effect.provide(SqlitePlatform.node({ filename: input.filename })))

const withStore = <A, E>(
  filename: string,
  body: (store: ReturnType<typeof makeEntryStore>) => Effect.Effect<A, E, FileSystem.FileSystem | SqlClient.SqlClient>,
) =>
  Effect.gen(function* () {
    yield* migrate({ plugin: 'integration-queue', migrations })
    return yield* body(makeEntryStore(yield* SqlClient.SqlClient))
  }).pipe(Effect.provide(SqlitePlatform.node({ filename })))

const entryIn = (kernel: KernelShape, thread: string) => Effect.map(kernel.invoke(integrationsList, { thread }), entries => entries.at(-1))

/** Waits, in real time, until the thread's entry satisfies `done`: the ledger watch or the timer settles it. */
const until = (kernel: KernelShape, thread: string, done: (entry: IntegrationEntry | undefined) => boolean) =>
  entryIn(kernel, thread).pipe(
    Effect.repeat({ until: done, schedule: Schedule.spaced('100 millis') }),
    Effect.timeoutOrElse({ duration: '20 seconds', orElse: () => Effect.die(new Error(`thread ${thread} never settled`)) }),
  )

/** Waits until the mirror's table holds `count` rows, read on its own connection: the boot import ran without a reader asking. */
const untilImported = (input: { readonly filename: string; readonly ledger: string }, count: number) =>
  Effect.scoped(
    Layer.build(SqlitePlatform.node({ filename: input.filename })).pipe(
      Effect.flatMap(database =>
        Effect.gen(function* () {
          const mirror = yield* makeLedgerMirror({ ledger: input.ledger })
          return yield* mirror.rows.pipe(
            Effect.map(rows => rows.length),
            Effect.repeat({ until: tally => tally >= count, schedule: Schedule.spaced('50 millis') }),
            Effect.timeoutOrElse({ duration: '15 seconds', orElse: () => Effect.die(new Error(`the mirror never held ${String(count)} rows`)) }),
          )
        }).pipe(Effect.provideContext(database)),
      ),
    ),
  )

const landedMessages = (posted: ReadonlyArray<{ readonly text: string }>) => posted.filter(message => message.text.startsWith('landed by the fleet')).length

describe('the fleet ledger mirror (R3a)', () => {
  it.live(
    '(1) imports an existing ledger: one row per line, in file order, several events per seq kept',
    () =>
      Effect.gen(function* () {
        const w = yield* world
        yield* w.write(fixture)
        yield* withMirror(w, mirror =>
          Effect.gen(function* () {
            const report = yield* mirror.importNow
            assert.deepStrictEqual(report.damaged, [])
            assert.strictEqual(report.reason, null)
            assert.isFalse(report.replaced)
            assert.strictEqual(report.imported, fixture.length)
            assert.strictEqual(report.lines, fixture.length)
            const rows = yield* mirror.rows
            assert.deepStrictEqual(
              rows.map(row => [row.ordinal, row.seq, row.time, row.bookmark, row.state, row.detail]),
              fixtureRows.map(row => [row.ordinal, row.seq, row.time, row.bookmark, row.state, row.detail]),
            )
            assert.strictEqual(rows.filter(row => row.seq === 1701).length, 3, 'every event of a seq is kept, not only its verdict')
            assert.deepStrictEqual(
              rows.filter(row => row.seq === 1702).map(row => row.state),
              ['queued', 'running', 'refused'],
            )
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    20_000,
  )

  it.live(
    '(2) a restart in the middle of a gate keeps the line running and settles its verdict exactly once',
    () =>
      Effect.gen(function* () {
        const w = yield* world
        const gating = 'entry-alpha-0001'
        const waiting = 'entry-bravo-0002'
        yield* w.write([
          `4\t2026-12-22 09:00:00\tl-delta\tqueued\tby=thread-t1aaaaaaaa entry=${gating}`,
          '4\t2026-12-22 09:01:00\tl-delta\trunning\tbatch of 1 on cachyos (lane 2) mode=selected',
          `5\t2026-12-22 09:02:00\tl-epsilon\tqueued\tby=thread-t2bbbbbbbb entry=${waiting}`,
          '5\t2026-12-22 09:03:00\tl-epsilon\trunning\tbatch of 1 on m1 (lane 1) mode=selected',
        ])
        yield* withStore(w.filename, store =>
          Effect.gen(function* () {
            yield* store.insertFleet(entry(gating, 't1aaaaaaaa'), { bookmark: 'l-delta', sourceCommit: 'a'.repeat(40) })
            yield* store.insertFleet(entry(waiting, 't2bbbbbbbb'), { bookmark: 'l-epsilon', sourceCommit: 'b'.repeat(40) })
            yield* store.handedOver(gating, 4, 0)
            yield* store.handedOver(waiting, 5, 0)
          }),
        )

        // The first server: the import runs at boot, with no reader asking, and the open lines settle nothing.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const kernel = yield* w.boot()
            yield* untilImported(w, 4)
            const history = yield* kernel.invoke(landingHistory, {}).pipe(withInvocation(alice))
            assert.deepStrictEqual(history.rows, [], 'a running row is no verdict')
            const open = yield* kernel.invoke(landingWait, { seq: 4 }).pipe(withInvocation(alice))
            assert.deepStrictEqual([open.status, open.known, open.bookmark, open.verdict], ['pending', true, 'l-delta', null])
            assert.strictEqual((yield* entryIn(kernel, 't1aaaaaaaa'))?.status, 'running')
          }),
        )

        // Rebuilt on the same database: the line still reads as running, and nothing settled twice.
        const kernel = yield* w.boot()
        const resumed = yield* kernel.invoke(landingWait, { seq: 4 }).pipe(withInvocation(alice))
        assert.deepStrictEqual([resumed.status, resumed.known], ['pending', true])
        assert.strictEqual((yield* entryIn(kernel, 't1aaaaaaaa'))?.status, 'running')

        // The verdict lands, once; the second seq is the tick that proves the duplicate row below was read too.
        yield* w.verdict(4, 'l-delta', 'pushed', '(git batch of 1) 8f3a2c1d gate 3m12s')
        const settled = yield* until(kernel, 't1aaaaaaaa', current => current?.status === 'landed')
        assert.strictEqual(landedMessages(yield* Ref.get(w.posted)), 1)
        yield* w.verdict(4, 'l-delta', 'pushed', '(git batch of 1) 8f3a2c1d gate 3m12s')
        yield* w.verdict(5, 'l-epsilon', 'pushed', '(git batch of 1) 7e2b1a0c gate 2m01s')
        yield* until(kernel, 't2bbbbbbbb', current => current?.status === 'landed')
        assert.strictEqual((yield* entryIn(kernel, 't1aaaaaaaa'))?.settledAt, settled?.settledAt, 'a replayed verdict settles nothing again')
        assert.strictEqual(landedMessages(yield* Ref.get(w.posted)), 2, 'one landed message per seq, the duplicate posted none')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000,
  )

  it.live(
    '(3) importing the same ledger twice answers the same rows and settles nothing twice',
    () =>
      Effect.gen(function* () {
        const w = yield* world
        yield* w.write(fixture)
        yield* withMirror(w, mirror =>
          Effect.gen(function* () {
            const first = yield* mirror.importNow
            const before = yield* mirror.events
            const again = yield* mirror.importNow
            const after = yield* mirror.events
            assert.strictEqual(first.imported, fixture.length)
            assert.strictEqual(again.imported, 0, 'a second pass imports nothing')
            assert.strictEqual(again.reason, null)
            assert.strictEqual(again.lines, fixture.length)
            assert.deepStrictEqual(
              after.events.map(event => [event.n, event.at, event.bookmark, event.state, event.detail]),
              before.events.map(event => [event.n, event.at, event.bookmark, event.state, event.detail]),
            )
            assert.strictEqual((yield* mirror.rows).length, fixture.length)
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    20_000,
  )

  it.live(
    '(4) names a damaged row, imports the rows after it, and waits for a partial last line to end',
    () =>
      Effect.gen(function* () {
        const w = yield* world
        const fs = yield* FileSystem.FileSystem
        yield* fs.writeFileString(
          w.ledger,
          [
            '1\t2026-12-22 09:00:00\tl-a\tqueued\tby=lead',
            '2\t2026-12-22 09:00:01\tl-b',
            'x\t2026-12-22 09:00:02\tl-c\tqueued\tby=lead',
            '1\t2026-12-22 09:00:03\tl-d\tqueued\tby=lead',
            '2\t2026-12-22 09:00:04\tl-e\tqueued\tby=lead',
          ].join('\n'),
        )
        yield* withMirror(w, mirror =>
          Effect.gen(function* () {
            const first = yield* mirror.importNow
            assert.deepStrictEqual(
              first.damaged.map(damaged => damaged.ordinal),
              [2, 3],
            )
            assert.include(first.damaged[0]?.reason ?? '', 'missing fields')
            assert.include(first.damaged[1]?.reason ?? '', 'is not a number')
            assert.deepStrictEqual(
              (yield* mirror.rows).map(row => [row.ordinal, row.bookmark]),
              [
                [1, 'l-a'],
                [4, 'l-d'],
              ],
              'a damaged line never blocks the rows after it, and the partial last line waits',
            )

            yield* fs.writeFileString(w.ledger, '\n', { flag: 'a' })
            const second = yield* mirror.importNow
            assert.deepStrictEqual(
              (yield* mirror.rows).map(row => [row.ordinal, row.bookmark]),
              [
                [1, 'l-a'],
                [4, 'l-d'],
                [5, 'l-e'],
              ],
              'the line that now ends in a newline is imported',
            )
            assert.strictEqual(second.imported, 1)
            assert.deepStrictEqual(second.damaged, [], 'the lines before the cursor are not read again')
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    20_000,
  )

  it.live(
    '(5) two writers appending without a lock import every row exactly once, in file order',
    () =>
      Effect.gen(function* () {
        const w = yield* world
        const fs = yield* FileSystem.FileSystem
        const appends = 25
        const indices = Array.from({ length: appends }, (_, index) => index)
        // A writer appends whole lines with `O_APPEND` and takes no lock, exactly as `landq.sh` and a hand-over do.
        const appender = (name: string) =>
          Effect.forEach(
            indices,
            index =>
              fs
                .writeFileString(w.ledger, `${String(index + 1)}\t2026-12-22 09:00:00\tl-${name}-${String(index)}\tqueued\tby=${name}\n`, { flag: 'a' })
                .pipe(Effect.andThen(Effect.yieldNow)),
            { discard: true, concurrency: 1 },
          )
        yield* withMirror(w, mirror =>
          Effect.gen(function* () {
            // The import runs over and over while both writers are mid-line, resuming from its cursor every time.
            const importing = yield* Effect.forkChild(Effect.forever(mirror.importNow.pipe(Effect.andThen(Effect.yieldNow))))
            yield* Effect.all([appender('alpha'), appender('bravo')], { concurrency: 2 })
            yield* Fiber.interrupt(importing)
            yield* mirror.importNow
            const lines = yield* w.lines
            const rows = yield* mirror.rows
            assert.strictEqual(lines.length, appends * 2)
            assert.deepStrictEqual(
              rows.map(row => row.ordinal),
              Array.from({ length: appends * 2 }, (_, index) => index + 1),
              'every row once, no ordinal twice',
            )
            assert.deepStrictEqual(
              rows.map(row => row.detail),
              lines.map(line => line.split('\t')[4] ?? ''),
              'in file order',
            )
            assert.isTrue((yield* mirror.compare).agree)
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )

  it.live(
    '(6) a verdict appended just before a read is in `landing.history` and in the verdict by seq',
    () =>
      Effect.gen(function* () {
        const w = yield* world
        yield* w.write(fixture)
        const kernel = yield* w.boot({ paused: true })
        const before = yield* kernel.invoke(landingHistory, { bookmark: 'l-gamma' }).pipe(withInvocation(alice))
        assert.deepStrictEqual(
          before.rows.map(row => [row.n, row.verdict]),
          [[1703, 'host-failed']],
          'a host failure is not final, and it is the newest row the file had',
        )
        // The row the lander appends the instant it pushed, then the read: no import pass runs before it.
        yield* w.verdict(1703, 'l-gamma', 'pushed', '(git batch of 1) 9b4d2e1f gate 2m01s')
        const history = yield* kernel.invoke(landingHistory, { bookmark: 'l-gamma' }).pipe(withInvocation(alice))
        assert.deepStrictEqual(
          history.rows.map(row => [row.n, row.verdict, row.sha, row.gateText]),
          [
            [1703, 'pushed', '9b4d2e1f', '2m01s'],
            [1703, 'host-failed', null, null],
          ],
        )
        const wait = yield* kernel.invoke(landingWait, { seq: 1703 }).pipe(withInvocation(alice))
        assert.deepStrictEqual([wait.status, wait.exitCode, wait.known, wait.verdict?.sha], ['pushed', 0, true, '9b4d2e1f'])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )

  it.live(
    '(7) a truncated or rotated ledger replaces the rows in one pass and fires nothing again',
    () =>
      Effect.gen(function* () {
        const w = yield* world
        yield* w.write(fixture)
        yield* withMirror(w, mirror =>
          Effect.gen(function* () {
            yield* mirror.importNow
            const kept = fixture.slice(0, 3)
            yield* w.write(kept)
            const replaced = yield* mirror.importNow
            assert.isTrue(replaced.replaced, 'the shorter file is a rotation, not an append')
            assert.strictEqual(replaced.imported, kept.length)
            const rows = yield* mirror.rows
            assert.deepStrictEqual(
              rows.map(row => [row.ordinal, row.bookmark, row.state]),
              [
                [1, 'l-alpha', 'queued'],
                [2, 'l-alpha', 'running'],
                [3, 'l-alpha', 'pushed'],
              ],
              'the rows of the file that is gone are gone, in the same transaction',
            )
            const again = yield* mirror.importNow
            assert.strictEqual(again.imported, 0, 'the replaced file is imported once')
            assert.isFalse(again.replaced)
            assert.strictEqual((yield* mirror.events).events.length, 3)
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    20_000,
  )

  it.live(
    '(8) a missing, unreadable or empty ledger keeps the rows and says why',
    () =>
      Effect.gen(function* () {
        const w = yield* world
        const fs = yield* FileSystem.FileSystem
        yield* w.write(fixture)
        yield* withMirror(w, mirror =>
          Effect.gen(function* () {
            yield* mirror.importNow
            assert.strictEqual((yield* mirror.rows).length, fixture.length)

            const missing = yield* makeLedgerMirror({ ledger: w.path.join(w.directory, 'gone', 'ledger.tsv') })
            const gone = yield* missing.importNow
            assert.include(gone.reason ?? '', 'is missing')
            assert.strictEqual(gone.imported, 0)

            const holder = w.path.join(w.directory, 'a-directory')
            yield* fs.makeDirectory(holder)
            const unreadable = yield* makeLedgerMirror({ ledger: holder })
            const refused = yield* unreadable.importNow
            assert.include(refused.reason ?? '', 'could not be read')
            assert.strictEqual(refused.imported, 0)

            yield* fs.writeFileString(w.ledger, '')
            const empty = yield* mirror.importNow
            assert.include(empty.reason ?? '', 'is empty')
            assert.strictEqual(empty.imported, 0)
            assert.strictEqual((yield* mirror.rows).length, fixture.length, 'history is never wiped')
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    20_000,
  )

  it.live(
    '(9) a refused seq excused and pushed again settles as pushed, through the reader’s own rule',
    () =>
      Effect.gen(function* () {
        const w = yield* world
        yield* w.write([
          '5\t2026-12-22 09:00:00\tl-zeta\tqueued\tby=lead',
          '5\t2026-12-22 09:02:00\tl-zeta\trunning\tbatch of 1 on cachyos (lane 2) mode=selected',
          '5\t2026-12-22 09:05:00\tl-zeta\trefused\tNOT_PUSHED gate=tests reds=tests; first new: apps/a.test.ts > breaks',
          '5\t2026-12-22 09:06:00\tl-zeta\tqueued\texcused: main red? apps/a.test.ts > breaks held until main moves',
          '5\t2026-12-22 09:07:00\tl-zeta\trunning\tbatch of 1 on cachyos (lane 2) mode=selected',
          '5\t2026-12-22 09:12:00\tl-zeta\tpushed\t(git batch of 1) 9b4d2e1f gate 2m01s',
        ])
        yield* withMirror(w, mirror =>
          Effect.gen(function* () {
            yield* mirror.importNow
            const rows = yield* mirror.rows
            assert.deepStrictEqual(
              rows.map(row => [row.ordinal, row.state]),
              [
                [1, 'queued'],
                [2, 'running'],
                [3, 'refused'],
                [4, 'queued'],
                [5, 'running'],
                [6, 'pushed'],
              ],
              'the table keeps every event of the seq, in file order',
            )
            const events = (yield* mirror.events).events
            // The one rule both readers use: `landing-fleet.ts`'s history rows, fed from the mirror instead of the file.
            const history = LandingQueueFiles.historyRows({ events, limit: Number.MAX_SAFE_INTEGER })
            assert.deepStrictEqual(
              history.rows.map(row => [row.n, row.verdict, row.sha, row.gateText, row.lane, row.lander]),
              [
                [5, 'pushed', '9b4d2e1f', '2m01s', 2, 'cachyos'],
                [5, 'refused', null, null, 2, 'cachyos'],
              ],
            )
            const last = events.filter(event => event.n === 5).at(-1)
            assert.strictEqual(last?.state, 'pushed', 'the verdict of the seq is its last event')
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    20_000,
  )

  it.live(
    '(10) compares the file to the rows row for row and names the first ordinal they differ on',
    () =>
      Effect.gen(function* () {
        const w = yield* world
        yield* w.write(fixture)
        yield* withMirror(w, mirror =>
          Effect.gen(function* () {
            yield* mirror.importNow
            const equal = yield* mirror.compare
            assert.isTrue(equal.agree)
            assert.isNull(equal.ordinal)

            yield* w.append(['1704\t2026-12-22 09:20:00\tl-delta\tqueued\tby=lead'])
            const longer = yield* mirror.compare
            assert.isFalse(longer.agree, 'the file holds a line the table does not')
            assert.strictEqual(longer.ordinal, fixture.length + 1)
            assert.strictEqual(longer.table, null)
            assert.deepStrictEqual(longer.file === null ? null : [longer.file.ordinal, longer.file.state, longer.file.bookmark], [9, 'queued', 'l-delta'])

            yield* mirror.importNow
            const changed = fixture.map((line, index) => (index === 2 ? line.replace('\tpushed\t', '\trefused\t') : line))
            yield* w.write(changed)
            const differing = yield* mirror.compare
            assert.isFalse(differing.agree)
            assert.strictEqual(differing.ordinal, 3)
            assert.strictEqual(differing.file?.state, 'refused')
            assert.strictEqual(differing.table?.state, 'pushed')
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    20_000,
  )

  it.live(
    '(11) with no fleet configured, boot imports nothing',
    () =>
      Effect.gen(function* () {
        const w = yield* world
        yield* w.write(fixture)
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* w.boot({ fleet: false })
          }),
        )
        yield* Effect.scoped(
          Layer.build(SqlitePlatform.node({ filename: w.filename })).pipe(
            Effect.flatMap(database =>
              Effect.gen(function* () {
                const sql = yield* SqlClient.SqlClient
                const counted = yield* sql<{ readonly events: number; readonly cursor: number }>`SELECT
                (SELECT COUNT(*) FROM integration_fleet_events) AS events,
                (SELECT COUNT(*) FROM integration_fleet_import) AS cursor`
                assert.deepStrictEqual({ events: counted[0]?.events ?? -1, cursor: counted[0]?.cursor ?? -1 }, { events: 0, cursor: 0 })
              }).pipe(Effect.provideContext(database)),
            ),
          ),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    20_000,
  )

  it.live(
    '(12) a first import commits batch by batch, and a pass cut short after a batch resumes the rest',
    () =>
      Effect.gen(function* () {
        const w = yield* world
        const many = Array.from({ length: 2_500 }, (_, index) => `${String(2000 + index)}\t2026-12-22 09:00:00\tl-many-${String(index)}\tqueued\tby=lead`)
        yield* w.write(many)
        yield* withMirror(w, mirror =>
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient
            // The second batch fails at its first row: what a server that dies or a database that refuses mid-import leaves.
            yield* sql`CREATE TRIGGER cut_after_first_batch BEFORE INSERT ON integration_fleet_events WHEN NEW.ordinal = 1001
              BEGIN SELECT RAISE(ABORT, 'cut'); END`
            yield* Effect.flip(mirror.importNow)
            assert.strictEqual((yield* mirror.rows).length, 1_000, 'the first batch stays committed')
            yield* sql`DROP TRIGGER cut_after_first_batch`
            yield* mirror.importNow
            assert.strictEqual((yield* mirror.rows).length, 2_500, 'the next pass imports the lines the cut pass never wrote')
            assert.isTrue((yield* mirror.compare).agree)
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    20_000,
  )

  it.live(
    '(13) an unchanged ledger answers from the last read; an append reads the rows again',
    () =>
      Effect.gen(function* () {
        const w = yield* world
        yield* w.write(fixture)
        yield* withMirror(w, mirror =>
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient
            assert.strictEqual((yield* mirror.events).events.length, fixture.length)
            // A row removed behind the mirror's back is not seen while the file has not moved: no read of the table happened.
            yield* sql`DELETE FROM integration_fleet_events WHERE ordinal = 1`
            assert.strictEqual((yield* mirror.events).events.length, fixture.length)
            yield* w.verdict(1704, 'l-delta', 'queued', 'by=lead')
            assert.strictEqual((yield* mirror.events).events.length, fixture.length, 'the append is read with the table as it now is')
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    20_000,
  )

  it.live(
    '(14) after a first import, a missing ledger refuses both reads and an empty one answers no rows',
    () =>
      Effect.gen(function* () {
        const w = yield* world
        yield* w.write(fixture)
        const kernel = yield* w.boot({ paused: true })
        const before = yield* kernel.invoke(landingHistory, { bookmark: 'l-gamma' }).pipe(withInvocation(alice))
        assert.strictEqual(before.rows.length, 1, 'the first import holds the rows')

        yield* w.fs.remove(w.ledger)
        const history = yield* Effect.flip(kernel.invoke(landingHistory, { bookmark: 'l-gamma' }).pipe(withInvocation(alice)))
        assert.strictEqual(history._tag, 'LandingQueueUnavailable', 'a ledger that is gone refuses, never the stored rows')
        assert.include(history.message, 'could not be read')
        const wait = yield* Effect.flip(kernel.invoke(landingWait, { seq: 1703 }).pipe(withInvocation(alice)))
        assert.strictEqual(wait._tag, 'LandingQueueUnavailable')

        yield* w.write([])
        const empty = yield* kernel.invoke(landingHistory, { bookmark: 'l-gamma' }).pipe(withInvocation(alice))
        assert.deepStrictEqual(empty.rows, [], 'an empty ledger answers no rows, as the file says')
        const none = yield* kernel.invoke(landingWait, { seq: 1703 }).pipe(withInvocation(alice))
        assert.isFalse(none.known)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )

  it.live(
    '(15) a mirror whose database fails answers from the ledger file',
    () =>
      Effect.gen(function* () {
        const w = yield* world
        yield* w.write(fixture)
        const kernel = yield* w.boot({ paused: true })
        yield* kernel.invoke(landingHistory, { bookmark: 'l-gamma' }).pipe(withInvocation(alice))
        // A table the mirror can no longer read: what a damaged or locked database leaves.
        yield* Effect.scoped(
          Layer.build(SqlitePlatform.node({ filename: w.filename })).pipe(
            Effect.flatMap(database =>
              Effect.gen(function* () {
                const sql = yield* SqlClient.SqlClient
                yield* sql`DROP TABLE integration_fleet_events`
              }).pipe(Effect.provideContext(database)),
            ),
          ),
        )
        yield* w.verdict(1703, 'l-gamma', 'pushed', '(git batch of 1) 9b4d2e1f gate 2m01s')
        const history = yield* kernel.invoke(landingHistory, { bookmark: 'l-gamma' }).pipe(withInvocation(alice))
        assert.deepStrictEqual(
          history.rows.map(row => [row.n, row.verdict]),
          [
            [1703, 'pushed'],
            [1703, 'host-failed'],
          ],
          'the file, the source of truth, still answers',
        )
        const wait = yield* kernel.invoke(landingWait, { seq: 1703 }).pipe(withInvocation(alice))
        assert.deepStrictEqual([wait.status, wait.verdict?.sha], ['pushed', '9b4d2e1f'])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )
})
