import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { uiHostPlugin } from '@notrecode/runtime-contracts/ui-host'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { IdleTime } from '@notrecode/kernel-test/idle-time'
import { human } from '@notrecode/kernel-test/invocation'
import { leftoversPlugin } from '@notrecode/leftovers'
import { leftoversList } from '@notrecode/leftovers/contracts'
import { toolsExposed } from '@notrecode/runtime-contracts/exposure'
import { runsPlugin } from '@notrecode/runs'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { workstreamPlugin } from '@notrecode/workstream'
import { workstreamLink } from '@notrecode/workstream/contracts'
import { Effect, Exit, FileSystem, Layer, Path, Schema } from 'effect'
import { landingDrop, landingEnqueue, landingHistory, landingLog, landingQueue, landingReorder, landingRequeue } from '../src/contracts.ts'
import { integrationQueuePlugin } from '../src/index.ts'
import { LandingQueueFiles } from '../src/landing-fleet.ts'
import { LedgerFormat, makeLandingLedger } from '../src/landing-ledger.ts'
import { scratchJjRepo } from './scratch-jj-repo.ts'

/**
 * The fleet's landing queue, read from the two files the lead's scripts own (`land-queue.txt` and `landq/ledger.tsv`).
 * These fixtures stand in for the live queue: no test here ever reads or writes `/Users/someone/dev/notrecode-workspaces`,
 * and every write runs in a temp folder copied from them.
 */

const alice = human('alice', { correlationId: 'test' })

const exposureBase = definePlugin({
  id: 'exposure-base',
  version: '1.0.0',
  operations: [toolsExposed],
  setup: Effect.succeed([contribute(toolsExposed).impl({ name: 'base', strength: 'default', run: () => Effect.succeed([]) })]),
})

type FleetPaths = { readonly queue: string; readonly ledger: string }

interface FleetHarness {
  readonly kernel: KernelShape
  /** The temp folder the two files were copied into: the only queue a test may touch. */
  readonly fleet: FleetPaths
}

/** A private copy of the fixtures. */
const copyFixtures = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-landing-fleet-files-' })
  const fixtures = path.resolve(yield* path.fromFileUrl(new URL('.', import.meta.url)), 'fixtures/fleet')
  const fleet: FleetPaths = { queue: path.join(directory, 'land-queue.txt'), ledger: path.join(directory, 'ledger.tsv') }
  yield* fs.copy(path.join(fixtures, 'land-queue.txt'), fleet.queue)
  yield* fs.copy(path.join(fixtures, 'ledger.tsv'), fleet.ledger)

  return fleet
})

/** The queue plugin on a temp SQLite file with the layout and the runs engine, pointed at a copy of the fixtures. */
const withQueue = <A, E>(
  body: (context: FleetHarness) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>,
  options: { readonly fleet?: FleetPaths | false; readonly idle?: boolean } = {},
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-landing-fleet-' })
    const fleet = yield* copyFixtures
    // `fleet: false` is the unconfigured kernel; anything else, the copied fixtures unless the case names its own.
    const configured = options.fleet === false ? null : (options.fleet ?? fleet)
    const pluginOptions = configured === null ? { paused: true } : { paused: true, fleet: configured }
    // The database layer outlives the boot: a plugin statement built after `makeKernel` returns needs a live connection,
    // and `Effect.provide` would release it with the kernel effect.
    const database = yield* Layer.build(SqlitePlatform.node({ filename: path.join(directory, 'integrations.db') }))
    const kernel = yield* makeKernel([exposureBase, uiHostPlugin(), runsPlugin(), integrationQueuePlugin(pluginOptions)]).pipe(Effect.provideContext(database))
    return yield* body({ kernel, fleet: configured ?? fleet })
    // `idle`: a case that waits only for time runs on a clock that jumps to the next timer.
  }).pipe(Effect.scoped, Effect.provide(options.idle === true ? IdleTime.layer.pipe(Layer.provideMerge(NodeServices.layer)) : NodeServices.layer))

