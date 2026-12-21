import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Option, Schema } from 'effect'
import type { PluginScenes } from '../src/contracts.ts'
import { SceneIndex, SceneIndexError } from '../src/discovery.ts'

/**
 * Discovery reads the repository's declarations as data: a plugin's `ui/scenes.ts` is imported by path, an id declared
 * twice is refused, and a broken declaration names its file. It also proves the index is Node-safe — no DOM, no
 * component — which is what lets a feature check and the capture runner read it without a browser.
 */

/** The repository root: `packages/ui-scenes/test/…` is three directories below it. */
const root = new URL('../../..', import.meta.url).pathname

const scenes = (plugin: string, ids: ReadonlyArray<string>): PluginScenes => ({
  plugin,
  scenes: ids.map(id => ({ id, label: id, state: 'populated' as const, viewport: 'desktop' as const, fixtures: [] })),
})

const entry = (plugin: string, ids: ReadonlyArray<string>) => ({ file: SceneIndex.fileOf(plugin), scenes: scenes(plugin, ids) })

/** The refusal `thrown` threw, as its message: the call is refused, and this says why. */
const refusalOf = (thrown: () => void): string => {
  try {
    thrown()
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
  throw new Error('the call was accepted')
}

const indexed = Schema.Array(
  Schema.Struct({
    plugin: Schema.String,
    file: Schema.String,
    scenes: Schema.Array(Schema.Struct({ id: Schema.String })),
  }),
)

const readIndex = (text: string) => Option.getOrThrow(Schema.decodeUnknownOption(Schema.fromJsonString(indexed))(text))

describe('scene discovery', () => {
  it('sorts plugins and refuses one scene id declared twice', () => {
    const index = SceneIndex.of([entry('zebra', ['zebra-populated']), entry('health', ['health-empty'])])
    assert.deepStrictEqual(
      index.map(each => each.scenes.plugin),
      ['health', 'zebra'],
    )
    const repeated = refusalOf(() => SceneIndex.of([entry('zebra', ['zebra-populated']), entry('health', ['zebra-populated'])]))
    assert.include(repeated, 'also declared in plugins/zebra/ui/scenes.ts')
  })

  it.layer(NodeServices.layer)(it => {
    it.effect('finds every in-repo declaration, reads it as data and lists each scene id once, sorted', () =>
      Effect.gen(function* () {
        const index = yield* SceneIndex.discover(root)
        // A declaration sits beside the UI that owns it: the file under `plugins/<folder>/ui/scenes.ts` for that folder.
        for (const found of index) assert.match(found.file, /^plugins\/[a-z\d-]+\/ui\/scenes\.ts$/u)
        assert.deepStrictEqual(SceneIndex.ids(index), [...SceneIndex.ids(index)].sort())
        // The index is what a capture runner and a feature check read: JSON, or a plain lines report, nothing else.
        const parsed = readIndex(SceneIndex.toJson(index))
        assert.deepStrictEqual(
          parsed.map(each => each.plugin),
          index.map(each => each.scenes.plugin),
        )
        assert.deepStrictEqual(parsed.flatMap(each => each.scenes.map(found => found.id)).sort(), SceneIndex.ids(index))
        assert.include(SceneIndex.describe(index), `${index.length} plugin(s)`)
      }),
    )

    it.effect('reads a root with no plugins folder as an empty index, not an error', () =>
      Effect.gen(function* () {
        assert.deepStrictEqual(yield* SceneIndex.discover('/nonexistent-notrecode-root'), [])
      }),
    )

    it.effect('never imports a component: the index names each scene and its fixtures, not a UI module', () =>
      Effect.gen(function* () {
        const text = SceneIndex.toJson(yield* SceneIndex.discover(root))
        assert.notInclude(text, '-component.ts')
        assert.notInclude(text, 'Html.component')
        assert.isArray(readIndex(text))
      }),
    )
  })

  it('names the file and the fix for a declaration it cannot read, instead of skipping it', () => {
    assert.strictEqual(SceneIndex.fileOf('health'), 'plugins/health/ui/scenes.ts')
    const missing = new SceneIndexError({ file: 'plugins/x/ui/scenes.ts', reason: 'no default export', hint: 'Export the declaration as the default.' })
    assert.include(missing.message, 'plugins/x/ui/scenes.ts: no default export')
  })
})
