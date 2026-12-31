import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { human } from '@notrecode/kernel-test/invocation'
import { migrate } from '@notrecode/storage'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Effect, FileSystem, Layer, Path } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import * as Contracts from '../src/contracts.ts'
import { landingContributions } from '../src/landing.ts'
import { makeLedgerMirror } from '../src/landing-ledger-mirror.ts'
import { migrations } from '../src/store.ts'

const alice = human('alice', { correlationId: 'test' })

const ledgerText = [
  '1\t2026-12-08 21:40:00\tl-alpha\tqueued\tby=lead',
  '1\t2026-12-08 21:47:22\tl-alpha\tpushed\t(git batch of 1) 8f3a2c1 gate 3m12s (tests 181 s)',
  '2\t2026-12-08 22:02:00\tl-beta\tqueued\tby=lead',
  '',
].join('\n')

/** The landing readers over real files and the stored copy, as a server runs them, counting how often the ledger is read whole. */
const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-ledger-reads-' })
  const ledger = path.join(directory, 'ledger.tsv')
  const queue = path.join(directory, 'land-queue.txt')
  yield* fs.writeFileString(ledger, ledgerText)
  yield* fs.writeFileString(queue, '')
  yield* fs.writeFileString(path.join(directory, 'landq.conf'), `fleet=${directory}\nstate=${directory}\nrepo=${directory}\nhost mac-1,config=/c,cmd=true\n`)
  let reads = 0
  const counting: FileSystem.FileSystem = {
    ...fs,
    readFileString: (file, encoding) =>
      Effect.suspend(() => {
        if (file === ledger) reads += 1

        return fs.readFileString(file, encoding)
      }),
  }
  yield* migrate({ plugin: 'integration-queue', migrations })
  const mirror = yield* makeLedgerMirror({ ledger }).pipe(Effect.provideService(FileSystem.FileSystem, counting))
  const kernel = yield* makeKernel([
    definePlugin({
      id: 'landing-readers',
      version: '1.0.0',
      operations: [
        Contracts.landingQueue,
        Contracts.landingHistory,
        Contracts.landingEntry,
        Contracts.landingReorder,
        Contracts.landingDrop,
        Contracts.landingRequeue,
        Contracts.landingClaim,
        Contracts.landingRenew,
        Contracts.landingPushTurn,
        Contracts.landingSettle,
        Contracts.landingFleetSetup,
        Contracts.landingLog,
        Contracts.landingLanders,
        Contracts.landingStats,
        Contracts.landingMain,
        Contracts.landingPlace,
        Contracts.landingWait,
        Contracts.landingRefused,
        Contracts.landingUnlock,
        Contracts.landingScripts,
        Contracts.landingInstallScripts,
        Contracts.landingClosePullRequest,
      ],
      setup: Effect.succeed(landingContributions({ fs: counting, path, spawner, mirror, fleet: { queue, ledger } })),
    }),
  ])

  return { fs, kernel, ledger, reads: () => reads }
})

describe('landing ledger reads', () => {
  // 2026-12-24: each answer parsed the whole ledger again, 2.3 MB and 15,109 events, once every 8 seconds for `fleet.machines` alone.
  it.live('every reader answers from one read of the ledger until a line is appended', () =>
    Effect.gen(function* () {
      const { fs, kernel, ledger, reads } = yield* scratch
      const all = Effect.all(
        {
          queue: kernel.invoke(Contracts.landingQueue, {}),
          entry: kernel.invoke(Contracts.landingEntry, { n: 2 }),
          stats: kernel.invoke(Contracts.landingStats, {}),
          main: kernel.invoke(Contracts.landingMain, {}),
          landers: kernel.invoke(Contracts.landingLanders, {}),
        },
        { concurrency: 'unbounded' },
      ).pipe(withInvocation(alice))
      const first = yield* all
      assert.strictEqual(first.entry?.status, 'queued')
      assert.strictEqual(first.stats.pushed, 1)
      assert.strictEqual(reads(), 1)
      yield* all
      assert.strictEqual(reads(), 1)

      yield* fs.writeFileString(ledger, '2\t2026-12-08 22:03:00\tl-beta\trunning\tbatch of 1 on mac-1 (lane 1) mode=selected\n', { flag: 'a' })
      const after = yield* all
      assert.strictEqual(after.entry?.status, 'running')
      assert.strictEqual(after.landers[0]?.bookmark, 'l-beta')
      assert.strictEqual(reads(), 2)
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(NodeServices.layer, SqlitePlatform.node({ filename: ':memory:' })))),
  )
})