describe('landing.queue', () => {
  it.live(
    'the queue file in order, each line with its last verdict from the ledger',
    () =>
      withQueue(({ kernel, fleet }) =>
        Effect.gen(function* () {
          const { entries } = yield* kernel.invoke(landingQueue, {}).pipe(withInvocation(alice))
          assert.strictEqual(entries.length, 22)
          assert.deepStrictEqual(
            entries.slice(0, 3).map(entry => [entry.position, entry.id, entry.bookmark, entry.status]),
            [
              [1, 'd8162c4a9f70', 'l-r124-alpha', 'running'],
              [2, 'e9273d5b0a81', 'l-r124-beta', 'running'],
              [3, '4f1c9a2b7d10', 'l-r124-hmrb56', 'queued'],
            ],
          )
          // A running line names the lane and the lander its event was written on.
          assert.strictEqual(entries[0]?.detail, 'batch of 1 on mac-1 (lane 1) mode=selected')
          assert.strictEqual(entries[0]?.lane, 1)
          assert.strictEqual(entries[0]?.lander, 'mac-1')
          assert.strictEqual(entries[1]?.lane, 2)
          assert.strictEqual(entries[1]?.lander, 'builder-1')
          // A queued line's last event is who queued it, not why anything stopped.
          assert.strictEqual(entries[2]?.since, '2026-12-08 23:20:00')
          // The seq `landq.sh enqueue` printed for the line (what `landq.sh wait` takes), and its time as a stamp an age reads.
          assert.strictEqual(entries[2]?.seq, 12)
          assert.strictEqual(entries[0]?.seq, 32, 'a running line keeps the seq it was queued under')
          assert.strictEqual(entries[2]?.sinceAt, new Date(2026, 11, 8, 23, 20).getTime())
          assert.strictEqual(entries[2]?.detail, 'by=lead')
          assert.isNull(entries[2]?.gate)
          assert.isNull(entries[2]?.firstRed)
          assert.isNull(entries[2]?.sha)
          assert.isTrue(fleet.queue.endsWith('land-queue.txt'))
        }),
      ),
    20_000,
  )

  it.live(
    'a queue line the ledger never saw is queued with no verdict, and a malformed ledger row is skipped instead of failing the read',
    () =>
      withQueue(({ kernel, fleet }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          yield* fs.writeFileString(fleet.queue, 'dd44ee55ff66 l-r124-zeta\neeff00112233 l-r124-never-seen\n')
          const { entries } = yield* kernel.invoke(landingQueue, {}).pipe(withInvocation(alice))
          assert.deepStrictEqual(
            entries.slice(0, 2).map(entry => [entry.bookmark, entry.status]),
            [
              ['l-r124-zeta', 'pushed'],
              ['l-r124-never-seen', 'queued'],
            ],
          )
          // The lines the file no longer lists stay open in the ledger, so they follow it, each without a file id.
          assert.deepStrictEqual(
            entries.slice(2).map(entry => entry.id),
            entries.slice(2).map(() => ''),
          )
          assert.match(entries[0]?.detail ?? '', /gate 2m22s/u)
          assert.strictEqual(entries[0]?.sha, '3d9f1e0')
          assert.isNull(entries[1]?.since)
        }),
      ),
    20_000,
  )

  it.live(
    'a line `landq.sh enqueue` queued in the ledger alone is listed after the file, with who queued it and the reds of its refusal',
    () =>
      withQueue(({ kernel, fleet }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const ledger = yield* fs.readFileString(fleet.ledger)
          yield* fs.writeFileString(
            fleet.ledger,
            [
              ledger.trimEnd(),
              '40\t2026-12-17 08:44:30\tfix/mistral-fallback\tqueued\tby=thread-b8f7186b',
              '40\t2026-12-17 08:48:07\tfix/mistral-fallback\trunning\tbatch of 1 on builder-1 (lane 1) mode=selected',
              '40\t2026-12-17 08:51:48\tfix/mistral-fallback\trefused\tNOT_PUSHED agent-imp-fix/mistral-fallback gate=lint reds=lint,fmt first={"task":"lint","detail":"x my-rule: the message."}',
              '41\t2026-12-17 08:52:30\tfix/mistral-fallback\tqueued\tby=thread-b8f7186b',
              '41\t2026-12-17 08:52:43\tfix/mistral-fallback\trunning\tbatch of 1 on builder-1 (lane 1) mode=selected',
              '42\t2026-12-17 08:53:00\tl-hot-default\tqueued\tby=a9a6c502',
              '42\t2026-12-17 08:53:10\tl-hot-default\tqueued\tlander mac-1 skipped: holds the other lane',
              '',
            ].join('\n'),
          )
          const { entries } = yield* kernel.invoke(landingQueue, {}).pipe(withInvocation(alice))
          assert.strictEqual(entries.length, 24)
          assert.deepStrictEqual(
            entries.slice(22).map(entry => [entry.position, entry.id, entry.bookmark, entry.status, entry.lane, entry.by]),
            [
              [23, '', 'fix/mistral-fallback', 'running', 1, 'thread-b8f7186b'],
              [24, '', 'l-hot-default', 'queued', null, 'a9a6c502'],
            ],
          )
          assert.strictEqual(entries[2]?.by, 'lead')
          const history = yield* kernel.invoke(landingHistory, { bookmark: 'fix/mistral-fallback' }).pipe(withInvocation(alice))
          assert.deepStrictEqual(
            history.rows.map(row => [row.verdict, row.gate, row.reds, row.by, row.firstRed]),
            [['refused', 'lint', ['lint', 'fmt'], 'thread-b8f7186b', 'my-rule: the message.']],
          )
        }),
      ),
    20_000,
  )

  it.live(
    'off by default: without the two paths it refuses and names the object write that actually sets them',
    () =>
      withQueue(
        ({ kernel }) =>
          Effect.gen(function* () {
            const error = yield* Effect.flip(kernel.invoke(landingQueue, {}).pipe(withInvocation(alice)))
            assert.strictEqual(error._tag, 'LandingQueueUnavailable')
            assert.include(error.hint, 'notre config set integration-queue.fleet \'{"queue":')
            assert.include(error.hint, '"ledger":')
            assert.notInclude(error.hint, 'config set integration-queue.fleet.queue')
            assert.notInclude(error.hint, 'config set integration-queue.fleet.ledger')
          }),
        { fleet: false },
      ),
    20_000,
  )
})

