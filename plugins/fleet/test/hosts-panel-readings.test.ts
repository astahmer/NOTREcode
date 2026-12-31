import { assert, describe, it } from '@effect/vitest'
import { KernelClient } from '@notrecode/web-plugin/client'
import { ResolutionError } from '@notrecode/kernel/errors'
import { Effect, Schema, Stream } from 'effect'
import { LoadReadings } from '../src/ui/hosts-panel.ts'

/**
 * What an open Fleet panel asks for every five seconds. Every machine's meters come from the status bar's light reading:
 * `machine.metrics` lists every process of the machine, seconds of waiting on a busy one, and the panel draws none of them.
 */

const reading = (name: string) => ({
  host: { name, platform: 'darwin' as const, cores: 12 },
  cpuPercent: 38,
  load: { one: 4, five: 4, fifteen: 4 },
  memory: { totalBytes: 36, usedBytes: 22 },
  disk: { path: '/home', totalBytes: 994, availableBytes: 310 },
})

const missing = (operationId: string) =>
  new ResolutionError({ operationId, kind: 'MissingImpl', involved: [], message: `${operationId} has no implementation`, hint: 'Turn host-monitor on.' })

/** The panel's read over a page connection that answers both readings and records each call. */
const readWith = (options: { readonly status: boolean }) =>
  Effect.gen(function* () {
    const calls: Array<{ readonly operation: string; readonly input: unknown }> = []
    const client = KernelClient.of({
      participant: { id: 'local', kind: 'human' },
      invoke: () => Effect.die('unused'),
      invokeById: () => Effect.die('unused'),
      stream: (operation, input) =>
        Stream.suspend(() => {
          calls.push({ operation: operation.id, input })
          const { worker } = Schema.decodeUnknownSync(Schema.Struct({ worker: Schema.optionalKey(Schema.String) }))(input)
          if (!options.status && worker === undefined) return Stream.fail(missing(operation.id))
          // Stays open after its first reading, as the live feed does: the read must not wait for its end.
          return Stream.concat(Stream.fromEffect(Effect.orDie(Schema.decodeUnknownEffect(operation.output)(reading(worker ?? 'here')))), Stream.never)
        }),
      generations: Stream.empty,
      status: Stream.empty,
      nextAttempt: Stream.empty,
      retryNow: Effect.void,
      protocol: Effect.succeed(2),
      backlog: Effect.succeed({ streams: 0, queued: 0 }),
    })
    const message = yield* LoadReadings.read(client, ['linux-tower'])

    return { message, calls }
  })

describe('fleet: what the open Fleet panel reads', () => {
  it.effect('every machine by its light reading, none by the one that lists its processes', () =>
    Effect.gen(function* () {
      const { message, calls } = yield* readWith({ status: true })
      assert.sameDeepMembers(calls, [
        { operation: 'machine.status', input: {} },
        { operation: 'machine.status', input: { worker: 'linux-tower' } },
      ])
      if (message._tag !== 'Read') return assert.fail(`the panel got ${message._tag}`)
      assert.strictEqual(message.local?.host.name, 'here')
      assert.deepStrictEqual(Object.keys(message.readings), ['linux-tower'])
    }),
  )

  it.effect('the workers still, when this machine cannot be read', () =>
    Effect.gen(function* () {
      const { message } = yield* readWith({ status: false })
      if (message._tag !== 'Read') return assert.fail(`the panel got ${message._tag}`)
      assert.isNull(message.local)
      assert.deepStrictEqual(Object.keys(message.readings), ['linux-tower'])
    }),
  )
})
