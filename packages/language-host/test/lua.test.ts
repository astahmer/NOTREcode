import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { demo, exampleSpec, noGrant, outcomeOf, platform, serve, tagOf } from './harness.ts'
import { makeLanguageHost } from '../src/index.ts'
import { makeKernel } from '@notrecode/kernel/kernel'

const tags = (grant = noGrant) => exampleSpec({ id: 'lua-tags', version: '1.0.0', kind: 'lua', directory: 'lua', entry: ['tags.lua'], grant })

/** A throwaway script beside the examples, so a test can probe the VM's sandbox. */
const scripted = (body: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-lua-' })
    yield* fs.writeFileString(path.join(root, 'probe.lua'), body)

    return { id: 'probe', version: '1.0.0', kind: 'lua' as const, root, entry: ['probe.lua'], grant: noGrant }
  })

const probeScript = (run: string) => `
return {
  protocol = 1,
  plugin = { id = 'probe', version = '1.0.0' },
  operations = { { id = 'probe.run', kind = 'query', description = 'Runs the probe.', input = { type = 'object', properties = {} }, output = { type = 'string' }, expose = { internal = 'a test probe' } } },
  contributions = { { name = 'run', operation = 'probe.run', phase = 'impl', run = function() ${run} end } },
}`

describe('Lua plugins (wasmoon)', () => {
  it.effect('a Lua script defines typed operations: valid calls run in Lua, invalid input never reaches it', () =>
    Effect.gen(function* () {
      const { kernel } = yield* serve(yield* tags())
      const normalized = yield* kernel.invokeEncoded('tags.normalize', { tags: [' Beta', 'alpha', 'BETA ', ''] })
      assert.deepStrictEqual(normalized, { tags: ['alpha', 'beta'] })
      // An empty Lua table reaches the host as {}; the contract wants a list, and the repair reads it as one.
      assert.deepStrictEqual(yield* kernel.invokeEncoded('tags.normalize', { tags: ['  '] }), { tags: [] })
      const invalid = outcomeOf(yield* Effect.exit(kernel.invokeEncoded('tags.normalize', { tags: 'not a list' })))
      assert.strictEqual(tagOf(invalid), 'InvalidInput')
      const operation = yield* kernel.operation('tags.normalize')
      assert.strictEqual(operation.description, 'Lower-cases, trims, de-duplicates and sorts tags. Implemented in Lua.')
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.effect('kernel callbacks run only for granted operations; a refusal carries the hint naming the grant', () =>
    Effect.gen(function* () {
      const granted = yield* serve(yield* tags({ ...noGrant, operations: ['demo.*'] }))
      assert.deepStrictEqual(yield* granted.kernel.invokeEncoded('tags.owner', {}), { owner: 'owner:Ada' })
      const refused = yield* serve(yield* tags())
      const outcome = outcomeOf(yield* Effect.exit(refused.kernel.invokeEncoded('tags.owner', {})))
      assert.strictEqual(outcome._tag, 'Failure')
      assert.strictEqual(tagOf(outcome), 'OperationDenied', JSON.stringify(outcome))
      assert.include(outcome._tag === 'Failure' ? outcome.hint : '', '--grant operation:demo.name')
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.effect('the VM has no io, os, require or dofile', () =>
    Effect.gen(function* () {
      const spec = yield* scripted(probeScript(`return tostring(io) .. ' ' .. tostring(os) .. ' ' .. tostring(require) .. ' ' .. tostring(dofile)`))
      const { kernel } = yield* serve(spec)
      assert.strictEqual(yield* kernel.invokeEncoded('probe.run', {}), 'nil nil nil nil')
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.effect('a handler that never returns is stopped by the call timeout, and the plugin keeps serving', () =>
    Effect.gen(function* () {
      const spec = yield* scripted(probeScript(`if _G.spun then return 'served' end _G.spun = true while true do end`))
      const { kernel } = yield* serve(spec, { callTimeout: '100 millis' })
      const spun = outcomeOf(yield* Effect.exit(kernel.invokeEncoded('probe.run', {})))
      assert.strictEqual(spun._tag, 'Defect')
      assert.include(spun._tag === 'Defect' ? spun.message : '', 'timeout')
      assert.strictEqual(yield* kernel.invokeEncoded('probe.run', {}), 'served')
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.effect('a script that fails to load leaves the plugin out with its reason; the kernel keeps serving', () =>
    Effect.gen(function* () {
      const host = yield* makeLanguageHost()
      const spec = yield* scripted('return { protocol = 2 }')
      const kernel = yield* makeKernel([demo, host.plugin(spec)])
      const generation = yield* kernel.generation
      assert.isTrue(generation.diagnostics.some(line => line.startsWith('plugin probe failed to set up') && line.includes('hello is invalid')))
      assert.strictEqual(yield* kernel.invokeEncoded('demo.name', {}), 'Ada')
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.effect('starts beside browser globals another Node test left behind', () => {
    const names = ['window', 'document', 'location'] as const
    const saved = new Map(names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const))
    const present = (name: (typeof names)[number]) =>
      name === 'window' ? { document: { baseURI: 'http://localhost:3000/' } } : { href: 'http://localhost:3000/', baseURI: 'http://localhost:3000/' }
    for (const name of names) Object.defineProperty(globalThis, name, { configurable: true, writable: true, value: present(name) })
    const restore = () => {
      for (const [name, descriptor] of saved) {
        if (descriptor === undefined) Reflect.deleteProperty(globalThis, name)
        else Object.defineProperty(globalThis, name, descriptor)
      }
    }

    return Effect.gen(function* () {
      const { kernel, generation } = yield* serve(yield* tags())
      assert.deepStrictEqual(generation.diagnostics, [], `the Lua plugin did not start: ${generation.diagnostics.join('; ')}`)
      assert.deepStrictEqual(yield* kernel.invokeEncoded('tags.normalize', { tags: [' B', 'a'] }), { tags: ['a', 'b'] })
    }).pipe(Effect.scoped, Effect.provide(platform), Effect.ensuring(Effect.sync(restore)))
  })
})
