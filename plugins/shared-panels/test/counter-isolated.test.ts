import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { human } from '@notrecode/kernel-test/invocation'
import { local } from '@notrecode/runtime'
import { registerPluginApiModules } from '@notrecode/runtime/plugin-api-registry'
import { sharedPanelsCheck, sharedPanelsKinds } from '@notrecode/runtime-contracts/shared-panels'
import { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { ConfigProvider, Effect, FileSystem, Layer, Path, Schema } from 'effect'

registerPluginApiModules(() => import('@notrecode/runtime/plugin-api-modules').then(modules => modules.pluginApiModules))

const Manifest = Schema.fromJsonString(
  Schema.Struct({
    id: Schema.String,
    version: Schema.String,
    entry: Schema.String,
    capabilities: Schema.Struct({ operations: Schema.Array(Schema.String) }),
  }),
)

describe('a counter installed from its own folder', () => {
  it.live(
    'isolated, as an installed plugin is by default, it shares its panel and refuses a text',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const folder = path.join(import.meta.dirname, 'counter')
        const { id, version, entry, capabilities } = yield* Schema.decodeUnknownEffect(Manifest)(
          yield* fs.readFileString(path.join(folder, 'notrecode.plugin.json')),
        )
        const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-counter-' })
        const home = path.join(scratch, 'home')
        const project = path.join(scratch, 'project')
        const installed = path.join(home, 'plugins', id)
        yield* fs.makeDirectory(installed, { recursive: true })
        yield* fs.makeDirectory(project)
        yield* fs.copy(folder, path.join(installed, 'content'))
        // What the plugin manager writes for an install; `net` only so the child starts where no network sandbox runs.
        const grant = { read: [], write: [], childProcess: false, net: true, secrets: [], operations: capabilities.operations }
        yield* fs.writeFileString(
          path.join(installed, `${id}.plugin.ts`),
          `export const isolated = ${JSON.stringify({ id, version, root: './content', entry, grant })}\n`,
        )
        yield* fs.writeFileString(path.join(home, 'config.json'), JSON.stringify({ plugins: { installed: { [id]: { enabled: true } } } }))

        yield* Effect.gen(function* () {
          const kernel = yield* Kernel
          assert.include(
            (yield* kernel.generation).plugins.map(plugin => plugin.id),
            'counter',
            'the plugin loads',
          )
          const kinds = yield* kernel.invoke(sharedPanelsKinds, {})
          assert.deepStrictEqual(
            kinds.filter(each => each.plugin === 'counter').map(each => each.kind),
            ['counter'],
          )
          // One entry the page cannot read would keep the whole page from starting.
          const panels = (yield* kernel.invoke(uiContributions, { evaluated: false })).filter(entry => entry._tag === 'PanelKind')
          assert.include(
            panels.map(panel => panel.id),
            'counter',
          )
          const check = (value: Schema.Json) =>
            kernel.invoke(sharedPanelsCheck, { thread: 't1', kind: 'counter', id: 'seats', changes: [{ key: 'count', value }] })
          const badOf = (
            result:
              | { readonly _tag: 'Unknown' }
              | { readonly _tag: 'Panel'; readonly panel: string; readonly closed: string | null; readonly bad: ReadonlyArray<string> },
          ) => (result._tag === 'Panel' ? result.bad : assert.fail('the kind has an owner'))
          assert.deepStrictEqual(badOf(yield* check(3)), [])
          assert.deepStrictEqual(badOf(yield* check('three')), ['count'])
        }).pipe(
          withInvocation(human('local')),
          Effect.provide(
            local({ pluginLoad: 'once', onlyBuiltins: ['threads', 'runs', 'members', 'shared-panels'], project }).pipe(
              Layer.provideMerge(
                Layer.mergeAll(
                  NodeServices.layer,
                  ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: home, NOTRECODE_PROJECT: project, NOTRECODE_SHARED_SERVER: 'off' } })),
                ),
              ),
            ),
          ),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // A whole runtime and the plugin's own process.
    90_000,
  )
})
