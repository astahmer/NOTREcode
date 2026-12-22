import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { human } from '@notrecode/kernel-test/invocation'
import { uiHostPlugin } from '@notrecode/runtime-contracts/ui-host'
import { toolsExposed } from '@notrecode/runtime-contracts/exposure'
import { runsPlugin } from '@notrecode/runs'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { Effect, Exit, FileSystem, Layer, Path, Schema } from 'effect'
import type { ChildProcessSpawner } from 'effect/process'
import { landingLanders, landingRefused, landingStats, landingUnlock, landingWait } from '../src/contracts.ts'
import { integrationQueuePlugin } from '../src/index.ts'
import { landingExposureEntries } from '../src/landing-exposures.ts'
import { output } from '../src/landing-host-steps.ts'

const alice = human('alice', { correlationId: 'test' })

const exposureBase = definePlugin({
  id: 'exposure-base',
  version: '1.0.0',
  operations: [toolsExposed],
  setup: Effect.succeed([contribute(toolsExposed).impl({ name: 'base', strength: 'default', run: () => Effect.succeed([]) })]),
})

const ledgerText = [
  '1\t2026-12-08 21:40:00\tl-alpha\tqueued\tby=land-line',
  '1\t2026-12-08 21:44:10\tl-alpha\trunning\tbatch of 1 on mac-1 (lane 1) mode=selected',
  '1\t2026-12-08 21:47:22\tl-alpha\tpushed\t(git batch of 1) 8f3a2c1 gate 3m12s (tests 181 s)',
  '2\t2026-12-08 22:02:00\tl-beta\tqueued\tby=lead',
  '2\t2026-12-08 22:03:00\tl-beta\trunning\tbatch of 1 on builder-1 (lane 2) mode=selected',
  '2\t2026-12-08 22:05:15\tl-beta\trefused\tNOT_PUSHED agent-imp-l-beta gate=tests first=reds new=1; first new: packages/web-plugin/test/panel.system.test.ts > Panel parts > header',
  '3\t2026-12-08 22:10:00\tl-gamma\tqueued\tby=land-line',
  '3\t2026-12-08 22:11:00\tl-gamma\trunning\tbatch of 1 on mac-1 (lane 1) mode=selected',
  '3\t2026-12-08 22:12:00\tl-gamma\thost-failed\tlander mac-1 answered nothing (ssh 255)',
  '4\t2026-12-08 22:20:00\tl-delta\tqueued\tby=lead',
  '4\t2026-12-08 22:21:00\tl-delta\tcancelled\tby notrecode',
  '5\t2026-12-08 22:30:00\tl-epsilon\tqueued\tby=lead',
  '5\t2026-12-08 22:31:00\tl-epsilon\trunning\tbatch of 1 on builder-1 (lane 2) mode=selected',
  '6\t2026-12-08 22:40:00\tl-zeta\tqueued\tby=lead',
  '6\t2026-12-08 22:41:00\tl-zeta\trunning\tbatch of 1 on mac-1 (lane 1) mode=selected',
  '6\t2026-12-08 22:43:00\tl-zeta\tpushed\t(git batch of 1) 3d9f1e0 gate 2m22s (tests 162 s)',
  '7\t2026-12-08 22:50:00\tl-eta\tqueued\tby=lead',
  '7\t2026-12-08 22:51:00\tl-eta\trefused\tCONFLICTS VISION.md',
  '8\t2026-12-08 23:00:00\tl-theta\tqueued\tby=lead',
  '8\t2026-12-08 23:01:00\tl-theta\trunning\tbatch of 2 on mac-1 (lane 1) mode=selected',
  '',
].join('\n')

const confText = [
  'fleet=/fleet',
  'state=/fleet/landq/state',
  'repo=/fleet/landq/git',
  'never=wsl-box',
  'host mac-1,config=/m1/lander.conf,cmd=bash /m1/bin/land-git.sh',
  'host builder-1,ssh=builder-alias,config=/b/lander.conf,cmd=bash /b/land-git.sh',
  'host wsl-box,ssh=wsl,config=/w/lander.conf,cmd=bash /w/land-git.sh',
  '',
].join('\n')

