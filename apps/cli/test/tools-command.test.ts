import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Schema, type Scope } from 'effect'
import { runCliIn } from '@notrecode/cli-testing'
import { scratch } from '@notrecode/cli-testing/scratch'

/**
 * `notre tools` lists ids, a page at a time: it reads `tools.ids`, which builds no JSON Schema, while `notre tools describe`
 * keeps the schemas. The old listing built one schema per tool on every call — 180 KB and ~8 s on the audit box — so a
 * listing that carries schemas again, or a describe that lost them, fails here.
 */

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), 60_000)

const Listing = Schema.Struct({
  tools: Schema.Array(Schema.Struct({ id: Schema.String })),
  total: Schema.Int,
  offset: Schema.Int,
  more: Schema.Int,
})

describe('notre tools', () => {
  live('lists ids a page at a time, without building a schema per tool', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const result = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['tools', '--json'] })
      assert.isTrue(result.success, result.output)
      const listing = Schema.decodeUnknownSync(Schema.fromJsonString(Listing))(result.output.trim())
      assert.isAbove(listing.total, 100, 'the catalog lists the exposed tools')
      assert.isAtMost(listing.tools.length, 40, 'the default page is a screenful of ids')
      assert.isAtLeast(listing.more, 1, 'the footer counts what the page leaves out')
      // The ids are sorted, so a page covers a namespace: `--query` names one (`notre tools --query threads.`).
      assert.isTrue(listing.tools.every(tool => typeof tool.id === 'string' && tool.id.includes('.')))
      // The old listing serialized every tool's input and output schema: 180 KB for the same catalog.
      assert.isBelow(result.output.length, 20_000, 'a page of ids is small: no tool schema is built for it')
    }),
  )

  live('pages with --limit and --offset, and filters with --query', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const first = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['tools', '--json', '--limit', '3'] })
      const page = Schema.decodeUnknownSync(Schema.fromJsonString(Listing))(first.output.trim())
      assert.strictEqual(page.tools.length, 3)
      const next = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['tools', '--json', '--limit', '3', '--offset', '3'] })
      const second = Schema.decodeUnknownSync(Schema.fromJsonString(Listing))(next.output.trim())
      assert.notStrictEqual(second.tools[0]?.id, page.tools[0]?.id, 'the second page continues after the first')
      assert.strictEqual(page.offset, 0)
      assert.strictEqual(second.offset, 3)
      const filtered = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['tools', '--json', '--query', 'threads.'] })
      const matching = Schema.decodeUnknownSync(Schema.fromJsonString(Listing))(filtered.output.trim())
      assert.isAbove(matching.total, 0)
      assert.isTrue(
        matching.tools.every(tool => tool.id.startsWith('threads.')),
        '--query keeps the ids that contain it',
      )
    }),
  )

  live('describe keeps the schemas the listing no longer builds', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const result = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['tools', 'describe', 'threads.list', '--json'] })
      assert.isTrue(result.success, result.output)
      // The schema is the point: a describe is where a caller reads the input it must pass, and it is what the listing
      // stopped building for every tool.
      assert.include(result.output, '"inputSchema"')
      assert.include(result.output, '"properties"')
      assert.isAbove(result.output.length, 800, 'the described tool carries its schema')
    }),
  )
})
