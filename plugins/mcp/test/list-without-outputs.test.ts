import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { toolsList } from '@notrecode/runtime-contracts/exposure'
import { Effect } from 'effect'
import { mcpPlugin } from '../src/index.ts'
import { notesPlugin } from './fixtures/notes.ts'
import { services } from './harness.ts'

/** The page lists and calls tools and never reads what they answer with: the output schemas were most of a 3 MB answer. */
describe('tools.list without output schemas', () => {
  it.live('leaves out only the output schemas, and sends them to a caller that does not say', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const kernel = yield* makeKernel([mcpPlugin({ defaultExposures: false }), notesPlugin])
        const full = yield* kernel.invoke(toolsList, {})
        const lean = yield* kernel.invoke(toolsList, { outputs: false })

        assert.isTrue(full.tools.length > 0 && full.tools.every(tool => tool.outputSchema !== undefined))
        assert.deepStrictEqual(
          lean.tools,
          full.tools.map(({ outputSchema: _, ...tool }) => tool),
        )
        assert.deepStrictEqual(lean.resources, full.resources)
      }).pipe(Effect.provide(services())),
    ),
  )
})
