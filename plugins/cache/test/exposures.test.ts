import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { toolsExposed, type ToolExposure } from '@notrecode/runtime-contracts/exposure'
import { kebab } from '@notrecode/runtime-contracts/kebab'
import type { RenderSpec } from '@notrecode/runtime-contracts/exposure-presentation'
import { renderOutput } from '@notrecode/runtime-contracts/render'
import { Effect, Layer } from 'effect'
import { type CacheEntry, type CacheStats, cacheGet, cachePut, cacheStats } from '../src/contracts.ts'
import { cachePlugin } from '../src/index.ts'
import { database } from './harness.ts'

/**
 * A base implementation of `tools.exposed`, so the entries the cache plugin marks are read without the MCP plugin: what
 * the runtime's `cache` built-in contributes around the plugin is that the seam exists and the plugin loads.
 */
const exposureBase = definePlugin({
  id: 'cache-exposure-base',
  version: '1.0.0',
  operations: [toolsExposed],
  setup: Effect.succeed([contribute(toolsExposed).impl({ name: 'base', strength: 'default', run: () => Effect.succeed([]) })]),
})

/**
 * A kernel built per test. The database layer is built once and handed over as a context: `Effect.provide` of the layer
 * value builds it per plugin setup fiber instead, and the second setup then writes to a closed connection.
 */
const boot = Effect.gen(function* () {
  const services = yield* Layer.build(database)
  return yield* makeKernel([exposureBase, cachePlugin()]).pipe(Effect.provideContext(services))
})

const tools = (kernel: KernelShape) =>
  kernel.invoke(toolsExposed, {}).pipe(Effect.map(exposed => exposed.filter((entry): entry is ToolExposure => entry._tag === 'Tool')))

/** The `notre` spelling the exposure declares, which is what `exposedPlan` turns into a generated command. */
const spellingOf = (entry: ToolExposure) => (entry.cli?.path ?? entry.operation.split('.').map(kebab)).join(' ')

const exposureFor = (exposed: ReadonlyArray<ToolExposure>, operation: string) => {
  const found = exposed.find(entry => entry.operation === operation)
  return found ?? assert.fail(`${operation} reaches no channel`)
}

const specOf = (exposed: ReadonlyArray<ToolExposure>, operation: string) => exposureFor(exposed, operation).render ?? assert.fail(`${operation} has no render`)

/** What `notre cache get` prints (an entry, or null for a miss) and what `notre cache stats` prints. */
const textOf = (spec: RenderSpec, output: CacheEntry | CacheStats | null) =>
  renderOutput({ spec, output })
    ?.lines.map(line => line.text)
    .join('\n') ?? ''

describe('the cache operations as every channel sees them', () => {
  it.effect('offers get, put, delete, stats and enroll as `notre cache …`, and calls delete destructive', () =>
    Effect.gen(function* () {
      const exposed = yield* tools(yield* boot)
      assert.deepStrictEqual(
        exposed.map(entry => entry.operation),
        ['cache.get', 'cache.put', 'cache.delete', 'cache.stats', 'cache.enroll'],
        'the five operations the plugin declares are the five it exposes',
      )
      assert.deepStrictEqual(
        exposed.map(spellingOf),
        ['cache get', 'cache put', 'cache delete', 'cache stats', 'cache enroll'],
        'a generated command is spelled from the id alone, so `notre cache stats` is the command a person types',
      )
      // A spelling that drifted from the id would make a plan or a log name a command that does not exist.
      for (const entry of exposed) assert.strictEqual(spellingOf(entry), entry.operation.split('.').map(kebab).join(' '))
      assert.isTrue(exposureFor(exposed, 'cache.delete').destructive, 'forgetting a verdict is destructive: a terminal asks first and a script needs --yes')
      for (const entry of exposed) assert.isDefined(entry.render, `${entry.operation} renders its answer instead of printing JSON`)
    }).pipe(Effect.scoped),
  )

  it.effect('renders what each command prints: a hit, and the store’s bounds', () =>
    Effect.gen(function* () {
      const kernel = yield* boot
      const exposed = yield* tools(kernel)
      const key = 'a'.repeat(64)
      yield* kernel.invoke(cachePut, { key, body: '{"ok":true}' })

      const hit = textOf(specOf(exposed, 'cache.get'), yield* kernel.invoke(cacheGet, { key }))
      assert.include(hit, key, 'the entry’s key is printed in full: it is the argument of every other cache command')
      assert.include(hit, '{"ok":true}', 'the body is printed as stored, never re-encoded')

      const stats = textOf(specOf(exposed, 'cache.stats'), yield* kernel.invoke(cacheStats, {}))
      assert.include(stats, '1 entries')
      assert.include(stats, key, 'stats names the newest key, so a person can follow it with `notre cache get`')
      assert.include(stats, '20000', 'the eviction bound is printed: it says what a full cache drops next')
    }).pipe(Effect.scoped),
  )

  it.effect('renders a miss as a hint, not an empty answer', () =>
    Effect.gen(function* () {
      const exposed = yield* tools(yield* boot)
      const text = textOf(specOf(exposed, 'cache.get'), null)
      assert.include(text, 'no entry', 'a miss says so')
      assert.include(text, 'notre cache put', 'and names the command that stores one')
    }).pipe(Effect.scoped),
  )
})
