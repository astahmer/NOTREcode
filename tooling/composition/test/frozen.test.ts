import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { Frozen } from '../frozen.ts'

const FrozenFile = Schema.fromJsonString(
  Schema.Struct({
    regenerate: Schema.String,
    offenders: Schema.Record(Schema.String, Schema.Number),
  }),
)

describe('a frozen list only shrinks', () => {
  it('fails a new key and a count above frozen, and a frozen key that offends less', () => {
    const frozen = new Map([
      ['a.ts', 2],
      ['b.ts', 1],
      ['c.ts', 3],
    ])
    const found = new Map([
      ['a.ts', 3],
      ['b.ts', 1],
      ['c.ts', 1],
      ['d.ts', 1],
    ])
    assert.deepStrictEqual(Frozen.verdict({ found, frozen, counted: true }), {
      grown: ['a.ts (3, frozen 2)', 'd.ts (1, frozen 0)'],
      stale: ['c.ts (1, frozen 3)'],
    })
    assert.deepStrictEqual(Frozen.verdict({ found: new Map([['b.ts', 1]]), frozen, counted: false }), { grown: [], stale: ['a.ts', 'c.ts'] })
    assert.deepStrictEqual(Frozen.verdict({ found: frozen, frozen, counted: true }), { grown: [], stale: [] }, 'an unchanged tree is green')
  })

  it.effect('write keeps every entry the verdict did not report, in file order', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-frozen-' })
        const file = path.join(dir, 'fan-in.allow.json')
        const frozen = new Map([
          ['a.ts', 10],
          ['b.ts', 5],
          ['(unit test files)', 100],
        ])
        const found = new Map([
          ['a.ts', 10],
          ['b.ts', 3],
          ['(unit test files)', 120],
        ])
        yield* Frozen.write({
          file,
          frozen,
          counted: true,
          regenerate: 'node tooling/composition/guards.ts --write fan-in',
          verdict: {
            found,
            grown: [],
            stale: ['b.ts (3, frozen 5)'],
            grownKeys: new Set(),
            staleKeys: new Set(['b.ts']),
          },
        })
        const written = yield* fs.readFileString(file).pipe(Effect.flatMap(Schema.decodeUnknownEffect(FrozenFile)))
        assert.deepStrictEqual(Object.entries(written.offenders), [
          ['a.ts', 10],
          ['b.ts', 3],
          ['(unit test files)', 100],
        ])
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  )
})
