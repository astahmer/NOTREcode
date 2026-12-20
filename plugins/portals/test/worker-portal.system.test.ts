import * as NodeCrypto from '@effect/platform-node/NodeCrypto'
import * as NodeHttpClient from '@effect/platform-node/NodeHttpClient'
import * as NodeServices from '@effect/platform-node/NodeServices'
import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { assert, describe, it } from '@effect/vitest'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { fleetEnroll, fleetPlugin, runWorker } from '@notrecode/fleet'
import { makeTestCoordinator } from '@notrecode/fleet/testing'
import { withInvocation } from '@notrecode/kernel/invocation'
import { human } from '@notrecode/kernel-test/invocation'
import { makeMembersPlugin } from '@notrecode/members'
import { orgsCreate } from '@notrecode/members/contracts'
import { processesPlugin, processesSupervisorPlugin } from '@notrecode/processes'
import {
  type ProcessLogEvent,
  processesFollow,
  processesList,
  processesLogs,
  processesShutdown,
  processesStart,
  processesStop,
} from '@notrecode/processes/contracts'
import { makeSupervisorClient } from '@notrecode/processes/supervisor/client'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { threadsPlugin } from '@notrecode/threads'
import { threadsCreate } from '@notrecode/threads/contracts'
import { ShellJobs, toolsCorePlugin, Workspace } from '@notrecode/tools-core'
import { makeNodeHttpServer } from '@notrecode/transport'
import { Duration, Effect, FileSystem, Layer, Path, Schedule, Stream } from 'effect'
import { HttpClient, HttpServer } from 'effect/http'
import { Socket } from 'effect/socket'
import { portalsOpen, portalsPlugin, portalsTicket } from '../src/index.ts'

/**
 * A dev server on a fleet worker, seen from the host (astahmer/NOTREcode#2). The host starts it with a placement, the
 * call returns (the turn that asked is over) and the server keeps running under the worker's own supervisor; the host
 * reads its logs, follows them, and opens a portal whose port is the host end of a tunnel over the worker's outbound
 * fleet connection — never the worker's own port. Everything is real: the coordinator socket, the worker, its detached
 * supervisor, the app, the gateway listener and the `fetch` calls.
 */

const alice = human('alice')

/** The dev server: answers every request with a fixed line and says where it listens. */
const appSource = `
const http = require('node:http')
const port = Number(process.env.NOTRECODE_PORT_HTTP)
http.createServer((request, response) => response.end('hello from the worker ' + request.url)).listen(port, '127.0.0.1', () => console.log('listening on ' + port))
`

/** A listener on a free port, closed again: the app binds the number a test hands it. */
const freePort = Effect.scoped(
  Effect.map(makeNodeHttpServer({ port: 0, host: '127.0.0.1' }), server => Number(new URL(HttpServer.formatAddress(server.address)).port)),
)

const until = <A, E, R>(effect: Effect.Effect<A, E, R>, ready: (value: A) => boolean, timeoutMs = 20_000): Effect.Effect<A, E, R> =>
  effect.pipe(Effect.repeat({ until: ready, schedule: Schedule.spaced(Duration.millis(50)), times: Math.ceil(timeoutMs / 50) }))

const cookieOf = (response: Response) => (response.headers.getSetCookie().find(value => value.startsWith('notre_portal_')) ?? '').split(';')[0] ?? ''

