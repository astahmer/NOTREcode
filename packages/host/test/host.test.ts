import { assert, describe, it } from '@effect/vitest'
import { Effect, Layer } from 'effect'
import { Host, type HostShape, layerNode } from '../src/index.ts'
import { nodeHost } from '../src/node.ts'

describe('Host', () => {
  it.effect('defaults to the Node adapter without a layer', () =>
    Effect.gen(function* () {
      const host = yield* Host
      assert.strictEqual(host, nodeHost)
      assert.strictEqual(host.pid, globalThis.process.pid)
      assert.strictEqual(host.execPath, globalThis.process.execPath)
      assert.strictEqual(host.platform, globalThis.process.platform)
      assert.strictEqual(host.script, globalThis.process.argv[1])
      assert.isAbove(yield* host.totalMemory, 0)
      assert.isAbove(yield* nodeHost.totalMemory, 0)
      assert.isAbove(yield* host.freeMemory, 0)
    }),
  )

  it.effect('takes a provided host over the default', () =>
    Effect.gen(function* () {
      const fake: HostShape = { ...nodeHost, pid: 42, platform: 'test' }
      const current = Effect.gen(function* () {
        return yield* Host
      })
      assert.strictEqual((yield* Effect.provide(current, Layer.succeed(Host, fake))).pid, 42)
      assert.strictEqual(yield* Effect.provide(current, layerNode), nodeHost)
    }),
  )

  it.effect('snapshots the environment as a copy', () =>
    Effect.gen(function* () {
      const env = yield* nodeHost.env
      assert.strictEqual(env['PATH'], globalThis.process.env['PATH'])
      assert.notStrictEqual(env, globalThis.process.env)
    }),
  )

  it.effect('measures this process memory', () =>
    Effect.gen(function* () {
      const memory = yield* nodeHost.memory
      assert.isAbove(memory.rss, 0)
      assert.isAbove(memory.heapUsed, 0)
    }),
  )

  it.effect('sees this process alive', () =>
    Effect.gen(function* () {
      assert.isTrue(yield* nodeHost.isAlive(nodeHost.pid))
    }),
  )

  it.effect('lists every interface address, loopback included', () =>
    Effect.gen(function* () {
      const addresses = yield* nodeHost.networkAddresses
      assert.isAbove(addresses.length, 0)
      assert.isTrue(
        addresses.some(address => address.internal && (address.address === '127.0.0.1' || address.address === '::1')),
        'loopback is internal',
      )
      for (const address of addresses) assert.include(['IPv4', 'IPv6'], address.family)
    }),
  )

  it.effect('reports a failed group signal as HostSignalFailed', () =>
    Effect.gen(function* () {
      // Pid 2^22 + 1 is above the default pid limit on Linux and macOS, so no group has it.
      const error = yield* Effect.flip(nodeHost.signalGroup({ pid: 4_194_305, signal: 'SIGTERM' }))
      assert.strictEqual(error._tag, 'HostSignalFailed')
      assert.strictEqual(error.pid, 4_194_305)
      assert.isFalse(yield* nodeHost.isGroupAlive(4_194_305))
    }),
  )
})
