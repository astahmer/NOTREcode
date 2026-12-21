import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect, Layer } from 'effect'
import { ToolDescribes } from '../src/catalog.ts'
import { exposeTools, toolsList } from '@notrecode/runtime-contracts/exposure'
import { toolsIds, toolsSurface } from '../src/contracts/tools.ts'
import { mcpPlugin } from '../src/index.ts'
import { notesList, notesPlugin } from './fixtures/notes.ts'
import { services } from './harness.ts'

/**
 * `threads list` is a one-shot command that serves no MCP, yet a boot that described the tool catalog there would build
 * two JSON Schema documents (input and output) per exposed operation for nobody: a fully enabled installation was 826
 * of them. Describing belongs to `tools.list` and `tools.surface` themselves, so a boot plus any other operation
 * describes no tool. The recorder is a `Context` service the test provides, not a module global, so nothing in the
 * harness pays for it.
 */
const recording = (described: Array<string>) => Layer.succeed(ToolDescribes)({ describe: (operation: string) => described.push(operation) })

describe('the tool catalog is built on request', () => {
  it.live('a boot that serves no MCP describes no tool, and only the catalog calls describe', () => {
    const described: Array<string> = []
    return Effect.scoped(
      Effect.gen(function* () {
        const kernel: KernelShape = yield* makeKernel([mcpPlugin({ defaultExposures: false }), notesPlugin])
        // The command a one-shot run actually serves: a read of its own state, owning no tool list.
        yield* kernel.invoke(notesList, {})
        assert.deepStrictEqual(described, [], 'no JSON Schema before a caller asks for the catalog')
        // `tools.ids` is the same selection without schemas, and what a boot that needs the exposed set asks for.
        const ids = yield* kernel.invoke(toolsIds, {})
        assert.ok(ids.operations.length > 0, 'tools.ids answers the selected ids')
        assert.deepStrictEqual(described, [], 'tools.ids selects without describing')

        // `tools.surface` describes what it returns, on its own call: the recorder sees it, so the empty lists above are
        // an observation and not a dead hook.
        const surfaced = yield* kernel.invoke(toolsSurface, { channel: 'mcp' })
        const surfacing = surfaced.tools.map(tool => tool.operation)
        assert.ok(surfacing.length > 0, 'tools.surface lists the core it serves')
        assert.deepStrictEqual([...described].sort(), [...surfacing].sort(), 'the surface describes exactly the tools it returns')

        // `tools.list` describes every marked operation, each one once per call whatever the schema cache holds.
        described.length = 0
        const listed = yield* kernel.invoke(toolsList, {})
        const listing = listed.tools.map(tool => tool.operation)
        assert.deepStrictEqual([...described].sort(), [...listing].sort(), 'a listing describes exactly the tools it returns')
        assert.deepStrictEqual(
          listing.filter(operation => !surfacing.includes(operation)),
          [],
          'the same catalog, two callers: `tools.list` covers the surface core',
        )
      }).pipe(Effect.provide(Layer.mergeAll(services(), recording(described)))),
    )
  })
})

describe('a plugin’s own views', () => {
  it.live('a View exposure is listed under tools.ids views and never as a tool', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const panel = definePlugin({
          id: 'panel',
          version: '1',
          setup: Effect.succeed([
            exposeTools({
              name: 'panel',
              entries: [
                { _tag: 'View', operation: 'notes.watch', reason: 'the notes panel’s live feed; notes.list is the tool' },
                { _tag: 'View', operation: 'ghost.feed', reason: 'an operation this generation does not serve' },
              ],
            }),
          ]),
        })
        const kernel: KernelShape = yield* makeKernel([mcpPlugin({ defaultExposures: false }), notesPlugin, panel])
        const ids = yield* kernel.invoke(toolsIds, {})
        assert.deepStrictEqual(ids.views, ['notes.watch'], 'served view operations only')
        assert.notInclude(ids.operations, 'notes.watch')
        const listed = yield* kernel.invoke(toolsList, {})
        assert.isFalse(
          listed.tools.some(tool => tool.operation === 'notes.watch'),
          'a view operation is not a tool',
        )
      }).pipe(Effect.provide(services())),
    ),
  )
})