const withScratch = <A, E>(
  body: (context: {
    readonly kernel: KernelShape
    readonly directory: string
  }) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner>,
  options: { readonly conf?: boolean } = {},
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-fleet-read-ops-' })
    const ledger = path.join(directory, 'ledger.tsv')
    const queue = path.join(directory, 'land-queue.txt')
    yield* fs.writeFileString(ledger, ledgerText)
    yield* fs.writeFileString(queue, 'd8162c4a9f70 l-alpha\n')
    if (options.conf !== false) yield* fs.writeFileString(path.join(directory, 'landq.conf'), confText)
    // The database layer outlives the boot: a plugin statement built after `makeKernel` returns needs a live connection,
    // and `Effect.provide` would release it with the kernel effect.
    const database = yield* Layer.build(SqlitePlatform.node({ filename: path.join(directory, 'integrations.db') }))
    const kernel = yield* makeKernel([exposureBase, uiHostPlugin(), runsPlugin(), integrationQueuePlugin({ paused: true, fleet: { queue, ledger } })]).pipe(
      Effect.provideContext(database),
    )

    return yield* body({ kernel, directory })
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

describe('landing.landers', () => {
  it.live(
    'reads the configured hosts in order and says which line each lander holds, or that it is idle',
    () =>
      withScratch(({ kernel }) =>
        Effect.gen(function* () {
          const landers = yield* kernel.invoke(landingLanders, {}).pipe(withInvocation(alice))
          assert.deepStrictEqual(
            landers.map(lander => [lander.name, lander.state, lander.seq, lander.bookmark, lander.lane, lander.never]),
            [
              ['mac-1', 'running', 8, 'l-theta', 1, false],
              ['builder-1', 'running', 5, 'l-epsilon', 2, false],
              ['wsl-box', 'idle', null, null, null, true],
            ],
          )
          assert.strictEqual(landers[0]?.ssh, 'mac-1')
          assert.strictEqual(landers[0]?.config, '/m1/lander.conf')
          assert.strictEqual(landers[0]?.command, 'bash /m1/bin/land-git.sh')
          assert.strictEqual(landers[0]?.since, '2026-12-08 23:01:00')
          assert.strictEqual(landers[0]?.detail, 'batch of 2 on mac-1 (lane 1) mode=selected')
          assert.strictEqual(landers[1]?.ssh, 'builder-alias')
          assert.isNull(landers[2]?.detail)
        }),
      ),
    20_000,
  )

  it.live(
    'refuses with the setup hint when no landq.conf is found',
    () =>
      withScratch(
        ({ kernel }) =>
          Effect.gen(function* () {
            const error = yield* Effect.flip(kernel.invoke(landingLanders, {}).pipe(withInvocation(alice)))
            assert.strictEqual(error._tag, 'LandingQueueUnavailable')
            assert.include(error.hint, 'LANDQ_CONFIG')
            assert.include(error.hint, 'setup-lander.ts')
          }),
        { conf: false },
      ),
    20_000,
  )
})

/** landq.conf with its queue folder under the scratch directory, so a test can write the notes and the lock it reads. */
const localConf = (directory: string) => ['fleet=' + directory, 'host mac-1,config=/m1/lander.conf,cmd=bash /m1/bin/land-git.sh', ''].join('\n')

describe('landing.refused', () => {
  it.live(
    'lists the bookmarks a refusal note names, sorted, with the note each one has, and nothing when none has one',
    () =>
      withScratch(({ kernel, directory }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          yield* fs.writeFileString(path.join(directory, 'landq.conf'), localConf(directory))
          assert.deepStrictEqual(yield* kernel.invoke(landingRefused, {}).pipe(withInvocation(alice)), [])
          const notes = path.join(directory, 'landq', 'refused')
          yield* fs.makeDirectory(notes, { recursive: true })
          yield* fs.writeFileString(path.join(notes, 'l-eta.txt'), 'l-eta refused\n')
          yield* fs.writeFileString(path.join(notes, 'l-beta.txt'), 'l-beta refused\n')
          yield* fs.writeFileString(path.join(notes, 'scratch.log'), 'not a note\n')
          assert.deepStrictEqual(yield* kernel.invoke(landingRefused, {}).pipe(withInvocation(alice)), [
            { bookmark: 'l-beta', note: path.join(notes, 'l-beta.txt') },
            { bookmark: 'l-eta', note: path.join(notes, 'l-eta.txt') },
          ])
        }),
      ),
    20_000,
  )
})

