import * as NodeSocketServer from '@effect/platform-node/NodeSocketServer'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Exit, FileSystem, Path, Scope } from 'effect'
import { makeTestCoordinator } from '../src/testing.ts'
import { live } from './cluster.ts'

/**
 * A pinned fleet port belongs to the installation that claimed it first. On 2026-12-20 a scratch load-test serve, running
 * on a copy of the owner's config, took port 7350 during the owner's serve handover and refused every worker's rejoin.
 */

/** A port nothing listens on now: bound once on 0, read, released. */
const freePort = Effect.gen(function* () {
  const scope = yield* Scope.make()
  const server = yield* NodeSocketServer.makeWebSocket({ port: 0, host: '127.0.0.1' }).pipe(Scope.provide(scope))
  const port = server.address._tag === 'InetAddressV4' || server.address._tag === 'InetAddressV6' ? server.address.port : 0
  yield* Scope.close(scope, Exit.void)

  return port
})

/** Whether this test can bind `port` itself, which it cannot while a coordinator listens there. */
const bindable = (port: number) =>
  Effect.scoped(NodeSocketServer.makeWebSocket({ port, host: '127.0.0.1' })).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  )

describe('fleet port claim', () => {
  it.live('a coordinator from another installation leaves a claimed port alone, even while it is free', () =>
    live(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-port-claim-' })
        const claims = path.join(root, 'claims')
        const owner = path.join(root, 'owner')
        const scratch = path.join(root, 'scratch')
        yield* fs.makeDirectory(owner)
        yield* fs.makeDirectory(scratch)
        const port = yield* freePort
        const coordinatorOf = (home: string) =>
          makeTestCoordinator({ host: '127.0.0.1', port, leaseTtlMs: 10_000, heartbeatMs: 100, portClaim: { directory: claims, owner: home } })

        const ownerScope = yield* Scope.make()
        yield* coordinatorOf(owner).pipe(Scope.provide(ownerScope))
        assert.isFalse(yield* bindable(port), 'the owner listens on its port')
        // The owner's serve hands over: the port is free for a moment, which is when the scratch serve took it.
        yield* Scope.close(ownerScope, Exit.void)

        const scratchScope = yield* Scope.make()
        yield* coordinatorOf(scratch).pipe(Scope.provide(scratchScope))
        assert.isTrue(yield* bindable(port), 'a coordinator of another installation does not take the port the owner claimed')
        yield* Scope.close(scratchScope, Exit.void)

        const returned = yield* Scope.make()
        yield* coordinatorOf(owner).pipe(Scope.provide(returned))
        assert.isFalse(yield* bindable(port), 'the owner takes its port back')
        yield* Scope.close(returned, Exit.void)

        // An installation whose directory is gone claims nothing: the next one may take the port.
        yield* fs.remove(owner, { recursive: true })
        yield* coordinatorOf(scratch)
        assert.isFalse(yield* bindable(port), 'a stale claim does not keep the port free forever')
      }),
    ),
  )
})
