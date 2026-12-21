import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, layer } from '@effect/vitest'
import { dshCompatPlugin, dshImport, type DshReport } from '@notrecode/dsh-compat'
import { layerNode } from '@notrecode/host'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { type LanguagePluginSpec, makeLanguageHost } from '@notrecode/language-host'
import { toolsExposed } from '@notrecode/runtime-contracts/exposure'
import { eventsPublish, eventsWatch, HarnessEvent } from '@notrecode/mcp/contracts/events'
import { Context, Effect, FileSystem, Layer, Path, Queue, Schema, Stream } from 'effect'
import { makeEventHub } from '../../mcp/src/events.ts'
import { manifest as emitterManifest } from './fixtures/emitter.ts'

/**
 * DC4 (plans/17-verification-debt.md): an event a DSH plugin emits during a call reaches `events.watch`. The fixture
 * (`test/fixtures/emitter.ts`) is a Cordis plugin whose one tool emits one non-internal event; the test packages it the
 * way a DSH package is packaged, imports it with `operation:events.publish`, and starts it from its generated
 * directory, exactly as `plugins.install` would.
 */

/** The real dshfiles checkout, read-only: it holds the Cordis the fixture runs on. Without it the suite is skipped. */
const dshfiles = `${globalThis.process.env.HOME ?? ''}/dev/dshfiles/plugins/@dshfiles`
/** The fixture's copy of real Cordis, taken from the plugin that carries it rather than as a dependency of notrecode. */
const cordis = `${dshfiles}/policies/node_modules/@deepseek-ai/cordis`
/** The fixture's module: copied into a package of its own, with the manifest it ships. */
const fixtureModule = `${import.meta.dirname}/fixtures/emitter.ts`
const platform = Layer.mergeAll(NodeServices.layer, layerNode)

const exists = (path: string) =>
  Effect.flatMap(FileSystem.FileSystem, fs => fs.exists(path)).pipe(
    Effect.orElseSucceed(() => false),
    Effect.provide(platform),
  )
const hasFixtureRuntime = (await exists(cordis)) && (await exists(`${dshfiles}/policies/dist/index.js`))

/**
 * The event seam `events.watch` subscribers read: the mcp plugin's own hub (`plugins/mcp/src/events.ts`) behind the same
 * two operation contracts mcp contributes. Wired here instead of loading `mcpPlugin`, which needs the runtime's
 * `Secrets` layer (`@notrecode/runtime-contracts`), a dependency this test package does not carry. `tools.exposed` is the
 * third operation the seam needs: an imported plugin marks its own tools through it.
 */
const hub = makeEventHub({ retain: 16 })
const eventHub = definePlugin({
  id: 'events-hub',
  version: '1.0.0',
  operations: [toolsExposed, eventsWatch, eventsPublish],
  setup: Effect.succeed([
    contribute(toolsExposed).impl({ name: 'none', strength: 'default', run: () => Effect.succeed([]) }),
    contribute(eventsWatch).impl({ name: 'hub', run: hub.watch }),
    contribute(eventsPublish).impl({ name: 'hub', run: hub.publish }),
  ]),
})

const Manifest = Schema.Struct({
  id: Schema.String,
  version: Schema.String,
  kind: Schema.Literal('stdio'),
  entry: Schema.String,
  command: Schema.Array(Schema.String),
  capabilities: Schema.Struct({
    operations: Schema.Array(Schema.String),
    access: Schema.optionalKey(Schema.Struct({ operations: Schema.Array(Schema.String) })),
  }),
})

const noGrant = { read: [], write: [], childProcess: false, net: false, secrets: [], operations: [] }

class Served extends Context.Service<
  Served,
  {
    readonly kernel: KernelShape
    readonly operation: string
    readonly report: DshReport
    readonly manifest: typeof Manifest.Type
  }
>()('dsh-compat/test/Served') {}

/**
 * One home, one import, one kernel: the compat kernel writes the generated plugin directory from the fixture package and
 * `dsh.import` is a dry run, so nothing needs `plugins.install`; a second kernel starts that directory through the
 * language host with the grant its manifest asks for, beside the event hub its subscriber watches.
 */
