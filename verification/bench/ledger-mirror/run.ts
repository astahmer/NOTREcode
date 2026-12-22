import * as NodeServices from '@effect/platform-node/NodeServices'
import { Clock, Console, Effect, FileSystem, Layer, Path } from 'effect'
import { migrate } from '../../../packages/storage/src/index.ts'
import { SqlitePlatform } from '../../../plugins/storage-sqlite/src/index.ts'
import { makeLedgerMirror } from '../../../plugins/integration-queue/src/landing-ledger-mirror.ts'
import { migrations } from '../../../plugins/integration-queue/src/store.ts'

/**
 * What importing the fleet ledger costs: the rows plugin storage ends up holding, and the wall time the pass took. R3a's
 * claim is that mirroring `ledger.tsv` into `integration_fleet_events` is cheap enough to run at boot and on every ledger
 * change, so the numbers this prints are the ones the commit body carries.
 *
 *   node verification/bench/ledger-mirror/run.ts <ledger.tsv> [--runs 3] [--database <file>]
 *
 * The database is a scratch one unless `--database` names a file, and the ledger is a snapshot: this never reads the live
 * queue folder. The first pass imports the whole file in bounded batches; every later pass resumes from the cursor, which
 * is what a reader pays after an append. One JSON line per pass, then one summary line. A bench, not a test: it asserts
 * nothing about time.
 */
const flag = (name: string): string | undefined => {
  const at = process.argv.indexOf(name)
  return at === -1 ? undefined : process.argv[at + 1]
}

const runs = (input: { readonly ledger: string; readonly filename: string; readonly count: number }) =>
  Effect.gen(function* () {
    yield* migrate({ plugin: 'integration-queue', migrations })
    const mirror = yield* makeLedgerMirror({ ledger: input.ledger })
    const samples: Array<number> = []
    for (let run = 0; run < input.count; run += 1) {
      const started = yield* Clock.currentTimeMillis
      const report = yield* mirror.importNow
      const ms = (yield* Clock.currentTimeMillis) - started
      const rows = yield* mirror.rows
      samples.push(ms)
      yield* Console.log(
        JSON.stringify({
          ledger: input.ledger,
          database: input.filename,
          run,
          lines: report.lines,
          rows: rows.length,
          imported: report.imported,
          replaced: report.replaced,
          damaged: report.damaged.length,
          reason: report.reason,
          ms,
        }),
      )
    }
    yield* Console.log(`summary: ${String(input.count)} pass(es), ${String(samples.reduce((sum, ms) => sum + ms, 0))} ms over ${input.ledger}`)
  })

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const named = process.argv[2]
  if (named === undefined || named.startsWith('--')) {
    yield* Console.error('usage: node verification/bench/ledger-mirror/run.ts <ledger.tsv> [--runs 3] [--database <file>]')

    return
  }
  const ledger = path.resolve(named)
  const count = Number(flag('--runs') ?? 1)
  const chosen = flag('--database')
  const filename =
    chosen === undefined ? path.join(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-ledger-mirror-' }), 'mirror.db') : path.resolve(chosen)
  yield* Effect.scoped(
    Layer.build(SqlitePlatform.node({ filename })).pipe(Effect.flatMap(database => runs({ ledger, filename, count }).pipe(Effect.provideContext(database)))),
  )
}).pipe(Effect.provide(NodeServices.layer), Effect.scoped)

Effect.runPromise(program).catch(error => {
  console.error(error)
  process.exitCode = 1
})