describe('landing.history', () => {
  it.live(
    'settled verdicts newest first with the gate time, the first red, the lane and the lander',
    () =>
      withQueue(({ kernel }) =>
        Effect.gen(function* () {
          const history = yield* kernel.invoke(landingHistory, {}).pipe(withInvocation(alice))
          assert.strictEqual(history.total, 4)
          const single = yield* kernel.invoke(landingHistory, { bookmark: 'l-r124-gamma', limit: 1 }).pipe(withInvocation(alice))
          assert.strictEqual(single.total, 1)
          assert.strictEqual(single.rows[0]?.bookmark, 'l-r124-gamma')
          assert.deepStrictEqual(
            history.rows.map(row => [row.bookmark, row.verdict]),
            [
              ['l-r124-zeta', 'pushed'],
              ['l-r124-delta', 'refused'],
              ['l-r124-epsilon', 'refused'],
              ['l-r124-gamma', 'pushed'],
            ],
          )
          const pushed = history.rows[0]
          assert.strictEqual(pushed?.gateSeconds, 142)
          assert.strictEqual(pushed?.gateText, '2m22s')
          assert.strictEqual(pushed?.sha, '3d9f1e0')
          assert.strictEqual(pushed?.lane, 2)
          assert.strictEqual(pushed?.lander, 'builder-1')
          assert.isNull(pushed?.firstRed)
          const refused = history.rows[1]
          assert.strictEqual(
            refused?.firstRed,
            'packages/web-plugin/test/panel.system.test.ts > Panel parts > header count is the queue depth, not the history',
          )
          assert.strictEqual(refused?.gate, 'tests')
          assert.isNull(refused?.sha)
          assert.isNull(refused?.gateSeconds)
          assert.isNull(refused?.gateText)
          assert.isNull(history.rows[2]?.firstRed)
          assert.strictEqual(history.rows[2]?.detail, 'CONFLICTS VISION.md plugins/agent-loop/src/turn.ts')
          assert.strictEqual(history.rows[3]?.sha, '8f3a2c1')
        }),
      ),
    20_000,
  )

  it.live(
    'an unchanged ledger is read once for every caller, and the next append is read again',
    () =>
      withQueue(({ kernel, fleet }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const first = yield* kernel.invoke(landingHistory, { bookmark: 'l-r124-gamma' }).pipe(withInvocation(alice))
          const ledger = yield* fs.readFileString(fleet.ledger)
          yield* fs.chmod(fleet.ledger, 0o000)
          const again = yield* kernel.invoke(landingHistory, { bookmark: 'l-r124-gamma' }).pipe(withInvocation(alice))
          const other = yield* kernel.invoke(landingHistory, { bookmark: 'l-r124-zeta' }).pipe(withInvocation(alice))
          assert.deepStrictEqual(again, first)
          assert.strictEqual(other.rows[0]?.verdict, 'pushed')
          yield* fs.chmod(fleet.ledger, 0o600)
          yield* fs.writeFileString(fleet.ledger, `${ledger}903\t2026-12-16 21:41:00\tl-r124-gamma\trefused\tNOT_PUSHED gate=lint reds=lint\n`)
          const appended = yield* kernel.invoke(landingHistory, { bookmark: 'l-r124-gamma' }).pipe(withInvocation(alice))
          assert.strictEqual(appended.total, 2)
          assert.strictEqual(appended.rows[0]?.verdict, 'refused')
        }),
      ),
    20_000,
  )

  // 2026-12-22, the second time (owner: "i still see these need attention \"refused\" landing queue stuff (it should be
  // discard automatically whenever not relevant anymore)"): the rule is the operation's, so the panel, the CLI and the
  // count beside Needs attention read one answer, and a refusal nobody could act on any more says why in words.
  it.live(
    'each refusal carries the queue’s own answer, and a queued line carries none',
    () =>
      withQueue(({ kernel }) =>
        Effect.gen(function* () {
          const history = yield* kernel.invoke(landingHistory, {}).pipe(withInvocation(alice))
          assert.deepStrictEqual(
            history.rows.map(row => [row.bookmark, row.attention]),
            [
              ['l-r124-zeta', null],
              ['l-r124-delta', { needsAttention: false, reason: 'untouched for 24 h' }],
              ['l-r124-epsilon', { needsAttention: false, reason: 'untouched for 24 h' }],
              ['l-r124-gamma', null],
            ],
          )
          // The queue answers the same field on its own lines: nothing here is a refusal, so nothing asks.
          const { entries } = yield* kernel.invoke(landingQueue, {}).pipe(withInvocation(alice))
          assert.deepStrictEqual(
            entries.flatMap(entry => (entry.attention === null ? [] : [entry.bookmark])),
            [],
          )
        }),
      ),
    20_000,
  )
})

