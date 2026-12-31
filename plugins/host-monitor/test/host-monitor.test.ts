import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { CallerGrant, CallerSession, CurrentInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { processesPlugin } from '@notrecode/processes'
import { processesList } from '@notrecode/processes/contracts'
import { Effect, Exit, Fiber, FileSystem, Option, Path, Queue, Ref, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { TestClock } from 'effect/testing'
import { HostMonitorFailure, KillRefused, SurplusRefused } from '../src/contracts.ts'
import { hostEndSurplus, hostKill, hostLimits, hostMetrics, hostProcesses, hostStatus, hostTargets, hostWatch, makeHostMonitorPlugin } from '../src/index.ts'

/** The pid of this test's process: the "server" the plugin attributes to, since it runs the kernel here. */
const selfPid = globalThis.process.pid

const boot = (plugins: ReadonlyArray<ReturnType<typeof federationStandIn>> = []) =>
  makeKernel([makeHostMonitorPlugin({ intervalMs: 0, historySize: 5 }), ...plugins], {})

/** The refusal's reason, or the tag of any other failure, so a wrong failure shows in the assertion. */
const refusalOf = (error: { readonly _tag: string }) => (error instanceof KillRefused ? error.reason : error._tag)

/** Someone acting for a person, who is not that person. */
const asRelayed = Effect.provideService(CurrentInvocation, {
  participant: { id: 'bob', kind: 'human', onBehalfOf: { id: 'alice', kind: 'human' } },
  scope: {},
  correlationId: 'relayed',
})
const asAgent = Effect.provideService(CurrentInvocation, {
  participant: { id: 'agent-1', kind: 'agent' },
  scope: {},
  correlationId: 'test',
})

/** A peers.call stand-in that answers the forwarded operation on this same kernel and remembers what it was asked. */
const peersCall = defineOperation({
  id: 'peers.call',
  kind: 'mutation',
  description: 'test: answers the forwarded operation locally',
  input: Schema.Struct({ resource: Schema.String, operation: Schema.String, input: Schema.Json }),
  output: Schema.Json,
})
const peersOperations = defineOperation({
  id: 'peers.operations',
  kind: 'query',
  description: 'test: the peer allowlist',
  input: Schema.Struct({}),
  output: Schema.Array(
    Schema.Struct({ operation: Schema.String, resourceKind: Schema.optionalKey(Schema.String), resourceField: Schema.optionalKey(Schema.String) }),
  ),
})
const federationStandIn = (calls: Ref.Ref<ReadonlyArray<string>>) =>
  definePlugin({
    id: 'federation-stand-in',
    version: '1.0.0',
    operations: [peersCall, peersOperations],
    setup: Effect.succeed([
      contribute(peersOperations).impl({ name: 'none', run: () => Effect.succeed([]) }),
      contribute(peersCall).impl({
        name: 'local',
        run: input =>
          Effect.gen(function* () {
            yield* Ref.update(calls, all => [...all, `${input.operation} ${input.resource}`])
            const kernel = yield* Kernel
            return yield* kernel.invokeEncoded(input.operation, input.input).pipe(Effect.orDie)
          }),
      }),
    ]),
  })

const studio = 'notre://z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK/host/studio'

/** Federation's held capabilities, as `capabilities.list` answers them: one host grant, one thread grant. */
const capabilitiesList = defineOperation({ id: 'capabilities.list', kind: 'query', input: Schema.Struct({}), output: Schema.Json })
const heldGrants = definePlugin({
  id: 'capabilities-stand-in',
  version: '1.0.0',
  operations: [capabilitiesList],
  setup: Effect.succeed([
    contribute(capabilitiesList).impl({
      name: 'held',
      run: () =>
        Effect.succeed([
          { resource: studio, operations: ['peers.host.metrics', 'peers.host.processes'], expiresAt: 0, host: 'https://studio.example' },
          {
            resource: 'notre://z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK/thread/t1',
            operations: ['peers.thread.read'],
            expiresAt: 0,
            host: 'https://studio.example',
          },
        ]),
    }),
  ]),
})

/** The fleet's roster, as `fleet.machines` answers it: a connected worker, a renamed one that left, and the paired studio. */
const fleetHosts = defineOperation({ id: 'fleet.machines', kind: 'query', input: Schema.Struct({}), output: Schema.Json })
const roster = definePlugin({
  id: 'fleet-stand-in',
  version: '1.0.0',
  operations: [fleetHosts],
  setup: Effect.succeed([
    contribute(fleetHosts).impl({
      name: 'roster',
      run: () =>
        Effect.succeed({
          hosts: [
            { id: 'build-box', name: '', connected: true, freeDiskBytes: 200 * 1024 ** 3, freeMemoryBytes: 24 * 1024 ** 3 },
            { id: 'wsl-box', name: 'WSL box', connected: false, freeDiskBytes: null, freeMemoryBytes: null },
            { id: 'studio', name: '', connected: true, freeDiskBytes: null, freeMemoryBytes: null },
          ],
        }),
    }),
  ]),
})

/** Tailscale's view of this machine, as `tailscale.machines` answers it: the name the fleet dials it by. */
const tailscaleMachines = defineOperation({ id: 'tailscale.machines', kind: 'query', input: Schema.Struct({}), output: Schema.Json })
const tailnet = definePlugin({
  id: 'tailscale-stand-in',
  version: '1.0.0',
  operations: [tailscaleMachines],
  setup: Effect.succeed([
    contribute(tailscaleMachines).impl({ name: 'tailnet', run: () => Effect.succeed({ tailnet: null, self: { name: 'coordinator-box' }, machines: [] }) }),
  ]),
})

/** The fleet coordinator's read, as `fleet.readHost` answers it: build-box answers with this machine's readings, any other worker is gone. */
const fleetReadHost = defineOperation({
  id: 'fleet.readHost',
  kind: 'query',
  input: Schema.Struct({ worker: Schema.String, ask: Schema.Json }),
  output: Schema.Json,
  error: HostMonitorFailure,
})
const fleetReader = (asks: Ref.Ref<ReadonlyArray<string>>) =>
  definePlugin({
    id: 'fleet-reader-stand-in',
    version: '1.0.0',
    operations: [fleetReadHost],
    setup: Effect.succeed([
      contribute(fleetReadHost).impl({
        name: 'coordinator',
        run: input =>
          Effect.gen(function* () {
            yield* Ref.update(asks, all => [...all, `${input.worker} ${JSON.stringify(input.ask)}`])
            if (input.worker !== 'build-box')
              return yield* Effect.fail(new HostMonitorFailure({ message: `${input.worker} did not answer: not connected`, hint: 'reconnect it' }))
            const kernel = yield* Kernel
            const ask = yield* Schema.decodeUnknownEffect(
              Schema.Union([
                Schema.TaggedStruct('Metrics', {}),
                Schema.TaggedStruct('Status', {}),
                Schema.TaggedStruct('Processes', {
                  input: Schema.Struct({ scope: Schema.Literals(['notrecode', 'all']), limit: Schema.optionalKey(Schema.Number) }),
                }),
              ]),
            )(input.ask).pipe(Effect.orDie)

            if (ask._tag === 'Status') {
              const { host, cpuPercent, load, memory, disk } = yield* kernel.invoke(hostMetrics, {}).pipe(Effect.orDie)
              return { _tag: 'Status', status: { host: { ...host, name: 'build-box' }, cpuPercent, load, memory, disk } }
            }

            return ask._tag === 'Metrics'
              ? { _tag: 'Metrics', metrics: yield* kernel.invokeEncoded('machine.metrics', {}).pipe(Effect.orDie) }
              : { _tag: 'Processes', processes: yield* kernel.invokeEncoded('machine.processes', ask.input).pipe(Effect.orDie) }
          }),
      }),
    ]),
  })

/** The runtime's own answer to `runtime.info`: the home this installation's session helpers name in their titles. */
const runtimeInfo = defineOperation({ id: 'runtime.info', kind: 'query', input: Schema.Struct({}), output: Schema.Json })
const runtimeAt = (home: string) =>
  definePlugin({
    id: 'runtime-stand-in',
    version: '1.0.0',
    operations: [runtimeInfo],
    setup: Effect.succeed([contribute(runtimeInfo).impl({ name: 'home', run: () => Effect.succeed({ home }) })]),
  })

/**
 * A session helper as a server restart leaves it: titled for `home`, keeping `agent` alive, its starter gone. Answers the
 * agent's pid once it runs. The helper takes its script on stdin, so its title is its whole command line.
 */
const orphanedHelper = (input: { readonly home: string; readonly agent: string; readonly session: string }) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const script = [
      // The helper gets a process group of its own, as the real one does: the spawner ends this script's group with its scope.
      'set -m',
      'mkfifo "$HOME_DIR/$SESSION"',
      '(exec -a "notre keeper $SESSION for $HOME_DIR" /bin/bash <<\'END\' >"$HOME_DIR/$SESSION" 2>/dev/null',
      '"$AGENT" 30 </dev/null >/dev/null 2>&1 &',
      'echo $!',
      'exec >/dev/null',
      'wait',
      'END',
      ') &',
      'read -r agent <"$HOME_DIR/$SESSION"',
      'echo "$agent"',
    ].join('\n')
    const answer = yield* spawner.string(
      ChildProcess.make('/bin/bash', ['-c', script], {
        env: { HOME_DIR: input.home, AGENT: input.agent, SESSION: input.session },
        extendEnv: true,
        stderr: 'ignore',
      }),
    )

    return Number(answer.trim())
  })