describe('landing.unlock', () => {
  it.live(
    'removes a consumer lock whose heartbeat went silent, and answers unlocked again when no lock is left',
    () =>
      withScratch(({ kernel, directory }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          yield* fs.writeFileString(path.join(directory, 'landq.conf'), localConf(directory))
          const lock = path.join(directory, 'landq', 'consumer.lock')
          yield* fs.makeDirectory(lock, { recursive: true })
          // An owner on this host (asked with a local `kill -0`, never ssh) whose beat at the epoch is past any stale limit:
          // it is silent whatever its pid does.
          const host = yield* output('hostname', ['-s'])
          yield* fs.writeFileString(path.join(lock, 'owner'), `4242 ${host} 0 landq run\n`)
          yield* fs.writeFileString(path.join(lock, 'heartbeat'), '0\n')
          assert.deepStrictEqual(yield* kernel.invoke(landingUnlock, {}).pipe(withInvocation(alice)), { _tag: 'Unlocked' })
          assert.isFalse(yield* fs.exists(lock))
          assert.deepStrictEqual(yield* kernel.invoke(landingUnlock, {}).pipe(withInvocation(alice)), { _tag: 'Unlocked' })
        }),
      ),
    20_000,
  )

  it.live(
    'refuses with the setup hint when no landq.conf is found',
    () =>
      withScratch(
        ({ kernel }) =>
          Effect.gen(function* () {
            const error = yield* Effect.flip(kernel.invoke(landingUnlock, {}).pipe(withInvocation(alice)))
            assert.strictEqual(error._tag, 'LandingQueueUnavailable')
            assert.include(error.hint, 'LANDQ_CONFIG')
          }),
        { conf: false },
      ),
    20_000,
  )
})

describe('landing.stats', () => {
  it.live(
    'counts the newest verdicts and takes the median gate time from the rows that name one',
    () =>
      withScratch(({ kernel }) =>
        Effect.gen(function* () {
          const stats = yield* kernel.invoke(landingStats, {}).pipe(withInvocation(alice))
          assert.deepStrictEqual(stats, {
            total: 6,
            pushed: 2,
            refused: 2,
            hostFailed: 1,
            cancelled: 1,
            medianGateSeconds: 167,
            medianGateText: '2m47s',
          })
          const limited = yield* kernel.invoke(landingStats, { limit: 2 }).pipe(withInvocation(alice))
          assert.deepStrictEqual(limited, {
            total: 2,
            pushed: 1,
            refused: 1,
            hostFailed: 0,
            cancelled: 0,
            medianGateSeconds: 142,
            medianGateText: '2m22s',
          })
        }),
      ),
    20_000,
  )

  it.live(
    'answers a null median when no counted verdict carries a gate time',
    () =>
      withScratch(({ kernel, directory }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          yield* fs.writeFileString(
            path.join(directory, 'ledger.tsv'),
            ['1\t2026-12-08 21:40:00\tl-a\tqueued\tby=lead', '1\t2026-12-08 21:41:00\tl-a\trefused\tCONFLICTS VISION.md', ''].join('\n'),
          )
          const stats = yield* kernel.invoke(landingStats, {}).pipe(withInvocation(alice))
          assert.deepStrictEqual(stats, {
            total: 1,
            pushed: 0,
            refused: 1,
            hostFailed: 0,
            cancelled: 0,
            medianGateSeconds: null,
            medianGateText: null,
          })
        }),
      ),
    20_000,
  )
})

