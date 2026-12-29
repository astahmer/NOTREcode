import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { Link, Scenes } from '../sandbox/model.ts'
import type { ListedPlugin, ListedScene } from '../sandbox/model.ts'
import { sandboxIndex } from '../sandbox/serve.ts'
import type { SceneIndexEntry } from '@notrecode/web-testing/scenes/discovery'

/**
 * The viewer's list and its deep links, without a browser (`plans/sandbox.md` §5B): what it lists, which scene a
 * `?scene=` link opens, which viewport and scheme a link names, and the filter a no-match recovery clears. Each function
 * is one fact the page, the capture runner and a feature reference read, so each is proven on its own.
 */

/** The plugin groups a page draws, from flat scene rows: the same grouping `sceneFor` reads. */
const listedOf = (index: ReadonlyArray<SceneIndexEntry>): ReadonlyArray<ListedPlugin> => {
  const plugins: Array<ListedPlugin> = []
  for (const entry of index) {
    const scenes: Array<ListedScene> = []
    for (const scene of entry.scenes.scenes)
      scenes.push({ plugin: entry.scenes.plugin, id: scene.id, label: scene.label, state: scene.state, viewport: scene.viewport })
    plugins.push({ plugin: entry.scenes.plugin, file: entry.file, scenes })
  }
  return plugins
}

describe('the viewer lists every declared scene', () => {
  it.layer(NodeServices.layer)(it => {
    it.effect('groups the Health declaration into its scenes, in declaration order, named for their plugin', () =>
      Effect.gen(function* () {
        const index = yield* sandboxIndex()
        const listed = listedOf(index)
        const health = listed.find(plugin => plugin.plugin === 'health')
        assert.isDefined(health, 'health declares scenes in plugins/health/ui/scenes.ts')
        assert.deepStrictEqual(
          health.scenes.map(scene => scene.id),
          [
            'health-empty',
            'health-loading',
            'health-error',
            'health-populated',
            'health-populated-doctor',
            'health-many',
            'health-phone',
            'health-cache-alert',
            'health-cache-alert-phone',
          ],
        )
        assert.deepStrictEqual(
          health.scenes.map(scene => `${scene.state} ${scene.viewport}`),
          [
            'empty desktop',
            'loading desktop',
            'error desktop',
            'populated desktop',
            'populated desktop',
            'populated desktop',
            'phone phone',
            'populated desktop',
            'phone phone',
          ],
        )
        // Every id one declaration declares, sorted: the same read a capture runner and a feature reference make.
        assert.deepStrictEqual(Scenes.ids(index.filter(entry => entry.scenes.plugin === 'health')), [
          'health-cache-alert',
          'health-cache-alert-phone',
          'health-empty',
          'health-error',
          'health-loading',
          'health-many',
          'health-phone',
          'health-populated',
          'health-populated-doctor',
        ])
        const usage = listed.find(plugin => plugin.plugin === 'usage')
        assert.isDefined(usage, 'the usage plugin declares scenes in plugins/usage/ui/scenes.ts')
        assert.deepStrictEqual(
          usage.scenes.map(scene => scene.id),
          [
            'usage-empty',
            'usage-loading',
            'usage-error',
            'usage-meter-populated',
            'usage-meter-stats',
            'usage-meter-tokens',
            'usage-meter-phone',
            'usage-chart-month',
            'usage-cache-card',
            'usage-cache-card-phone',
            'usage-chart-year',
            'usage-forecast',
            'usage-forecast-single',
            'usage-forecast-phone',
          ],
        )
      }),
    )

    it.effect('an empty query opens the first listed scene, rather than a blank page', () =>
      Effect.gen(function* () {
        const index = yield* sandboxIndex()
        const first = listedOf(index)[0]?.scenes[0]?.id
        assert.isDefined(first, 'the index declares at least one scene')
        assert.strictEqual(Scenes.forQuery(index, '')?.scene.id, first)
        assert.strictEqual(Scenes.forQuery(index, '?viewport=390')?.scene.id, first)
      }),
    )

    it.effect('opens the scene a deep link names, with the viewport and scheme the link carries', () =>
      Effect.gen(function* () {
        const index = yield* sandboxIndex()
        const found = Scenes.forQuery(index, '?scene=health-loading&viewport=390&scheme=dark')
        assert.strictEqual(found?.scene.id, 'health-loading')
        assert.strictEqual(found?.plugin.plugin, 'health')
        assert.strictEqual(Link.viewport('?scene=health-loading&viewport=390&scheme=dark', '1280'), '390')
        assert.strictEqual(Link.scheme('?scene=health-loading&viewport=390&scheme=dark', 'light'), 'dark')
      }),
    )

    it.effect('a link to a scene that moved opens nothing, so the page says the id is unknown instead of drawing an empty frame', () =>
      Effect.gen(function* () {
        const index = yield* sandboxIndex()
        assert.isUndefined(Scenes.forQuery(index, '?scene=health-gone'))
      }),
    )

    it.effect('falls back to the defaults for a viewport or scheme it does not know, instead of leaving the page unstyled', () =>
      Effect.gen(function* () {
        const index = yield* sandboxIndex()
        assert.strictEqual(Link.viewport('?viewport=9999', '1280'), '1280')
        assert.strictEqual(Link.scheme('?scheme=sepia', 'light'), 'light')
        assert.isAtLeast(listedOf(index).length, 1)
      }),
    )

    it.effect('a phone scene opens at 390 px, a desktop one at 1280', () =>
      Effect.gen(function* () {
        const index = yield* sandboxIndex()
        const scenes = listedOf(index).flatMap(plugin => plugin.scenes)
        const phone = scenes.find(scene => scene.id === 'health-phone')
        const desktop = scenes.find(scene => scene.id === 'health-populated')
        assert.isDefined(phone)
        assert.isDefined(desktop)
        assert.strictEqual(Scenes.viewportOf(phone), '390')
        assert.strictEqual(Scenes.viewportOf(desktop), '1280')
      }),
    )

    it.effect('builds the copyable deep link from the same query the page reads back', () =>
      Effect.gen(function* () {
        const index = yield* sandboxIndex()
        const link = Link.deepLink({ scene: 'health-loading', viewport: '390', scheme: 'dark' })
        assert.strictEqual(link, '/?scene=health-loading&viewport=390&scheme=dark')
        assert.strictEqual(Scenes.forQuery(index, link.replace('/?', '?'))?.scene.id, 'health-loading')
      }),
    )

    it.effect('filters by id, label or plugin, and a query nothing matches empties the list so the page can offer the way back', () =>
      Effect.gen(function* () {
        const listed = listedOf(yield* sandboxIndex())
        // A phone scene is a viewport of a desktop scene, so 'phone' finds one per plugin that draws one. It is a
        // superset: a desktop scene may name a phone in its label (a paired phone's page), which the search matches too.
        const phoneViewports = listed.flatMap(plugin => plugin.scenes.filter(scene => scene.viewport === 'phone').map(scene => scene.id))
        const found = Scenes.search(listed, 'phone').flatMap(plugin => plugin.scenes.map(scene => scene.id))
        for (const id of phoneViewports) assert.include(found, id)
        assert.deepStrictEqual(
          Scenes.search(listed, 'health').flatMap(plugin => plugin.scenes),
          listed.filter(plugin => plugin.plugin === 'health').flatMap(plugin => plugin.scenes),
        )
        assert.deepStrictEqual(Scenes.search(listed, 'nonexistent-scene'), [])
        assert.deepStrictEqual(Scenes.search(listed, '  '), listed)
      }),
    )
  })
})