describe('landing.log and plain-word refusals', () => {
  it.live(
    'a lint refusal whose first={...} JSON the ledger cut short reads as one plain line, never the payload',
    () =>
      withQueue(({ kernel, fleet }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const ledger = yield* fs.readFileString(fleet.ledger)
          const detail =
            'NOT_PUSHED agent-imp-l-fleet-setup-2fc1 gate=lint reds=lint,map,tests first={"task":"lint","key":"3064d76f5046","ok":false,"millis":69264,"detail":"    `----\\n\\n  x effect-antislop(separate-yields-from-the-return): Put a blank line between the last `yield*` and the `return` (; static-diff lint: unknown — no ba'
          yield* fs.writeFileString(fleet.ledger, `${ledger}900\t2026-12-16 21:39:40\tl-r124-alpha\trefused\t${detail}\n`)
          const { entries } = yield* kernel.invoke(landingQueue, {}).pipe(withInvocation(alice))
          const refused = entries.find(entry => entry.bookmark === 'l-r124-alpha')
          assert.strictEqual(refused?.gate, 'lint')
          assert.strictEqual(refused?.firstRed, 'effect-antislop(separate-yields-from-the-return): Put a blank line between the last `yield*` and the `return`')
          const history = yield* kernel.invoke(landingHistory, { bookmark: 'l-r124-alpha' }).pipe(withInvocation(alice))
          assert.strictEqual(history.rows[0]?.firstRed, refused?.firstRed)
        }),
      ),
    20_000,
  )

  it.live(
    'a complete first={...} record answers its rule line and its format line, never a code frame',
    () =>
      withQueue(({ kernel, fleet }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const ledger = yield* fs.readFileString(fleet.ledger)
          const rule =
            'NOT_PUSHED agent-imp-x gate=lint reds=lint first={"task":"lint","key":"k","ok":false,"millis":1,"detail":"   ,-[a.ts:1:1]\\n 1 | code\\n\\n  x my-rule: the message (rule).\\n"}'
          const format =
            'NOT_PUSHED agent-imp-y gate=fmt reds=fmt first={"task":"fmt-check","key":"k2","ok":false,"detail":"Checking formatting...\\n\\nplugins/a.ts (0ms)\\n\\nFormat issues found in above 1 files. Run fmt.\\n"}'
          yield* fs.writeFileString(
            fleet.ledger,
            `${ledger}901\t2026-12-16 21:40:00\tl-r124-alpha\trefused\t${rule}\n902\t2026-12-16 21:40:01\tl-r124-beta\trefused\t${format}\n`,
          )
          const { entries } = yield* kernel.invoke(landingQueue, {}).pipe(withInvocation(alice))
          assert.strictEqual(entries.find(entry => entry.bookmark === 'l-r124-alpha')?.firstRed, 'my-rule: the message (rule).')
          assert.strictEqual(entries.find(entry => entry.bookmark === 'l-r124-beta')?.firstRed, 'Format issues found in above 1 files. Run fmt.')
        }),
      ),
    20_000,
  )

  it.live(
    'answers the refusal note and its gate logs, the failed gate first and each tail bounded',
    () =>
      withQueue(({ kernel, fleet }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const directory = path.dirname(fleet.ledger)
          const gateDir = path.join(directory, 'state', 'gate-logs', '20261216-213938-l-r124-alpha')
          yield* fs.makeDirectory(path.join(directory, 'refused'), { recursive: true })
          yield* fs.makeDirectory(gateDir, { recursive: true })
          yield* fs.writeFileString(
            path.join(directory, 'refused', 'l-r124-alpha.txt'),
            `l-r124-alpha refused 2026-12-16 21:39:40\nverdict: NOT_PUSHED gate=lint\ngate log: ${gateDir}\nrepro: abc run\n`,
          )
          yield* fs.writeFileString(path.join(gateDir, 'tests.log'), 'tests output')
          yield* fs.writeFileString(path.join(gateDir, 'lint.log'), `${'x'.repeat(5_000)}tail`)
          yield* fs.writeFileString(path.join(gateDir, 'notes.txt'), 'ignored')
          const result = yield* kernel.invoke(landingLog, { bookmark: 'l-r124-alpha', gate: 'lint' }).pipe(withInvocation(alice))
          assert.strictEqual(result.gateDir, gateDir)
          assert.include(result.note, 'refused 2026-12-16 21:39:40')
          assert.deepStrictEqual(
            result.files.map(file => file.name),
            ['lint.log', 'tests.log'],
          )
          assert.strictEqual(result.files[0]?.text.length, 4_000)
          assert.isTrue(result.files[0]?.text.endsWith('tail'))
          assert.isTrue(result.truncated)
          const missing = yield* kernel.invoke(landingLog, { bookmark: 'l-r124-nothing' }).pipe(withInvocation(alice))
          assert.deepStrictEqual(missing, { note: '', gateDir: null, files: [], truncated: false })
        }),
      ),
    20_000,
  )

  it.live(
    'a note naming a folder outside gate-logs or another branch is ignored',
    () =>
      withQueue(({ kernel, fleet }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const directory = path.dirname(fleet.ledger)
          const elsewhere = path.join(directory, 'elsewhere', '20261216-213938-l-r124-alpha')
          yield* fs.makeDirectory(path.join(directory, 'refused'), { recursive: true })
          yield* fs.makeDirectory(elsewhere, { recursive: true })
          yield* fs.writeFileString(path.join(elsewhere, 'lint.log'), 'secret')
          yield* fs.writeFileString(path.join(directory, 'refused', 'l-r124-alpha.txt'), `gate log: ${elsewhere}\n`)
          const result = yield* kernel.invoke(landingLog, { bookmark: 'l-r124-alpha' }).pipe(withInvocation(alice))
          assert.isNull(result.gateDir)
          assert.deepStrictEqual(result.files, [])
          assert.include(result.note, 'gate log:')
        }),
      ),
    20_000,
  )

  it.live(
    'a bookmark with a slash (intake/pr-36-c2) reads its nested note and gate log; one climbing out with .. is refused',
    () =>
      withQueue(({ kernel, fleet }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const directory = path.dirname(fleet.ledger)
          const gateDir = path.join(directory, 'state', 'gate-logs', '20261218-002839-intake', 'pr-36-c2')
          yield* fs.makeDirectory(path.join(directory, 'refused', 'intake'), { recursive: true })
          yield* fs.makeDirectory(gateDir, { recursive: true })
          yield* fs.writeFileString(path.join(directory, 'refused', 'intake', 'pr-36-c2.txt'), `intake/pr-36-c2 refused\ngate log: ${gateDir}\n`)
          yield* fs.writeFileString(path.join(gateDir, 'tests.log'), 'tests output')
          const result = yield* kernel.invoke(landingLog, { bookmark: 'intake/pr-36-c2', gate: 'tests' }).pipe(withInvocation(alice))
          assert.strictEqual(result.gateDir, gateDir)
          assert.deepStrictEqual(
            result.files.map(file => file.name),
            ['tests.log'],
          )
          for (const operation of [landingLog, landingRequeue]) {
            assert.isTrue(Exit.isSuccess(Schema.decodeUnknownExit(operation.input)({ bookmark: 'intake/pr-36-c2' })), operation.id)
            for (const bookmark of ['intake/../../escape', 'intake//pr', 'intake/', '/abs']) {
              assert.isTrue(Exit.isFailure(Schema.decodeUnknownExit(operation.input)({ bookmark })), `${operation.id} ${bookmark}`)
            }
          }
        }),
      ),
    20_000,
  )

  it.live(
    'off by default: an unconfigured fleet refuses landing.log with the setup hint',
    () =>
      withQueue(
        ({ kernel }) =>
          Effect.gen(function* () {
            const error = yield* Effect.flip(kernel.invoke(landingLog, { bookmark: 'l-r124-alpha' }).pipe(withInvocation(alice)))
            assert.strictEqual(error._tag, 'LandingQueueUnavailable')
            assert.include(error.hint, 'Fleet landing queue panel')
          }),
        { fleet: false },
      ),
    20_000,
  )
})