const served = Layer.effect(
  Served,
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const home = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-dsh-events-home-' }))
    // A DSH package is a directory with package.json and its module; beside it sits its own copy of Cordis.
    const pkg = path.join(home, 'fixtures', 'emitter')
    yield* fs.makeDirectory(pkg, { recursive: true })
    yield* fs.writeFileString(path.join(pkg, 'package.json'), `${JSON.stringify(emitterManifest, null, 2)}\n`)
    yield* fs.copyFile(fixtureModule, path.join(pkg, 'index.ts'))
    const modules = path.join(pkg, 'node_modules', '@deepseek-ai')
    yield* fs.makeDirectory(modules, { recursive: true })
    yield* fs.symlink(yield* fs.realPath(cordis), path.join(modules, 'cordis'))
    const compat = yield* makeKernel([dshCompatPlugin({ home, pluginsRoot: dshfiles })])
    const imported = yield* compat.invoke(dshImport, { path: pkg, grant: ['operation:events.publish'], dryRun: true })
    assert.strictEqual(imported.installed, null, 'a dry run installs nothing')
    const generated = path.join(home, 'dsh-compat', imported.report.pluginId)
    const manifest = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Manifest))(yield* fs.readFileString(path.join(generated, 'notrecode.plugin.json')))
    const spec = {
      id: manifest.id,
      version: manifest.version,
      kind: manifest.kind,
      root: generated,
      entry: manifest.command,
      grant: { ...noGrant, operations: manifest.capabilities.access?.operations ?? [] },
    } satisfies LanguagePluginSpec
    const languages = yield* makeLanguageHost()
    const kernel = yield* makeKernel([eventHub, languages.plugin(spec)])
    const operations = yield* kernel.operations

    const served = operations.filter(each => each.id.startsWith(`${manifest.id}.`))
    assert.strictEqual(served.length, 1, `the fixture package serves one operation, not ${served.map(each => each.id).join(', ')}`)
    return { kernel, operation: served[0]!.id, report: imported.report, manifest }
  }),
).pipe(Layer.provideMerge(platform))

describe.skipIf(!hasFixtureRuntime)('dsh-compat: a DSH plugin event reaches events.watch', () => {
  // One confined Node child (real Cordis) for the compat inspect plus one for the imported plugin: about 2 s on an idle
  // machine, several under load.
  layer(served, { timeout: '120 seconds' })(it => {
    it.effect('the emitted event arrives at a subscriber, from the granted events.publish', () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { kernel, operation, report, manifest } = yield* Served
          // The import granted the forwarding path (a describe pass runs no tool, so the row is the generic one) and the
          // generated manifest carries the grant to plugins.install.
          assert.strictEqual(report.state, 'active')
          assert.deepStrictEqual(
            report.mapped.filter(row => row.kind === 'event'),
            [{ kind: 'event', from: 'ctx.emit during a call', to: 'events.publish (source dsh/<package>)' }],
          )
          assert.deepStrictEqual(manifest.capabilities.access, { operations: ['events.publish'] })

          // The subscriber subscribes before the call; `after: 0` replays what the retained ring already holds, so the
          // watch never depends on which side of the publish it starts.
          const received = yield* Queue.unbounded<HarnessEvent>()
          yield* kernel.streamEncoded('events.watch', { sources: ['dsh/@fixture/emitter'], after: 0 }).pipe(
            Stream.mapEffect(event => Schema.decodeUnknownEffect(HarnessEvent)(event)),
            Stream.runForEach(event => Queue.offer(received, event)),
            Effect.forkScoped,
          )

          const output = yield* kernel.invokeEncoded(operation, { note: 'a note from a DSH plugin' })
          assert.deepStrictEqual(output, { emitted: 'a note from a DSH plugin' })
          const event = yield* Queue.take(received)
          assert.strictEqual(event.source, 'dsh/@fixture/emitter')
          assert.strictEqual(event.type, 'fixture/note')
          assert.strictEqual(event.subject, null)
          assert.deepStrictEqual(event.data, [{ note: 'a note from a DSH plugin' }])
        }),
      ),
    )
  })
})
