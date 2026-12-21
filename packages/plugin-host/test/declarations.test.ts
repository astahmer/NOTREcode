import { assert, describe, it } from '@effect/vitest'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect, FileSystem, Ref, Schema } from 'effect'
import type { ModuleLoader, PluginDeclarations } from '../src/index.ts'
import { greet } from './fixtures.ts'
import { expectTag, platform, workspace } from './workspace.ts'

/** The data a test loader builds its plugin from: the id it names. */
const decodeNamed = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }))

/**
 * M65: what a plugin file declares beside its plugin (the runtime's notification kinds) follows the plugin set that
 * serves. The host composes the declarations of the next generation before the kernel builds it, so a generation that is
 * refused, or kept without a plugin whose setup failed, must hand the serving set back: otherwise the next build (a
 * config change, a later edit) reads kinds from a file nobody serves.
 */

const recorder = Effect.gen(function* () {
  const composed = yield* Ref.make<ReadonlyArray<ReadonlyArray<unknown>>>([])
  const accepted = yield* Ref.make<ReadonlyArray<{ readonly plugin: string; readonly value: unknown }>>([])

  const declarations: PluginDeclarations = {
    export: 'notificationKinds',
    accept: request =>
      typeof request.value === 'string' && request.value.startsWith('bad')
        ? Effect.fail({ reason: 'not this one' })
        : Effect.as(
            Ref.update(accepted, all => [...all, { plugin: request.plugin, value: request.value }]),
            request.value,
          ),
    compose: declared => Ref.update(composed, calls => [...calls, declared]),
  }
  const last = Effect.map(Ref.get(composed), calls => calls.at(-1))
  return { declarations, last, accepted: Ref.get(accepted) }
})

describe.concurrent('plugin host declarations', () => {
  it.live('the declarations composed are always those of the plugins serving', () =>
    Effect.gen(function* () {
      const ws = yield* workspace
      const { declarations, last } = yield* recorder
      yield* ws.write('installation', 'greeter.plugin.ts', { greeting: 'hi', declares: 'hi' })
      const { kernel, host } = yield* ws.boot({ declarations })
      yield* expectTag(yield* host.reload, 'Reloaded')
      assert.deepStrictEqual(yield* last, ['hi'])

      // Its setup fails: the kernel serves a generation without it, the host serves the previous set again.
      yield* ws.write('installation', 'greeter.plugin.ts', { greeting: 'setup', setupFails: true, declares: 'setup' })
      assert.include((yield* expectTag(yield* host.reload, 'Kept')).reason, 'setup failed')
      assert.deepStrictEqual(yield* last, ['hi'], 'the previous declarations again, not those of the refused file')
      assert.strictEqual(yield* kernel.invoke(greet, { name: 'a' }), 'hi a')

      // A declaration the host refuses fails that file's load, with the reason.
      yield* ws.write('installation', 'greeter.plugin.ts', { greeting: 'refused', declares: 'bad kinds' })
      assert.include((yield* expectTag(yield* host.reload, 'Kept')).reason, 'notificationKinds: not this one')
      assert.deepStrictEqual(yield* last, ['hi'])

      // A file without the export declares nothing, and removing the file takes its declaration away.
      yield* ws.write('installation', 'greeter.plugin.ts', { greeting: 'hi', declares: 'hi' })
      yield* ws.write('project', 'born.plugin.ts', { id: 'born', born: true })
      yield* expectTag(yield* host.reload, 'Reloaded')
      assert.deepStrictEqual(yield* last, ['hi'])
      yield* ws.remove('installation', 'greeter.plugin.ts')
      yield* expectTag(yield* host.reload, 'Reloaded')
      assert.deepStrictEqual(yield* last, [])
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  /**
   * M69 (D165): an installed plugin that runs isolated, or in another language, is a shim holding data, and its kinds
   * come from its manifest as data the plugin manager writes beside that data. The host reads that export too, for the id
   * the data names, so a plugin whose code never runs in this process still declares the kinds it produces.
   */
  it.live('a plugin a loader builds from data declares what its file exports, under the id it names', () =>
    Effect.gen(function* () {
      const ws = yield* workspace
      const fs = yield* FileSystem.FileSystem
      const { declarations, last, accepted } = yield* recorder
      const loader: ModuleLoader = {
        export: 'polyglot',
        load: request => Effect.succeed(definePlugin({ id: decodeNamed(request.value).id, version: '1.0.0', setup: Effect.succeed([]) })),
      }
      const kinds = [{ id: 'chime.rang', title: 'The chime rang', severity: 'blocking' }]
      yield* fs.writeFileString(
        ws.fileOf('installation', 'chime.plugin.ts'),
        `export const polyglot = { id: 'chime' }\nexport const notificationKinds = ${JSON.stringify(kinds)}\n`,
      )
      const { host } = yield* ws.boot({ declarations, loaders: [loader] })
      yield* expectTag(yield* host.reload, 'Reloaded')
      assert.deepStrictEqual(yield* last, [kinds])
      assert.deepStrictEqual(yield* accepted, [{ plugin: 'chime', value: kinds }], 'accepted for the plugin the data names')

      // A refused declaration refuses that plugin, as for a plugin written in TypeScript.
      yield* fs.writeFileString(
        ws.fileOf('installation', 'chime.plugin.ts'),
        `export const polyglot = { id: 'chime' }\nexport const notificationKinds = 'bad'\n`,
      )
      assert.include((yield* expectTag(yield* host.reload, 'Kept')).reason, 'notificationKinds: not this one')

      // Unloaded, it declares nothing any more.
      yield* ws.remove('installation', 'chime.plugin.ts')
      yield* expectTag(yield* host.reload, 'Reloaded')
      assert.deepStrictEqual(yield* last, [])
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('an isolated plugin declares what its shim exports, under its own id, before its child runs', () =>
    Effect.gen(function* () {
      const ws = yield* workspace
      const fs = yield* FileSystem.FileSystem
      const { declarations, accepted } = yield* recorder
      const kinds = [{ id: 'sealed.ready', title: 'The sealed job is ready', severity: 'ready' }]
      const isolated = {
        id: 'sealed',
        version: '1.0.0',
        root: '.',
        entry: 'missing-entry.mjs',
        grant: { read: [], write: [], childProcess: false, net: false, secrets: [], operations: [] },
      }
      yield* fs.writeFileString(
        ws.fileOf('installation', 'sealed.plugin.ts'),
        `export const isolated = ${JSON.stringify(isolated)}\nexport const notificationKinds = ${JSON.stringify(kinds)}\n`,
      )
      const { host } = yield* ws.boot({ declarations, isolation: { readyTimeout: '3 seconds', network: { allowUnenforced: true } } })
      yield* host.reload
      assert.deepStrictEqual(yield* accepted, [{ plugin: 'sealed', value: kinds }])
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )
})
