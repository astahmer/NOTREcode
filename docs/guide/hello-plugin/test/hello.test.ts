import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { assertConformance } from '@notrecode/conformance'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { toolsExposed } from '@notrecode/runtime-contracts/exposure'
import { RenderSpec } from '@notrecode/runtime-contracts/exposure-presentation'
import { renderOutput } from '@notrecode/runtime-contracts/render'
import { PluginManifest } from '@notrecode/runtime'
import { Effect, FileSystem, Path, Schema } from 'effect'
import hello from '../src/plugin.ts'

const directory = new URL('../', import.meta.url)

/** `tools.exposed` needs a base implementation; in a runtime the MCP plugin provides it. */
const exposureBase = definePlugin({
  id: 'exposure-base',
  version: '1.0.0',
  operations: [toolsExposed],
  setup: Effect.succeed([contribute(toolsExposed).impl({ name: 'base', run: () => Effect.succeed([]) })]),
})

describe('hello', () => {
  it.effect('passes the conformance suite, sources included', () =>
    Effect.gen(function* () {
      const path = yield* Path.Path
      const report = yield* assertConformance(hello, {
        sources: { directory: path.join(yield* path.fromFileUrl(directory), 'src') },
        smoke: [{ operation: 'hello.greet', input: { name: 'Ada' } }],
      })
      assert.deepStrictEqual(
        report.checks.filter(result => result.status !== 'pass').map(result => result.check),
        ['isolated-grants'],
        'only the isolated run is left to the system test',
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('greets, remembers, forgets, and says what to do when it never met someone', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([exposureBase, hello])
      assert.deepStrictEqual(yield* kernel.invokeEncoded('hello.greet', { name: 'Ada', shout: true }), { text: 'HELLO ADA!' })
      assert.deepStrictEqual(yield* kernel.invokeEncoded('hello.meet', { name: 'Ada' }), { met: ['Ada'] })
      assert.deepStrictEqual(yield* kernel.invokeEncoded('hello.forget', { name: 'Ada', confirm: true }), { met: [] })
      const refused = yield* Effect.flip(kernel.invokeEncoded('hello.forget', { name: 'Bob', confirm: true }))
      assert.include(JSON.stringify(refused), 'notre hello meet Bob')
      const unconfirmed = yield* Effect.flip(kernel.invokeEncoded('hello.forget', { name: 'Ada' }))
      assert.strictEqual(unconfirmed._tag, 'InvalidInput', 'the destructive opt-in has no default')
    }).pipe(Effect.scoped),
  )

  it.effect('its render spec prints what the guide says `notre hello greet Ada` prints', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([exposureBase, hello])
      const exposures = yield* kernel.invoke(toolsExposed, {})
      const greet = exposures.find(entry => entry._tag === 'Tool' && entry.operation === 'hello.greet')
      assert.isDefined(greet)
      if (greet?._tag !== 'Tool' || greet.render === undefined) return assert.fail('hello.greet has no render spec')
      const spec = Schema.decodeUnknownSync(RenderSpec)(greet.render)
      const output = yield* kernel.invokeEncoded('hello.greet', { name: 'Ada' })
      assert.deepStrictEqual(
        renderOutput({ spec, output })?.lines.map(line => line.text),
        ['Hello Ada'],
      )
    }).pipe(Effect.scoped),
  )

  it.effect('its manifest is a valid PluginManifest that serves every operation the plugin defines', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const text = yield* fs.readFileString(path.join(yield* path.fromFileUrl(directory), 'notrecode.plugin.json'))
      const manifest = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(PluginManifest))(text)
      assert.strictEqual(manifest.id, hello.id)
      assert.strictEqual(manifest.version, hello.version)
      const served = manifest.capabilities?.operations ?? []
      for (const operation of hello.operations ?? [])
        assert.isTrue(
          served.some(pattern => pattern === operation.id || (pattern.endsWith('.*') && operation.id.startsWith(pattern.slice(0, -1)))),
          operation.id,
        )
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