describe('host-monitor', () => {
  it.live('machine.status answers the status bar’s reading at once, without the dashboard’s history, processes or threads', () =>
    Effect.gen(function* () {
      const kernel = yield* boot()
      const first = yield* kernel.stream(hostStatus, {}).pipe(Stream.take(1), Stream.runCollect)
      assert.lengthOf(first, 1)
      const [reading] = first
      assert.deepStrictEqual(Object.keys(reading ?? {}).sort(), ['cpuPercent', 'disk', 'host', 'load', 'memory'])
      assert.isAbove(reading?.host.cores ?? 0, 0)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  // Planted fault: send `metrics.history` whole in each element and the second one repeats the first one's points.
  it.live('machine.watch sends a whole reading at once, then only the points and rows that are new', () =>
    Effect.gen(function* () {
      const kernel = yield* boot()
      const [first, second] = yield* kernel.stream(hostWatch, { everyMs: 500, scope: 'notrecode' }).pipe(Stream.take(2), Stream.runCollect)
      assert.isDefined(first)
      assert.isDefined(second)
      if (first === undefined || second === undefined) return
      assert.deepStrictEqual(
        first.changed.map(row => row.pid),
        [...first.pids],
        'the first table is whole',
      )
      assert.include(first.pids, selfPid)
      const seen = first.metrics.history.at(-1)?.at ?? 0
      assert.isAbove(second.metrics.history.length, 0)
      assert.isTrue(
        second.metrics.history.every(point => point.at > seen),
        'no point twice',
      )
      assert.isAbove(second.kept, second.metrics.history.length, 'the machine keeps the earlier points too')
      assert.isTrue(second.changed.every(row => second.pids.includes(row.pid)))
      assert.deepStrictEqual([...first.limits], [], 'no spawn limit is configured')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  // Planted fault: drop the guard and a client that is refused the process list reads it through the feed.
  it.live('machine.watch is refused to a client that is not served one of its reads, and served to one that is', () =>
    Effect.gen(function* () {
      const kernel = yield* boot()
      const reads = [hostMetrics.id, hostProcesses.id, hostLimits.id]
      const followed = (granted: ReadonlyArray<string>) =>
        kernel
          .stream(hostWatch, { scope: 'notrecode' })
          .pipe(
            Stream.take(1),
            Stream.runCollect,
            Effect.match({ onSuccess: readings => `${readings.length} reading`, onFailure: refusalOf }),
            Effect.provideService(CallerGrant, new Set([hostWatch.id, ...granted])),
          )
      assert.strictEqual(yield* followed([]), 'OperationDenied', '@admin without @tools')
      for (const missing of reads) assert.strictEqual(yield* followed(reads.filter(id => id !== missing)), 'OperationDenied', `without ${missing}`)
      assert.strictEqual(yield* followed(reads), '1 reading', '@admin with @tools')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('Host readings follow the paired device’s access', () =>
    Effect.gen(function* () {
      const asks = yield* Ref.make<ReadonlyArray<string>>([])
      const kernel = yield* makeKernel([makeHostMonitorPlugin({ intervalMs: 0, historySize: 5 }), fleetReader(asks)], {})
      const all = new Set([hostWatch.id, hostMetrics.id, hostProcesses.id, hostLimits.id])
      for (const missing of [hostMetrics.id, hostProcesses.id, hostLimits.id]) {
        const served = yield* Ref.make<ReadonlySet<string>>(all)
        const seen = yield* Queue.unbounded<string>()
        yield* kernel.stream(hostWatch, { worker: 'build-box', everyMs: 1000, limit: 1 }).pipe(
          Stream.runForEach(() => Queue.offer(seen, 'reading')),
          Effect.catch(error => Queue.offer(seen, error._tag === 'HostMonitorFailure' && error.accessChanged ? error.message : error._tag)),
          Effect.provideService(CallerGrant, all),
          Effect.provideService(CallerSession, {
            source: {},
            connection: undefined,
            check: () => Effect.map(Ref.get(served), grant => ({ participant: { id: 'tablet', kind: 'human' as const }, scope: {}, owner: false, grant })),
          }),
          Effect.forkScoped,
        )
        assert.strictEqual(yield* Queue.take(seen), 'reading')
        yield* TestClock.adjust('1 second')
        assert.strictEqual(yield* Queue.take(seen), 'reading', 'nothing changed: the feed goes on')

        yield* Ref.set(served, new Set([...all].filter(id => id !== missing)))
        yield* TestClock.adjust('1 second')
        assert.include(yield* Queue.take(seen), missing)
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('machine.watch follows a fleet worker through the same reads, and fails with the worker’s name when it does not answer', () =>
    Effect.gen(function* () {
      const asks = yield* Ref.make<ReadonlyArray<string>>([])
      const kernel = yield* makeKernel([makeHostMonitorPlugin({ intervalMs: 0, historySize: 5 }), fleetReader(asks)], {})
      const [reading] = yield* kernel.stream(hostWatch, { worker: 'build-box', scope: 'all', limit: 2 }).pipe(Stream.take(1), Stream.runCollect)
      assert.lengthOf(reading?.pids ?? [], 2)
      assert.deepStrictEqual((yield* Ref.get(asks)).toSorted(), [
        'build-box {"_tag":"Metrics"}',
        'build-box {"_tag":"Processes","input":{"scope":"all","limit":2}}',
      ])
      const gone = yield* kernel.stream(hostWatch, { worker: 'wsl-box' }).pipe(Stream.runDrain, Effect.flip)
      assert.strictEqual(gone.message, 'wsl-box did not answer: not connected')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  // Planted fault: run the feed's loop in a fiber of its own and the machine is still read after both have left.
  it.effect('machine.watch reads the machine only while someone follows it: the last one to leave ends the reading', () =>
    Effect.gen(function* () {
      const asks = yield* Ref.make<ReadonlyArray<string>>([])
      const kernel = yield* makeKernel([makeHostMonitorPlugin({ intervalMs: 0, historySize: 5 }), fleetReader(asks)], {})
      const follow = Effect.gen(function* () {
        const readings = yield* Queue.unbounded<number>()
        const fiber = yield* kernel.stream(hostWatch, { worker: 'build-box', everyMs: 1000, limit: 1 }).pipe(
          Stream.runForEach(reading => Queue.offer(readings, reading.kept)),
          Effect.forkScoped,
        )
        yield* Queue.take(readings)

        return { next: Queue.take(readings), leave: Fiber.interrupt(fiber) }
      })
      const first = yield* follow
      const last = yield* follow
      yield* first.leave
      yield* TestClock.adjust('1 second')
      yield* last.next
      yield* last.leave

      const read = (yield* Ref.get(asks)).length
      yield* TestClock.adjust('1 minute')
      assert.strictEqual((yield* Ref.get(asks)).length, read, 'nobody follows: nothing is read')

      yield* follow
      assert.isAbove((yield* Ref.get(asks)).length, read, 'the next follower starts it again')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('lists this machine, the paired hosts it may read and the fleet workers with what each last reported', () =>
    Effect.gen(function* () {
      const lone = yield* boot()
      const alone = yield* lone.invoke(hostTargets, {})
      const reading = yield* lone.invoke(hostMetrics, {})
      assert.lengthOf(reading.history, 1, 'naming this machine takes no full reading: that lists every process')
      const hostname = reading.host.name
      assert.deepStrictEqual(
        alone.targets,
        [{ _tag: 'Local', name: hostname.split('.')[0] ?? hostname }],
        'with neither federation, the fleet nor Tailscale it still offers this machine, by its short host name',
      )

      const kernel = yield* makeKernel([makeHostMonitorPlugin({ intervalMs: 0, historySize: 5 }), heldGrants, roster, tailnet], {})
      const { targets } = yield* kernel.invoke(hostTargets, {})
      assert.deepStrictEqual(
        targets.map(target => (target._tag === 'Worker' ? `Worker ${target.id} ${target.name}` : `${target._tag} ${target.name}`)),
        ['Local coordinator-box', 'Paired studio', 'Worker build-box build-box', 'Worker wsl-box WSL box'],
        'a worker that is also a paired host is read as the paired host',
      )
      const paired = targets.find(target => target._tag === 'Paired')
      assert.strictEqual(paired?._tag === 'Paired' ? paired.host : '', studio)
      const worker = targets.find(target => target._tag === 'Worker' && target.id === 'build-box')
      assert.deepStrictEqual(worker, {
        _tag: 'Worker',
        id: 'build-box',
        name: 'build-box',
        connected: true,
        freeDiskBytes: 200 * 1024 ** 3,
        freeMemoryBytes: 24 * 1024 ** 3,
      })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('reads this machine and names the process running the kernel as the NOTREcode server', () =>
    Effect.gen(function* () {
      const kernel = yield* boot()
      const first = yield* kernel.invoke(hostMetrics, {})
      const second = yield* kernel.invoke(hostMetrics, {})
      assert.isAbove(first.host.cores, 0)
      assert.isNotNull(first.memory)
      assert.isNotNull(first.load)
      assert.strictEqual(second.history.length, 2)
      assert.isTrue(second.notrecode.some(usage => usage.owner.kind === 'server'))
      const listed = yield* kernel.invoke(hostProcesses, { scope: 'notrecode' })
      const self = listed.processes.find(row => row.pid === selfPid)
      assert.deepStrictEqual(self?.owner, { kind: 'server', label: 'NOTREcode server', thread: null })
      assert.isFalse(self?.killable)
      assert.isTrue(listed.processes.every(row => row.owner !== null))
      const all = yield* kernel.invoke(hostProcesses, { scope: 'all', sort: 'memory', limit: 3 })
      assert.strictEqual(all.processes.length, 3)
      assert.isAtLeast(all.processes[0]?.memoryBytes ?? 0, all.processes[1]?.memoryBytes ?? 0)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('a process of another machine never lends its owner to the process with that number here', () =>
    Effect.gen(function* () {
      // Process 1 is the system's own, on every machine: NOTREcode never starts it, so nothing here may call it ours.
      const placed = definePlugin({
        id: 'placed-process',
        version: '1.0.0',
        operations: [processesList],
        setup: Effect.succeed([
          contribute(processesList).impl({
            name: 'placed',
            run: () =>
              Effect.succeed([
                {
                  name: 'web',
                  command: 'node app.mjs',
                  cwd: '/',
                  thread: 'a',
                  env: {},
                  ports: {},
                  restart: { policy: 'never', maxRestarts: 3 },
                  status: 'running',
                  pid: 1,
                  exitCode: null,
                  restarts: 0,
                  startedAt: 1,
                  updatedAt: 1,
                  log: '/log',
                  note: null,
                  terminal: false,
                  worker: 'box',
                },
              ]),
          }),
        ]),
      })
      const kernel = yield* makeKernel([makeHostMonitorPlugin({ intervalMs: 0, historySize: 5 }), placed], {})
      const { processes } = yield* kernel.invoke(hostProcesses, { scope: 'notrecode' })
      assert.isUndefined(processes.find(row => row.pid === 1))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('ends a process the server started, after a person confirmed, and refuses everything else', () =>
    Effect.gen(function* () {
      const kernel = yield* boot()
      const child = yield* ChildProcess.make('sleep', ['30'], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' })
      const pid = Number(child.pid)

      const agent = yield* kernel.invoke(hostKill, { pid, confirm: true }).pipe(asAgent, Effect.flip, Effect.map(refusalOf))
      assert.strictEqual(agent, 'not-a-person')
      const relayed = yield* kernel.invoke(hostKill, { pid, confirm: true }).pipe(asRelayed, Effect.flip, Effect.map(refusalOf))
      assert.strictEqual(relayed, 'not-a-person')
      const server = yield* kernel.invoke(hostKill, { pid: selfPid, confirm: true }).pipe(Effect.flip, Effect.map(refusalOf))
      assert.strictEqual(server, 'protected')
      const launchd = yield* kernel.invoke(hostKill, { pid: 1, confirm: true }).pipe(Effect.flip, Effect.map(refusalOf))
      assert.strictEqual(launchd, 'not-owned')
      const missing = yield* kernel.invoke(hostMetrics, { host: 'not a resource' }).pipe(Effect.exit)
      assert.isTrue(Exit.isFailure(missing))

      const killed = yield* kernel.invoke(hostKill, { pid, confirm: true })
      assert.strictEqual(killed.owner.kind, 'child')
      assert.strictEqual(killed.name, 'sleep')
      const exit = yield* child.exitCode.pipe(Effect.exit)
      // Ended by SIGTERM: the handle reports the signal as a failure or a non-zero code, never a clean 0.
      assert.isTrue(Exit.isFailure(exit) || Number(Exit.isSuccess(exit) ? exit.value : 0) !== 0)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('reads a connected fleet worker through the coordinator, and names the worker and how to check it when it does not answer', () =>
    Effect.gen(function* () {
      const asks = yield* Ref.make<ReadonlyArray<string>>([])
      const kernel = yield* makeKernel([makeHostMonitorPlugin({ intervalMs: 0, historySize: 5 }), fleetReader(asks)], {})
      const metrics = yield* kernel.invoke(hostMetrics, { worker: 'build-box' })
      assert.isAbove(metrics.host.cores, 0)
      const listed = yield* kernel.invoke(hostProcesses, { worker: 'build-box', scope: 'all', limit: 2 })
      assert.strictEqual(listed.processes.length, 2)
      assert.deepStrictEqual(yield* Ref.get(asks), ['build-box {"_tag":"Metrics"}', 'build-box {"_tag":"Processes","input":{"scope":"all","limit":2}}'])

      const gone = yield* kernel.invoke(hostMetrics, { worker: 'wsl-box' }).pipe(Effect.flip)
      assert.strictEqual(gone.message, 'wsl-box did not answer: not connected')
      assert.include(gone instanceof HostMonitorFailure ? gone.hint : '', 'notre fleet workers')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('machine.status follows a fleet worker by its light reading, and says why a worker that is gone cannot be read', () =>
    Effect.gen(function* () {
      const asks = yield* Ref.make<ReadonlyArray<string>>([])
      const kernel = yield* makeKernel([makeHostMonitorPlugin({ intervalMs: 0, historySize: 5 }), fleetReader(asks)], {})
      const first = yield* kernel.stream(hostStatus, { worker: 'build-box' }).pipe(Stream.runHead)
      assert.strictEqual(Option.getOrUndefined(first)?.host.name, 'build-box')
      assert.strictEqual((yield* Ref.get(asks))[0], 'build-box {"_tag":"Status"}')

      const gone = yield* kernel.stream(hostStatus, { worker: 'wsl-box' }).pipe(Stream.runHead, Effect.flip)
      assert.strictEqual(gone.message, 'wsl-box did not answer: not connected')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('reads a paired host through peers.call and offers its two readings to peers', () =>
    Effect.gen(function* () {
      const calls = yield* Ref.make<ReadonlyArray<string>>([])
      const kernel = yield* boot([federationStandIn(calls)])
      const host = 'notre://z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK/host/wsl-box'
      const metrics = yield* kernel.invoke(hostMetrics, { host })
      const processes = yield* kernel.invoke(hostProcesses, { host, scope: 'notrecode' })
      assert.isAbove(metrics.host.cores, 0)
      assert.isTrue(processes.processes.length > 0)
      assert.deepStrictEqual(yield* Ref.get(calls), [`peers.host.metrics ${host}`, `peers.host.processes ${host}`])
      const remoteKill = yield* kernel.invoke(hostKill, { pid: 1, confirm: true, host }).pipe(Effect.flip, Effect.map(refusalOf))
      assert.strictEqual(remoteKill, 'remote')
      const allowed = yield* kernel.invoke(peersOperations, {})
      assert.deepStrictEqual(
        allowed.map(entry => entry.operation),
        ['peers.host.metrics', 'peers.host.processes'],
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('detects surplus processes over a configured limit and ends them in one confirmed call, person only', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'host-limits-home-' })
      // A program named for this test's own process: this vitest process runs six files at once, every child of it is
      // attributed to this machine, and a `sleep` another file started is not this limit's to count or to end.
      const probeName = `nsurp-${selfPid}`
      const bin = yield* fs.makeTempDirectoryScoped({ prefix: 'host-limits-bin-' })
      const probe = path.join(bin, probeName)
      // A link, not a copy: macOS kills a copy of a platform binary the moment it starts.
      yield* fs.symlink((yield* fs.exists('/bin/sleep')) ? '/bin/sleep' : '/usr/bin/sleep', probe)
      const kernel = yield* makeKernel(
        [makeHostMonitorPlugin({ intervalMs: 0, historySize: 5 }), processesPlugin({ home, limits: [{ command: probeName, max: 1 }] })],
        {},
      )
      const first = yield* ChildProcess.make(probe, ['30'], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' })
      const second = yield* ChildProcess.make(probe, ['30'], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' })
      const firstPid = Number(first.pid)
      const secondPid = Number(second.pid)
      const expectedSurplus = Math.max(firstPid, secondPid)
      const cleanup = Effect.forEach([firstPid, secondPid], pid => kernel.invoke(hostKill, { pid, confirm: true }).pipe(Effect.ignore), {
        discard: true,
      })
      yield* Effect.ensuring(
        Effect.gen(function* () {
          const { limits } = yield* kernel.invoke(hostLimits, {})
          const limited = limits.find(limit => limit.command === probeName)
          assert.isDefined(limited)
          if (limited === undefined) return
          assert.strictEqual(limited.max, 1)
          assert.strictEqual(limited.running, 2)
          assert.deepStrictEqual(
            limited.surplus.map(row => row.pid),
            [expectedSurplus],
          )

          const agentError = yield* kernel.invoke(hostEndSurplus, { command: probeName, confirm: true }).pipe(asAgent, Effect.flip)
          assert.isTrue(agentError instanceof SurplusRefused)
          if (agentError instanceof SurplusRefused) assert.strictEqual(agentError.reason, 'not-a-person')
          const relayedError = yield* kernel.invoke(hostEndSurplus, { command: probeName, confirm: true }).pipe(asRelayed, Effect.flip)
          assert.isTrue(relayedError instanceof SurplusRefused)
          if (relayedError instanceof SurplusRefused) assert.strictEqual(relayedError.reason, 'not-a-person')

          const ended = yield* kernel.invoke(hostEndSurplus, { command: probeName, confirm: true })
          assert.deepStrictEqual(ended.ended, [{ pid: expectedSurplus, name: probeName }])
          assert.lengthOf(ended.skipped, 0)
          const again = yield* kernel.invoke(hostEndSurplus, { command: probeName, confirm: true }).pipe(Effect.flip)
          assert.isTrue(again instanceof SurplusRefused)
          if (again instanceof SurplusRefused) assert.strictEqual(again.reason, 'nothing')
        }),
        cleanup,
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('End surplus leaves every agent alone after a server restart, says so, and a person still ends one by hand', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'host-agents-home-' })
      const bin = yield* fs.makeTempDirectoryScoped({ prefix: 'host-agents-bin-' })
      // No name NOTREcode knows: what a session helper keeps is an agent, whatever its program is called.
      const agentName = `nagent-${selfPid}`
      const agent = path.join(bin, agentName)
      yield* fs.symlink((yield* fs.exists('/bin/sleep')) ? '/bin/sleep' : '/usr/bin/sleep', agent)
      const kernel = yield* makeKernel(
        [makeHostMonitorPlugin({ intervalMs: 0, historySize: 5 }), runtimeAt(home), processesPlugin({ home, limits: [{ command: agentName, max: 1 }] })],
        {},
      )
      const pids = yield* Effect.forEach(['session-1', 'session-2'], session => orphanedHelper({ home, agent, session }))
      const newest = Math.max(...pids)
      const cleanup = Effect.forEach(pids, pid => kernel.invoke(hostKill, { pid, confirm: true }).pipe(Effect.ignore), { discard: true })
      yield* Effect.ensuring(
        Effect.gen(function* () {
          const { limits } = yield* kernel.invoke(hostLimits, {})
          const status = limits.find(limit => limit.command === agentName)
          assert.strictEqual(status?.running, 2, 'both agents count against the limit')

          const answer = yield* kernel.invoke(hostEndSurplus, { command: agentName, confirm: true })
          assert.deepStrictEqual(answer, { ended: [], skipped: [{ pid: newest, name: agentName, reason: 'agent' }] })
          assert.deepStrictEqual([status?.surplus.map(row => row.pid), status?.leftAlone.map(row => row.pid)], [[], [newest]])

          const killed = yield* kernel.invoke(hostKill, { pid: newest, confirm: true })
          assert.strictEqual(killed.owner.kind, 'harness')
        }),
        cleanup,
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