describe('a dev server on a fleet worker', () => {
  it.live(
    'survives the call that started it, its logs read from the host, and a portal reaches it through the worker tunnel',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'worker-portal-' })
        const hostHome = path.join(scratch, 'host')
        const workerHome = path.join(scratch, 'worker-1')
        const appDirectory = path.join(scratch, 'app')
        yield* fs.makeDirectory(appDirectory, { recursive: true })
        yield* fs.writeFileString(path.join(appDirectory, 'app.cjs'), appSource)
        const appPort = yield* freePort

        yield* Effect.gen(function* () {
          const coordinator = yield* makeTestCoordinator({ leaseTtlMs: 10_000, heartbeatMs: 1_000 })
          const services = yield* Layer.build(Layer.merge(Workspace.layer(scratch), ShellJobs.layer))
          const kernel = yield* makeKernelWithBus([
            toolsCorePlugin(),
            threadsPlugin,
            makeMembersPlugin({ owners: [alice.participant.id] }),
            processesPlugin({ home: hostHome }),
            processesSupervisorPlugin({ home: hostHome }),
            fleetPlugin({ coordinator }),
            portalsPlugin({
              owner: alice.participant,
              gateway: { bindHost: '127.0.0.1', urlHost: '127.0.0.1' },
              httpClient: yield* HttpClient.HttpClient,
              socket: yield* Socket.WebSocketConstructor,
            }),
          ]).pipe(Effect.provide(services))
          yield* kernel.invoke(orgsCreate, { id: 'acme', name: 'Acme' }).pipe(withInvocation(alice))
          const enrollment = yield* kernel.invoke(fleetEnroll, {})
          yield* Effect.forkScoped(Effect.scoped(runWorker({ url: enrollment.url, token: enrollment.token, workerId: 'worker-1', homeDirectory: workerHome })))
          yield* coordinator.awaitWorkers(1)

          // The worker's supervisor is detached on purpose; the test stops it, and the host's, whatever happened.
          const workerSupervisor = yield* makeSupervisorClient({ home: workerHome })
          yield* Effect.addFinalizer(() =>
            Effect.andThen(workerSupervisor.shutdown().pipe(Effect.ignore), kernel.invoke(processesShutdown, { confirm: true }).pipe(Effect.ignore)),
          )

          const started = yield* kernel.invoke(processesStart, {
            name: 'web',
            command: `'${globalThis.process.execPath}' app.cjs`,
            cwd: appDirectory,
            ports: { http: appPort },
            placement: { workerId: 'worker-1' },
          })
          assert.strictEqual(started.worker, 'worker-1', 'the record names the worker it runs on')
          assert.strictEqual(started.status, 'running')
          assert.isTrue(started.log.startsWith(workerHome), `the worker's own supervisor owns it: ${started.log}`)

          // The call that started it has returned; the server keeps running and the host reads its output.
          const logs = yield* until(kernel.invoke(processesLogs, { name: 'web' }), read => read.text.includes(`listening on ${appPort}`))
          assert.include(logs.text, `listening on ${appPort}`)
          assert.strictEqual(logs.process.worker, 'worker-1')
          assert.strictEqual(logs.process.status, 'running')

          const listed = yield* kernel.invoke(processesList, {})
          assert.deepStrictEqual(
            listed.filter(each => each.name === 'web').map(each => [each.worker, each.status]),
            [['worker-1', 'running']],
            'the host lists the worker process once',
          )

          const first = yield* kernel.stream(processesFollow, { name: 'web', tail: 10 }).pipe(Stream.take(1), Stream.runCollect)
          const snapshot: ProcessLogEvent | undefined = first[0]
          assert.strictEqual(snapshot?._tag, 'Snapshot')
          if (snapshot?._tag === 'Snapshot') assert.include(snapshot.text, `listening on ${appPort}`)

          // A portal on the worker process: its port is the host end of the tunnel, never the worker's port.
          const thread = yield* kernel.invoke(threadsCreate, { title: 'Worker preview' }).pipe(withInvocation(alice))
          const portal = yield* kernel.invoke(portalsOpen, { thread: thread.id, process: 'web', portName: 'http' }).pipe(withInvocation(alice))
          assert.notStrictEqual(portal.port, appPort, 'the portal forwards to the tunnel, not straight to the worker port')
          const entry = yield* kernel.invoke(portalsTicket, { id: portal.id }).pipe(withInvocation(alice))
          const page = yield* Effect.promise(async () => {
            const entered = await fetch(entry.url, { redirect: 'manual' })
            const response = await fetch(`${new URL(entry.url).origin}/preview`, { headers: { cookie: cookieOf(entered) } })
            return { status: response.status, body: await response.text() }
          })
          assert.strictEqual(page.status, 200)
          assert.strictEqual(page.body, 'hello from the worker /preview')

          const stopped = yield* kernel.invoke(processesStop, { name: 'web' })
          assert.strictEqual(stopped.status, 'stopped')
          assert.strictEqual(stopped.worker, 'worker-1')
        }).pipe(Effect.provide(SqlitePlatform.node({ filename: path.join(scratch, 'portals.db') })))
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeHttpClient.layerUndici,
            NodeSocket.layerWebSocketConstructor,
            NodeCrypto.layerDigest,
            NodeCrypto.layerSecureRandom,
          ),
        ),
      ),
    60_000,
  )
})