describe('landing writes', () => {
  it.live(
    'reorder moves a queued line before another without touching the ledger; drop removes only the line it names and cancels it in the ledger',
    () =>
      withQueue(({ kernel, fleet }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const ledgerBefore = yield* fs.readFileString(fleet.ledger)
          const reordered = yield* kernel.invoke(landingReorder, { bookmark: 'l-r124-landq2', before: 'l-r124-hmrb56' }).pipe(withInvocation(alice))
          assert.strictEqual(reordered.length, 22)
          assert.deepStrictEqual(
            reordered.slice(0, 4).map(entry => entry.bookmark),
            ['l-r124-alpha', 'l-r124-beta', 'l-r124-landq2', 'l-r124-hmrb56'],
          )
          const dropped = yield* kernel.invoke(landingDrop, { bookmark: 'l-r124-hmrb56' }).pipe(withInvocation(alice))
          assert.strictEqual(dropped.length, 21)
          assert.ok(!dropped.some(entry => entry.bookmark === 'l-r124-hmrb56'))
          const lines = (yield* fs.readFileString(fleet.queue)).trimEnd().split('\n')
          assert.strictEqual(lines.length, 21)
          assert.strictEqual(lines[2], '8b9c0d1e2f34 l-r124-landq2')
          assert.ok(!lines.some(line => line.endsWith('l-r124-hmrb56')))
          const ledgerAfter = yield* fs.readFileString(fleet.ledger)
          assert.isTrue(ledgerAfter.startsWith(ledgerBefore))
          assert.match(ledgerAfter.slice(ledgerBefore.length), /^12\t[^\t]+\tl-r124-hmrb56\tcancelled\tby notrecode\n$/u)
          assert.isTrue(fleet.queue.startsWith(path.sep))
        }),
      ),
    20_000,
  )

  it.live(
    'the queue lists a stopped line main does not have, and a drop with a reason closes it, with the earlier lines of its branch',
    () =>
      withQueue(({ kernel, fleet }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const open = kernel.invoke(landingQueue, {}).pipe(
            Effect.map(view => view.open.map(line => [line.seq, line.commits.map(commit => commit.title)])),
            withInvocation(alice),
          )
          assert.deepStrictEqual(yield* open, [], 'nothing compared yet')
          const ledger = yield* fs.readFileString(fleet.ledger)
          yield* fs.writeFileString(
            fleet.ledger,
            `${ledger}40\t2026-12-24 10:00:00\tl-lost\tcancelled\tby lead\n41\t2026-12-24 11:00:00\tl-lost\trefused\tNOT_PUSHED\n42\t2026-12-24 11:00:00\tl-other\tcancelled\tby lead\n`,
          )
          const line = (seq: number, bookmark: string, titles: ReadonlyArray<string>) => ({
            seq,
            bookmark,
            state: 'cancelled',
            stoppedAt: '2026-12-24 10:00:00',
            reason: 'by lead',
            by: 'lead',
            thread: null,
            commits: titles.map((title, index) => ({ sha: `${String(seq)}${String(index)}`.padEnd(40, 'a'), title, carriedBy: null })),
            tip: null,
          })
          const lines = [line(40, 'l-lost', ['feat: a', 'feat: b']), line(41, 'l-lost', ['feat: c']), line(42, 'l-other', ['feat: d'])]
          yield* fs.writeFileString(
            path.join(path.dirname(fleet.ledger), 'open-lines.json'),
            JSON.stringify({ main: 'a'.repeat(40), through: 42, basis: '', lines }),
          )
          assert.deepStrictEqual(yield* open, [
            [40, ['feat: a', 'feat: b']],
            [41, ['feat: c']],
            [42, ['feat: d']],
          ])
          const drop = (input: typeof landingDrop.input.Type) => kernel.invoke(landingDrop, input).pipe(withInvocation(alice))
          const wordless = yield* Effect.flip(drop({ bookmark: 'l-lost', commit: '400aaaa' }))
          assert.strictEqual(wordless._tag, 'LandingNotFound')
          yield* drop({ bookmark: 'l-lost', commit: '400aaaa', reason: 'landed by hand' })
          assert.deepStrictEqual(yield* open, [
            [40, ['feat: b']],
            [41, ['feat: c']],
            [42, ['feat: d']],
          ])
          yield* drop({ bookmark: 'l-lost', reason: 'the owner said no' })
          assert.deepStrictEqual(yield* open, [[42, ['feat: d']]])
          assert.include(yield* fs.readFileString(fleet.ledger), ': the owner said no')
        }),
      ),
    20_000,
  )

  // 2026-12-20: a fix for main could not jump the queue: reorder read land-queue.txt, and every line landing.enqueue
  // queues lives in the ledger alone, so it answered "not in the fleet landing queue".
  it.live(
    'reorder moves a line the ledger alone holds, the consumer takes it in that order, and a running line is refused',
    () =>
      withQueue(({ kernel, fleet }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const ledger = yield* fs.readFileString(fleet.ledger)
          yield* fs.writeFileString(
            fleet.ledger,
            [
              ledger.trimEnd(),
              '50\t2026-12-20 01:00:00\tl-ledger-a\tqueued\tby=thread-a',
              '51\t2026-12-20 01:00:01\tl-ledger-b\tqueued\tby=thread-b',
              '52\t2026-12-20 01:00:02\tl-ledger-c\tqueued\tby=thread-c',
              '53\t2026-12-20 01:00:03\tl-ledger-run\trunning\tbatch of 1 on builder-1 (lane 1) mode=selected',
              '',
            ].join('\n'),
          )
          const tail = (entries: ReadonlyArray<{ readonly bookmark: string }>) =>
            entries.map(entry => entry.bookmark).filter(name => name.startsWith('l-ledger-'))
          const fileBefore = yield* fs.readFileString(fleet.queue)
          const moved = yield* kernel.invoke(landingReorder, { bookmark: 'l-ledger-c', before: 'l-ledger-a' }).pipe(withInvocation(alice))
          assert.deepStrictEqual(tail(moved), ['l-ledger-c', 'l-ledger-a', 'l-ledger-b', 'l-ledger-run'])
          assert.strictEqual(moved.find(entry => entry.bookmark === 'l-ledger-c')?.by, 'thread-c')
          const top = yield* kernel.invoke(landingReorder, { bookmark: 'l-ledger-b' }).pipe(withInvocation(alice))
          assert.deepStrictEqual(tail(top), ['l-ledger-b', 'l-ledger-c', 'l-ledger-a', 'l-ledger-run'])
          assert.strictEqual(yield* fs.readFileString(fleet.queue), fileBefore)
          const rows = LedgerFormat.rows(yield* fs.readFileString(fleet.ledger))
          assert.deepStrictEqual(
            LedgerFormat.inQueueOrder(rows)
              .filter(row => row.state === 'queued' && row.branch.startsWith('l-ledger-'))
              .map(row => row.branch),
            ['l-ledger-b', 'l-ledger-c', 'l-ledger-a'],
          )
          const running = yield* Effect.flip(kernel.invoke(landingReorder, { bookmark: 'l-ledger-run' }).pipe(withInvocation(alice)))
          assert.strictEqual(running._tag, 'LandingNotFound')
          assert.include(running.message, 'running')
          // 2026-12-22: an excused line (2923, 2950) answered "not in the fleet landing queue"; it is held, and says until when.
          yield* fs.writeFileString(
            fleet.ledger,
            `${yield* fs.readFileString(fleet.ledger)}54\t2026-12-22 01:57:29\tl-ledger-held\tqueued\texcused: main red? lint first line also refused fix-x (2947, 2026-12-22 01:50:37); held until main moves off 6ff06c9d732f key=l-ledger-held@6ff06c9d732f\n`,
          )
          const held = yield* Effect.flip(kernel.invoke(landingReorder, { bookmark: 'l-ledger-held' }).pipe(withInvocation(alice)))
          assert.strictEqual(held._tag, 'LandingNotFound')
          assert.strictEqual(
            held.message,
            'l-ledger-held is held until main moves off 6ff06c9d732f (excused: main red? lint first line also refused fix-x (2947, 2026-12-22 01:50:37))',
          )
        }),
      ),
    20_000,
  )

  it.live(
    'a lock another process holds refuses with the way out, and the queue file is left exactly as it was',
    () =>
      withQueue(
        ({ kernel, fleet }) =>
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem
            const path = yield* Path.Path
            const before = yield* fs.readFileString(fleet.queue)
            yield* fs.makeDirectory(path.join(path.dirname(fleet.queue), '.qadd.lock'))
            const error = yield* Effect.flip(kernel.invoke(landingDrop, { bookmark: 'l-r124-alpha' }).pipe(withInvocation(alice)))
            assert.strictEqual(error._tag, 'LandingQueueBusy')
            assert.include(error.hint, 'qadd')
            assert.strictEqual(yield* fs.readFileString(fleet.queue), before)
          }),
        { idle: true },
      ),
    20_000,
  )

  it.live(
    'requeue writes a queued event under the line’s last owner; drop cancels a line the ledger alone holds and leaves the file alone',
    () =>
      withQueue(({ kernel, fleet }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const queueBefore = yield* fs.readFileString(fleet.queue)
          const ledger = yield* fs.readFileString(fleet.ledger)
          yield* fs.writeFileString(
            fleet.ledger,
            [
              ledger.trimEnd(),
              '40\t2026-12-17 08:44:30\tfix/mistral-fallback\tqueued\tby=thread-b8f7186b',
              '40\t2026-12-17 08:48:07\tfix/mistral-fallback\trunning\tbatch of 1 on builder-1 (lane 1) mode=selected',
              '40\t2026-12-17 08:51:48\tfix/mistral-fallback\trefused\tNOT_PUSHED agent-imp-fix/mistral-fallback gate=lint reds=lint',
              '',
            ].join('\n'),
          )
          const requeued = yield* kernel.invoke(landingRequeue, { bookmark: 'fix/mistral-fallback' }).pipe(withInvocation(alice))
          const line = requeued.find(entry => entry.bookmark === 'fix/mistral-fallback')
          assert.deepStrictEqual([line?.position, line?.id, line?.status, line?.by], [23, '', 'queued', 'thread-b8f7186b'])
          const lastRow = (text: string) => text.trimEnd().split('\n').at(-1) ?? ''
          assert.match(lastRow(yield* fs.readFileString(fleet.ledger)), /^41\t\S+ \S+\tfix\/mistral-fallback\tqueued\tby=thread-b8f7186b$/u)
          const dropped = yield* kernel.invoke(landingDrop, { bookmark: 'fix/mistral-fallback' }).pipe(withInvocation(alice))
          assert.ok(!dropped.some(entry => entry.bookmark === 'fix/mistral-fallback'))
          assert.match(lastRow(yield* fs.readFileString(fleet.ledger)), /^41\t\S+ \S+\tfix\/mistral-fallback\tcancelled\tby notrecode$/u)
          assert.strictEqual(yield* fs.readFileString(fleet.queue), queueBefore)
          const unknown = yield* Effect.flip(kernel.invoke(landingRequeue, { bookmark: 'l-r120-nope' }).pipe(withInvocation(alice)))
          assert.strictEqual(unknown._tag, 'LandingNotFound')
        }),
      ),
    20_000,
  )

  it.live(
    'a bookmark the queue does not hold is refused, so a drop never rewrites the file for nothing',
    () =>
      withQueue(({ kernel }) =>
        Effect.gen(function* () {
          const error = yield* Effect.flip(kernel.invoke(landingDrop, { bookmark: 'l-r120-nope' }).pipe(withInvocation(alice)))
          assert.strictEqual(error._tag, 'LandingNotFound')
          assert.include(error.hint, 'notre landing queue')
        }),
      ),
    20_000,
  )

  // 2026-12-22 (owner: "should these be landed or not? cause if not we should discard them or somth"): a refused
  // attempt nobody will fix leaves Needs attention through the one drop operation, and the ledger keeps every line.
  it.live(
    'a refused line is dropped only with a reason, never deleted: its verdict stays, one cancelled record names who, and landq.sh still reads the ledger',
    () =>
      withQueue(({ kernel, fleet }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const stale = 'l-r124-stale-1'
          const ledger = yield* fs.readFileString(fleet.ledger)
          yield* fs.writeFileString(
            fleet.ledger,
            [
              ledger.trimEnd(),
              `60\t2026-12-21 08:00:00\t${stale}\tqueued\tby=thread-b8f7186b`,
              `60\t2026-12-21 08:01:00\t${stale}\trunning\tbatch of 1 on builder-1 (lane 1) mode=selected`,
              `60\t2026-12-21 08:04:00\t${stale}\trefused\tNOT_PUSHED gate=tests reds=tests`,
              '',
            ].join('\n'),
          )
          // The note `landq.sh refused` lists: a line nobody will fix must stop being listed as an open refusal.
          const noteFile = path.join(path.dirname(fleet.ledger), 'refused', `${stale}.txt`)
          yield* fs.makeDirectory(path.dirname(noteFile), { recursive: true })
          yield* fs.writeFileString(noteFile, `${stale} refused 2026-12-21 08:04:00\n`)
          const before = yield* fs.readFileString(fleet.ledger)
          const queueBefore = yield* fs.readFileString(fleet.queue)
          const worker = human('lead', { scope: { thread: '9f1c2d3e' }, correlationId: 'test' })
          const wordless = yield* Effect.flip(kernel.invoke(landingDrop, { bookmark: stale }).pipe(withInvocation(worker)))
          assert.include(wordless.message, 'needs a `reason`')
          assert.strictEqual(yield* fs.readFileString(fleet.ledger), before, 'nothing is written without the reason')
          const dropped = yield* kernel.invoke(landingDrop, { bookmark: stale, reason: 'not wanted' }).pipe(withInvocation(worker))
          assert.ok(!dropped.some(entry => entry.bookmark === stale))
          const after = yield* fs.readFileString(fleet.ledger)
          // Append-only: the queue file is untouched, the refusal it already wrote is still there, and one record follows.
          assert.strictEqual(yield* fs.readFileString(fleet.queue), queueBefore)
          assert.isTrue(after.startsWith(before))
          assert.match(
            after.slice(before.length),
            /^60\t\S+ \S+\tl-r124-stale-1\tcancelled\tdropped by=thread-9f1c2d3e\n60\t\S+ \S+\tl-r124-stale-1\tnote\tdropped by thread-9f1c2d3e: not wanted\n$/u,
          )
          assert.isFalse(yield* fs.exists(noteFile))
          // The reader `landq.sh` runs (`makeLandingLedger`) reads every line of it, damaged none, and still answers.
          const shell = yield* makeLandingLedger({ directory: path.dirname(fleet.ledger) })
          const rows = yield* shell.rows
          assert.strictEqual(rows.length, after.split('\n').filter(row => row !== '' && !row.includes('\tnote\t')).length)
          assert.deepStrictEqual(LandingQueueFiles.parseLedgerReport(after).damaged, [])
          assert.strictEqual((yield* shell.latest).findLast(row => row.branch === stale)?.state, 'cancelled')
          const ended = yield* shell.wait(60, { timeoutSeconds: 1, pollMillis: 1 })
          assert.strictEqual(ended._tag, 'Ended')
          assert.strictEqual(ended._tag === 'Ended' ? ended.row.state : '', 'cancelled')
          assert.strictEqual((yield* shell.cancel(stale, 'lead'))._tag, 'NotQueued')
          // History is kept in the other direction too: the dropped line queues again under its own owner.
          const requeued = yield* kernel.invoke(landingRequeue, { bookmark: stale }).pipe(withInvocation(worker))
          const line = requeued.find(entry => entry.bookmark === stale)
          assert.deepStrictEqual([line?.status, line?.by], ['queued', 'thread-b8f7186b'])
          assert.match(
            (yield* fs.readFileString(fleet.ledger)).trimEnd().split('\n').at(-1) ?? '',
            /^61\t\S+ \S+\tl-r124-stale-1\tqueued\tby=thread-b8f7186b$/u,
          )
          assert.include(after, '60\t2026-12-21 08:04:00\tl-r124-stale-1\trefused')

          // A line its machine failed is given up the same way.
          const failed = `${yield* fs.readFileString(fleet.ledger)}62\t2026-12-21 09:00:00\tl-r124-host\tqueued\tby=lead\n62\t2026-12-21 09:05:00\tl-r124-host\thost-failed\tssh 255\n`
          yield* fs.writeFileString(fleet.ledger, failed)
          const unsaid = yield* Effect.flip(kernel.invoke(landingDrop, { bookmark: 'l-r124-host' }).pipe(withInvocation(worker)))
          assert.include(unsaid.message, 'needs a `reason`')
          yield* kernel.invoke(landingDrop, { bookmark: 'l-r124-host', reason: 'not wanted' }).pipe(withInvocation(worker))
          assert.match(
            (yield* fs.readFileString(fleet.ledger)).slice(failed.length),
            /^62\t[^\t]+\tl-r124-host\tcancelled\tdropped by=thread-9f1c2d3e\n62\t[^\t]+\tl-r124-host\tnote\tdropped by thread-9f1c2d3e: not wanted\n$/u,
          )
        }),
      ),
    20_000,
  )

  it.live(
    'dropping a line whose gate runs withdraws it: the line stays running, and the ledger notes who withdrew it',
    () =>
      withQueue(({ kernel, fleet }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const ledger = yield* fs.readFileString(fleet.ledger)
          yield* fs.writeFileString(
            fleet.ledger,
            [
              ledger.trimEnd(),
              '70\t2026-12-21 09:00:00\tl-r124-gating\tqueued\tby=thread-b8f7186b',
              '70\t2026-12-21 09:01:00\tl-r124-gating\trunning\tbatch of 1 on builder-1 (lane 1) mode=selected',
              '',
            ].join('\n'),
          )
          const before = yield* fs.readFileString(fleet.ledger)
          const left = yield* kernel.invoke(landingDrop, { bookmark: 'l-r124-gating', withdraw: 'replaced' }).pipe(withInvocation(alice))
          assert.strictEqual(left.find(entry => entry.bookmark === 'l-r124-gating')?.status, 'running')
          const after = yield* fs.readFileString(fleet.ledger)
          assert.match(after.slice(before.length), /^70\t[^\t]+\tl-r124-gating\tnote\twithdrawn \(replaced\) by \S+\n$/u)
          // Already out of the queue: the answer names the way back rather than repeating the queue's "not in the queue".
          yield* fs.writeFileString(fleet.ledger, `${before}70\t2026-12-21 09:05:00\tl-r124-gating\tcancelled\tby thread-9f1c2d3e\n`)
          const twice = yield* Effect.flip(kernel.invoke(landingDrop, { bookmark: 'l-r124-gating' }).pipe(withInvocation(alice)))
          assert.strictEqual(twice._tag, 'LandingNotFound')
          assert.include(twice.message, 'already left the queue')
          assert.include(twice.hint, 'landing.requeue')
        }),
      ),
    20_000,
  )

  it.live(
    'enqueue queues the line in the ledger landq.sh drains and leaves the land-queue.txt file alone',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-landing-fleet-' })
        const scratch = yield* scratchJjRepo
        const fleet = yield* copyFixtures
        const fileBefore = yield* fs.readFileString(fleet.queue)
        const kernel = yield* makeKernel([
          exposureBase,
          uiHostPlugin(),
          runsPlugin(),
          leftoversPlugin({ home: directory, kinds: ['owned'] }),
          integrationQueuePlugin({ paused: true, fleet: { queue: fleet.queue, ledger: fleet.ledger, repo: scratch.repo } }),
        ]).pipe(Effect.provide(SqlitePlatform.node({ filename: path.join(directory, 'integrations.db') })))
        const first = yield* kernel.invoke(landingEnqueue, { id: scratch.clean, bookmark: 'l-r121-new' }).pipe(withInvocation(alice))
        assert.strictEqual(first.queueLength, 23)
        assert.strictEqual(first.entry?.bookmark, 'l-r121-new')
        assert.strictEqual(first.entry?.position, 23)
        // In the week from 2026-12-17 agents queued a landing 1,313 times and read the whole queue back each time, 12,223 characters at the median.
        assert.isBelow(JSON.stringify(first).length, 2_000, 'the answer does not grow with the queue')
        assert.deepStrictEqual(first.workItems, [])
        assert.include(first.warning ?? '', 'no thread queued it')
        assert.strictEqual(yield* fs.readFileString(fleet.queue), fileBefore)
        assert.match(yield* fs.readFileString(fleet.ledger), /\tl-r121-new\tqueued\tby=notrecode\n$/u)
        const again = yield* kernel.invoke(landingEnqueue, { id: scratch.clean, bookmark: 'l-r121-new' }).pipe(withInvocation(alice))
        assert.strictEqual(again.queueLength, 23)
        assert.strictEqual(again.entry?.seq, first.entry?.seq, 'a line already queued keeps its entry')
        // Overnight 2026-12-19: every agent's landing read `by=notrecode`, so a red could not be routed to the thread that queued it.
        yield* scratch.pushClean('l-r122-owned')
        const owned = yield* kernel
          .invoke(landingEnqueue, { id: scratch.clean, bookmark: 'l-r122-owned' })
          .pipe(withInvocation({ ...alice, scope: { thread: '6d23c4e1-aaaa-bbbb-cccc-000000000001' } }))
        assert.include(owned.warning ?? '', 'is linked to no work')
        assert.match(yield* fs.readFileString(fleet.ledger), /\tl-r122-owned\tqueued\tby=thread-6d23c4e1-aaaa-bbbb-cccc-000000000001\n$/u)
        // Origin kept ~300 lines: the pushed line is now the queuing thread's to clean up, at the commit origin holds.
        const cleanup = yield* kernel.invoke(leftoversList, { thread: '6d23c4e1-aaaa-bbbb-cccc-000000000001', refresh: true })
        assert.deepStrictEqual(
          cleanup.items.map(item => item.id),
          ['owned:remote-branch/origin/l-r122-owned'],
        )
        const declared = yield* fs.readFileString(path.join(directory, 'leftovers', 'owners.json'))
        assert.match(declared, new RegExp(`"revision":\\s*"${scratch.clean}[0-9a-f]{28}"`, 'u'))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    25_000,
  )

  // Overnight 2026-12-19: 149 landed commits named no work, so `workstream.recap` listed every one unattributed (WH25).
  it.live(
    'enqueue from a thread linked to work records its ids beside the ledger for the lander to stamp, with no warning',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-landing-fleet-' })
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-landing-work-' })
        yield* fs.makeDirectory(path.join(root, 'plans', 'work'), { recursive: true })
        yield* fs.writeFileString(
          path.join(root, 'plans', 'work', 'asks.md'),
          ['---', 'work: workstream', 'id: ws102030', '---', '# Asks', '', '- [ ] Diffs: flat or folder tree ^bbbb0002 state:open owner:person'].join('\n'),
        )
        const scratch = yield* scratchJjRepo
        const fleet = yield* copyFixtures
        yield* Effect.gen(function* () {
          const kernel = yield* makeKernel([
            exposureBase,
            uiHostPlugin(),
            runsPlugin(),
            workstreamPlugin(),
            integrationQueuePlugin({ paused: true, fleet: { queue: fleet.queue, ledger: fleet.ledger, repo: scratch.repo } }),
          ])
          const asThread = withInvocation({ ...alice, scope: { thread: '6d23c4e1-aaaa-bbbb-cccc-000000000002' } })
          yield* kernel.invoke(workstreamLink, { threadId: '6d23c4e1-aaaa-bbbb-cccc-000000000002', root, nodes: ['bbbb0002'] }).pipe(asThread)
          const linked = yield* kernel.invoke(landingEnqueue, { id: scratch.clean, bookmark: 'l-r123-linked' }).pipe(asThread)
          assert.deepStrictEqual(linked.workItems, ['bbbb0002'])
          assert.isNull(linked.warning)
          assert.strictEqual(yield* fs.readFileString(path.join(path.dirname(fleet.ledger), 'work-items', 'l-r123-linked')), 'bbbb0002\n')
        }).pipe(Effect.provide(SqlitePlatform.node({ filename: path.join(directory, 'integrations.db') })))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    25_000,
  )
})
