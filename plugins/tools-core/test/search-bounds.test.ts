import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { fsGlob, fsGrep, fsMentions } from '../src/contracts.ts'
import { workspace } from './harness.ts'

/** The highest heap the effect reaches above where it started, sampled every 2 ms while it runs. */
const heapGrowthOf = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const base = process.memoryUsage().heapUsed
    let peak = base
    const timer = setInterval(() => {
      peak = Math.max(peak, process.memoryUsage().heapUsed)
    }, 2)
    const result = yield* effect.pipe(Effect.ensuring(Effect.sync(() => clearInterval(timer))))
    peak = Math.max(peak, process.memoryUsage().heapUsed)

    return { result, grewMb: (peak - base) / (1024 * 1024) }
  })

/** `count` files under `prefix`, each `text`, written without a .gitignore: the tree a home folder as a workspace is. */
const tree = (count: number, prefix: string, text: string) =>
  Object.fromEntries(Array.from({ length: count }, (_, index) => [`${prefix}/d${index % 40}/f${index}.txt`, text]))

describe('search walks stay bounded on a huge tree', () => {
  it.live('fs.glob and fs.mentions stop walking at walkFiles and say the answer is cut', () =>
    Effect.gen(function* () {
      const { kernel } = yield* workspace({ tools: { limits: { walkFiles: 500 } }, files: tree(2_000, 'big', 'x') })
      const glob = yield* kernel.invoke(fsGlob, { pattern: '**/*.txt' })
      assert.isTrue(glob.truncated)
      assert.isAtMost(glob.total, 500)
      const mentions = yield* kernel.invoke(fsMentions, { query: 'f1' })
      assert.isTrue(mentions.truncated)
      assert.isAtMost(mentions.total, 500)
    }),
  )

  it.live('fs.grep over millions of matching lines keeps only the matches it returns', () =>
    Effect.gen(function* () {
      const lines = 3_000
      const files = 1_000
      const { kernel } = yield* workspace({ files: tree(files, 'logs', `${'answer line\n'.repeat(lines)}`) })
      const { result, grewMb } = yield* heapGrowthOf(kernel.invoke(fsGrep, { pattern: 'answer' }))
      assert.strictEqual(result.matches.length, 100)
      assert.strictEqual(result.total, lines * files)
      assert.isTrue(result.truncated)
      assert.isBelow(grewMb, 96, `fs.grep grew the heap by ${Math.round(grewMb)} MB`)
    }),
  )
})
