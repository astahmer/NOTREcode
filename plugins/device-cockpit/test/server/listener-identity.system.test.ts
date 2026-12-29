import { expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import { startLoopbackServer } from '../support/fake-hub.ts'
import { makeNodeCommandHost } from '../support/node-agent-host.ts'

it.effect('recognizes the current process only while it owns the loopback listener', () =>
  Effect.gen(function* () {
    const host = makeNodeCommandHost({})
    const port = yield* Effect.scoped(
      Effect.gen(function* () {
        const server = yield* Effect.acquireRelease(
          Effect.promise(() => startLoopbackServer({ handler: (_, response) => response.end() })),
          listener => Effect.promise(() => listener.close()),
        )
        const identity = yield* host.identity(host.pid, server.port)
        expect(identity).not.toBeNull()
        expect(yield* host.identity(process.ppid, server.port)).toBeNull()
        expect(yield* host.identity(host.pid, server.port)).toBe(identity)

        return server.port
      }),
    )
    expect(yield* host.identity(host.pid, port)).toBeNull()
  }),
)
