import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, expect, it } from '@effect/vitest'
import { createRegistry } from '@notrecode/docklayout'
import { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { PluginUi } from '@notrecode/docklayout/sources'
import { contribute } from '@notrecode/kernel/contribution'
import { OperationDenied } from '@notrecode/kernel/errors'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { encodedOperation, type TransportClient } from '@notrecode/transport/client'
import { Effect, FileSystem, Path, Schema, Stream } from 'effect'
import { renderPluginIslands } from '../../../tooling/plugin-islands/generate.ts'
import { pluginIsland, reportingNotExposed } from '../src/web/shell/plugin-island.ts'
import type { ShellBodyRequirements } from '../src/web/shell/shell-layout.ts'
import hello from './fixtures/plugin-island/hello.ts'
import panels from './fixtures/plugin-island/plugin.ts'

const base = definePlugin({
  id: 'layout',
  version: '1.0.0',
  operations: [uiContributions],
  setup: Effect.succeed([contribute(uiContributions).impl({ name: 'base', strength: 'default', run: () => Effect.succeed([]) })]),
})

const fixtureModule = '@fixture/panels/ui/hello'

const offPluginRead = defineOperation({
  id: 'fixture.offPluginRead',
  kind: 'query',
  description: 'A read of a plugin this server does not load.',
  input: Schema.Struct({}),
  output: Schema.Struct({}),
})

const offPluginFeed = defineOperation({
  id: 'fixture.offPluginFeed',
  kind: 'subscription',
  description: 'A feed of a plugin this server does not load.',
  input: Schema.Struct({}),
  output: Schema.Struct({}),
})

/**
 * The page's connection over a real kernel, refusing an operation the kernel does not serve as the server's exposure does
 * (`ensureExposed`): an unknown operation reads like an unexposed one, `by: 'transport'`.
 */
const servedBy = (kernel: KernelShape): TransportClient => {
  const refused = (operationId: string) =>
    Effect.fail(new OperationDenied({ operationId, by: 'transport', reason: `${operationId} is not exposed by this server`, hint: '' }))
  return {
    participant: { id: 'local', kind: 'human' },
    invoke: (operation, input) => kernel.invoke(operation, input).pipe(Effect.catchTag('ResolutionError', () => refused(operation.id))),
    invokeById: (operation, input) => kernel.invokeEncoded(operation, input).pipe(Effect.catchTag('ResolutionError', () => refused(operation))),
    stream: (operation, input) => kernel.stream(operation, input).pipe(Stream.catchTag('ResolutionError', () => Stream.fromEffect(refused(operation.id)))),
    generations: Stream.empty,
    status: Stream.empty,
    nextAttempt: Stream.empty,
    retryNow: Effect.void,
    protocol: Effect.succeed(2),
    backlog: Effect.succeed({ streams: 0, queued: 0 }),
  }
}

describe('plugin islands', () => {
  it.effect('loads a fixture plugin’s island by panel id only when requested', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([base, panels])
      const entries = yield* kernel.invoke(uiContributions, {})
      const registry = createRegistry<ShellBodyRequirements>()
      let imports = 0
      const loaders = {
        [fixtureModule]: () => {
          imports++
          return import('./fixtures/plugin-island/hello.ts')
        },
      }
      const dispose = PluginUi.registerContributions({
        registry,
        entries,
        invoke: kernel.invoke,
        island: entry => pluginIsland({ entry, loaders, registry }),
      })
      assert.equal(registry.kind('hello')?.title, 'Hello')
      assert.equal(imports, 0)
      const body = yield* Effect.promise(() => registry.load('hello'))
      assert.isDefined(body)
      assert.strictEqual(body?.component, hello.component, 'the island is the body the layout draws')
      assert.equal(yield* Effect.promise(() => registry.load('hello')), body)
      assert.equal(imports, 1)
      assert.equal(yield* Effect.promise(() => registry.load('missing')), undefined)
      dispose()
      assert.isUndefined(registry.kind('hello'))
      assert.isUndefined(registry.loaded('hello'))
    }),
  )

  it('wraps a slot item’s island so a refused read hides it, and leaves a panel’s island as the plugin bundled it', async () => {
    const registry = createRegistry<ShellBodyRequirements>()
    const loaders = { [fixtureModule]: () => import('./fixtures/plugin-island/hello.ts') }
    assert.strictEqual(await pluginIsland({ entry: { id: 'hello', module: fixtureModule }, loaders, registry }), hello)
    const item = await pluginIsland({ entry: { id: 'hello', module: fixtureModule, slot: 'thread.composer.dock' }, loaders, registry })
    assert.notStrictEqual(item.component, hello.component, 'a slot item’s island reads its data through the wrapper')
  })

  it.effect('hides a slot item when its own read is refused, not when a by-id read of a plugin that is off is', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([base])
      let hidden = 0
      const client = reportingNotExposed({ client: servedBy(kernel), onRefused: () => hidden++ })
      // An optional read of another plugin (budgets off): the island answers without it, and its other reads stay.
      const optional = yield* Effect.flip(client.invokeById('budgets.list', {}))
      assert.strictEqual(optional._tag, 'OperationDenied')
      assert.strictEqual(hidden, 0, 'a refused by-id read leaves the item in its slot')
      // The island's own read: nothing to show this person, so the item leaves.
      yield* Effect.flip(client.invoke(offPluginRead, {}))
      assert.strictEqual(hidden, 1, 'a refused read of its own contract hides the item')
    }),
  )

  // The composer's binder follows `presence.changed` by id: with presence off (one person, not sharing) it left the
  // composer, and the draft it keeps for that person's other devices with it.
  it.effect('hides a slot item when its own feed is refused, not when a by-id feed of a plugin that is off is', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([base])
      let hidden = 0
      const client = reportingNotExposed({ client: servedBy(kernel), onRefused: () => hidden++ })
      const optional = yield* client.stream(encodedOperation('presence.changed', 'subscription'), {}).pipe(Stream.runDrain, Effect.flip)
      assert.propertyVal(optional, '_tag', 'OperationDenied')
      assert.strictEqual(hidden, 0, 'a refused by-id feed leaves the item in its slot')
      yield* client.stream(offPluginFeed, {}).pipe(Stream.runDrain, Effect.flip)
      assert.strictEqual(hidden, 1, 'a refused feed of its own contract hides the item')
    }),
  )

  it('names the missing module and how to recover', async () => {
    const registry = createRegistry<ShellBodyRequirements>()
    await expect(pluginIsland({ entry: { id: 'hello', module: fixtureModule }, loaders: {}, registry })).rejects.toThrow(
      /@fixture\/panels\/ui\/hello.*rebuild/i,
    )
  })

  it.effect('collects only literal UI exports, and only the plugins the distribution ships', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* path.fromFileUrl(new URL('../../../', import.meta.url))
      const scratch = yield* fs.makeTempDirectoryScoped()
      const plugin = path.join(scratch, 'plugins/panels')
      yield* fs.makeDirectory(plugin, { recursive: true })
      yield* fs.copyFile(path.join(root, 'apps/web/test/fixtures/plugin-island/package.json'), path.join(plugin, 'package.json'))
      // A plugin is a row only when the distribution ships it, as for every other generated table.
      const distribution = {
        packages: new Set(['@fixture/panels']),
        apps: new Set<string>(),
        profile: {},
        core: [],
        bootstrap: [],
        offline: [],
        surfaces: new Map(),
      }
      const rendered = yield* renderPluginIslands({ root: scratch, distribution })
      assert.include(rendered, `'${fixtureModule}': () => import('${fixtureModule}')`)
      assert.notInclude(rendered, '@fixture/panels/contracts')
      const shipless = yield* renderPluginIslands({ root: scratch, distribution: { ...distribution, packages: new Set() } })
      assert.notInclude(shipless, '@fixture/panels/ui/', 'a plugin the distribution leaves out has no island')
      yield* fs.writeFileString(
        path.join(plugin, 'package.json'),
        JSON.stringify({ name: '@fixture/panels', exports: { './ui': './hello.ts', './ui/*': './*.ts', './ui/unused': null } }),
      )
      const unsupported = yield* renderPluginIslands({ root: scratch, distribution })
      assert.notInclude(unsupported, '@fixture/panels/ui/')
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