describe('landing.wait', () => {
  it.live(
    'answers a settled verdict by seq or bookmark with the shell exit code, and pending while the line is open',
    () =>
      withScratch(({ kernel }) =>
        Effect.gen(function* () {
          const pushed = yield* kernel.invoke(landingWait, { seq: 1 }).pipe(withInvocation(alice))
          assert.deepStrictEqual([pushed.status, pushed.exitCode, pushed.known, pushed.seq, pushed.bookmark], ['pushed', 0, true, 1, 'l-alpha'])
          assert.strictEqual(pushed.verdict?.sha, '8f3a2c1')
          assert.strictEqual(pushed.verdict?.gateText, '3m12s')
          const refused = yield* kernel.invoke(landingWait, { seq: 2 }).pipe(withInvocation(alice))
          assert.deepStrictEqual([refused.status, refused.exitCode, refused.known, refused.bookmark], ['refused', 1, true, 'l-beta'])
          assert.strictEqual(refused.verdict?.firstRed, 'packages/web-plugin/test/panel.system.test.ts > Panel parts > header')
          const hostFailed = yield* kernel.invoke(landingWait, { seq: 3 }).pipe(withInvocation(alice))
          assert.deepStrictEqual([hostFailed.status, hostFailed.exitCode, hostFailed.known], ['host-failed', 2, true])
          const cancelled = yield* kernel.invoke(landingWait, { seq: 4 }).pipe(withInvocation(alice))
          assert.deepStrictEqual([cancelled.status, cancelled.exitCode, cancelled.known], ['cancelled', 2, true])
          const pending = yield* kernel.invoke(landingWait, { seq: 8 }).pipe(withInvocation(alice))
          assert.deepStrictEqual(
            [pending.status, pending.exitCode, pending.known, pending.seq, pending.bookmark, pending.verdict],
            ['pending', 2, true, 8, 'l-theta', null],
          )
          const unknown = yield* kernel.invoke(landingWait, { seq: 999 }).pipe(withInvocation(alice))
          assert.deepStrictEqual([unknown.status, unknown.exitCode, unknown.known, unknown.seq, unknown.bookmark], ['pending', 2, false, 999, null])
          const byBookmark = yield* kernel.invoke(landingWait, { bookmark: 'l-alpha' }).pipe(withInvocation(alice))
          assert.deepStrictEqual([byBookmark.status, byBookmark.exitCode, byBookmark.seq, byBookmark.bookmark], ['pushed', 0, 1, 'l-alpha'])
          const pendingByBookmark = yield* kernel.invoke(landingWait, { bookmark: 'l-theta' }).pipe(withInvocation(alice))
          assert.deepStrictEqual([pendingByBookmark.status, pendingByBookmark.exitCode, pendingByBookmark.seq], ['pending', 2, 8])
          const missing = yield* kernel.invoke(landingWait, { bookmark: 'l-nope' }).pipe(withInvocation(alice))
          assert.deepStrictEqual([missing.status, missing.exitCode, missing.known, missing.bookmark], ['pending', 2, false, 'l-nope'])
        }),
      ),
    20_000,
  )

  it('takes exactly one of seq or bookmark', () => {
    for (const good of [{ seq: 1 }, { bookmark: 'l-alpha' }]) assert.isTrue(Exit.isSuccess(Schema.decodeUnknownExit(landingWait.input)(good)))
    for (const bad of [{}, { seq: 1, bookmark: 'l-alpha' }]) assert.isTrue(Exit.isFailure(Schema.decodeUnknownExit(landingWait.input)(bad)))
  })
})

describe('landing read-op exposures', () => {
  it('exposes each new read as one Tool with a Text render', () => {
    for (const id of [landingLanders.id, landingStats.id, landingWait.id]) {
      const entry = landingExposureEntries.find(exposure => exposure._tag === 'Tool' && exposure.operation === id)
      assert.isDefined(entry, id)
      assert.strictEqual(entry?._tag === 'Tool' ? entry.render?._tag : undefined, 'Text', id)
    }
  })
})
