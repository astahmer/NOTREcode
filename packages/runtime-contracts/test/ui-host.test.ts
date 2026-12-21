import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect, Exit, FileSystem, Path, Schema } from 'effect'
import { contributeUi, uiModule, uiOperations } from '../src/ui.ts'
import { uiContributions } from '../src/ui-contribution.ts'
import { uiHostPlugin } from '../src/ui-host.ts'

describe('ui host', () => {
  it.effect('loads a plugin that declares UI without the UI host: its UI contribution is skipped', () =>
    Effect.gen(function* () {
      const graphPing = defineOperation({
        id: 'graph.ping',
        kind: 'query',
        description: 'Test-only query: proves a plugin that declares UI still loads and serves its own operations when the UI host is off.',
        input: Schema.Struct({}),
        output: Schema.Struct({ ok: Schema.Boolean }),
      })
      const graph = definePlugin({
        id: 'graph',
        version: '1.0.0',
        operations: [graphPing],
        setup: Effect.succeed([
          contribute(graphPing).impl({ name: 'ping', run: () => Effect.succeed({ ok: true }) }),
          contributeUi({
            plugin: 'graph',
            entries: [{ _tag: 'PanelKind', plugin: 'graph', id: 'graph.view', title: 'Graph', source: { _tag: 'Module', path: 'ui/graph.js' } }],
          }),
        ]),
      })
      const kernel = yield* makeKernel([graph])
      assert.deepStrictEqual(yield* kernel.invoke(graphPing, {}), { ok: true })
      assert.deepStrictEqual(
        (yield* kernel.generation).plugins.map(plugin => plugin.id),
        ['graph'],
        'the plugin is loaded, not excluded',
      )
      assert.isTrue(
        Exit.isFailure(yield* Effect.exit(kernel.operation('ui.contributions'))),
        'ui.contributions is not registered, so nothing claims the declaration',
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('lists the UI plugins contribute, filtered by slot', () =>
    Effect.gen(function* () {
      const graph = definePlugin({
        id: 'graph',
        version: '1.0.0',
        setup: Effect.succeed([
          contributeUi({
            plugin: 'graph',
            entries: [
              { _tag: 'PanelKind', plugin: 'graph', id: 'graph.view', title: 'Graph', source: { _tag: 'Module', path: 'ui/graph.js' } },
              {
                _tag: 'SlotItem',
                plugin: 'graph',
                slot: 'statusbar.items',
                id: 'graph.status',
                after: ['clock'],
                source: { _tag: 'Frame', path: 'ui/status.html' },
              },
            ],
          }),
        ]),
      })
      const kernel = yield* makeKernel([uiHostPlugin(), graph])
      assert.deepStrictEqual(
        (yield* kernel.invoke(uiContributions, {})).map(entry => entry.id),
        ['graph.view', 'graph.status'],
      )
      assert.deepStrictEqual(
        (yield* kernel.invoke(uiContributions, { slot: 'statusbar.items' })).map(entry => entry.id),
        ['graph.status'],
      )
      assert.deepStrictEqual(yield* kernel.invoke(uiContributions, { slot: 'sidebar.sections' }), [])
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('lists the operation ids the current generation serves, what a guest page reads instead of plugins.list', () =>
    Effect.gen(function* () {
      const graphPing = defineOperation({
        id: 'graph.ping',
        kind: 'query',
        description: 'Test-only query: proves the served operation list names what a plugin registers.',
        input: Schema.Struct({}),
        output: Schema.Struct({ ok: Schema.Boolean }),
      })
      const graph = definePlugin({
        id: 'graph',
        version: '1.0.0',
        operations: [graphPing],
        setup: Effect.succeed([contribute(graphPing).impl({ name: 'ping', run: () => Effect.succeed({ ok: true }) })]),
      })
      const kernel = yield* makeKernel([uiHostPlugin(), graph])
      const listed = yield* kernel.invoke(uiOperations, {})
      assert.include(listed.operations, 'graph.ping')
      assert.include(listed.operations, 'ui.operations')
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect("serves a plugin's ui/ files with their hash and refuses paths outside it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped()
      yield* fs.makeDirectory(path.join(root, 'ui', 'parts'), { recursive: true })
      yield* fs.writeFileString(path.join(root, 'ui', 'parts', 'panel.js'), 'export const body = 1\n')
      yield* fs.writeFileString(path.join(root, 'secret.txt'), 'nope')
      yield* fs.symlink(path.join(root, 'secret.txt'), path.join(root, 'ui', 'leak.js'))
      const kernel = yield* makeKernel([uiHostPlugin({ folders: { graph: path.join(root, 'ui') } })])
      const served = yield* kernel.invoke(uiModule, { plugin: 'graph', path: 'ui/parts/panel.js' })
      assert.strictEqual(served.source, 'export const body = 1\n')
      assert.strictEqual(served.contentType, 'text/javascript')
      assert.match(served.sha256, /^[0-9a-f]{64}$/)
      for (const [plugin, file] of [
        ['graph', 'ui/../secret.txt'],
        ['graph', 'secret.txt'],
        ['graph', 'ui/leak.js'],
        ['graph', 'ui/missing.js'],
        ['other', 'ui/parts/panel.js'],
      ] as const) {
        const error = yield* Effect.flip(kernel.invoke(uiModule, { plugin, path: file }))
        assert.strictEqual(error._tag, 'UiModuleUnavailable', `${plugin}:${file}`)
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
