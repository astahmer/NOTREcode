import * as NodeSocketServer from '@effect/platform-node/NodeSocketServer'
import { assert, describe, it } from '@effect/vitest'
import { Host } from '@notrecode/host'
import { contribute } from '@notrecode/kernel/contribution'
import { CallerGrant, type Participant, withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { pairedServersPlugin } from '@notrecode/paired-servers'
import { secretsRemove, secretsSet } from '@notrecode/runtime-contracts/secret-backends'
import { ServerList } from '@notrecode/runtime-contracts/servers'
import { SecretNotFound } from '@notrecode/runtime-contracts/secrets'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { ShellJobs, toolsCorePlugin, Workspace } from '@notrecode/tools-core'
import { DateTime, Effect, Fiber, FileSystem, Layer, Logger, Path, PubSub, Redacted, Schedule, Schema, Tracer } from 'effect'
import { Socket } from 'effect/socket'
import { HostHours } from '../src/allowed-hours.ts'
import { fleetHostConnect, fleetHostSet, HostStartStep, hostStartStepWords } from '../src/contracts.ts'
import type { CoordinatorEvent } from '../src/coordinator.ts'
import { fleetPlugin } from '../src/index.ts'
import { CoordinatorMessageJson, type NotrecodeCaller } from '../src/protocol.ts'
import { makeTestCoordinator } from '../src/testing.ts'
import { runWorker } from '../src/worker.ts'
import { freeDisk, live } from './cluster.ts'

/**
 * What choosing a machine under "Runs on" does (`fleet.hostConnect`): only a person's click starts NOTREcode there, the
 * one-time code pairs it and is written nowhere, and whatever stops halfway leaves no server and no pairing. A real
 * coordinator, worker, process supervisor and pairing; `notre` itself is the stand-in in `fixtures/`.
 */

const desk = 'desk'
const person: Participant = { id: 'local', kind: 'human' }
const agent: Participant = { id: 'agent:helper', kind: 'agent' }
const as =
  (participant: Participant) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(withInvocation({ participant, scope: {}, correlationId: 'host-connect' }))

const configGet = defineOperation({
  id: 'config.get',
  kind: 'query',
  description: 'Reads a setting. Read-only.',
  input: Schema.Struct({ key: Schema.String }),
  output: Schema.Struct({ settings: Schema.Array(Schema.Struct({ key: Schema.String, value: Schema.Json })) }),
})
const configSet = defineOperation({
  id: 'config.set',
  kind: 'mutation',
  description: 'Writes a setting. Runs only when the user asked.',
  input: Schema.Struct({ key: Schema.String, value: Schema.Json }),
  output: Schema.Struct({ key: Schema.String }),
})
const configUnset = defineOperation({
  id: 'config.unset',
  kind: 'mutation',
  description: 'Removes a setting. Runs only when the user asked.',
  input: Schema.Struct({ key: Schema.String }),
  output: Schema.Struct({ key: Schema.String }),
})

/** A refusal's words: a guard's are its `reason`, an operation's own its `message`. */
const wordsOf = (error: { readonly message: string }) => ('reason' in error && typeof error.reason === 'string' ? error.reason : error.message)

const serversKey = 'paired-servers.servers'

/**
 * This installation's settings and secret store, in memory: what a pairing writes is read back from them. A write is
 * live before it answers (`applying`), as the config plugin's are.
 */
const installation = () => {
  const settings = new Map<string, Schema.Json>()
  const applying = { run: Effect.void }
  const secrets = new Map<string, string>()
  const plugin = definePlugin({
    id: 'installation',
    version: '1.0.0',
    operations: [configGet, configSet, configUnset, secretsSet, secretsRemove],
    setup: Effect.succeed([
      contribute(configGet).impl({
        name: 'memory',
        run: ({ key }) => Effect.succeed({ settings: settings.has(key) ? [{ key, value: settings.get(key) ?? null }] : [] }),
      }),
      contribute(configSet).impl({
        name: 'memory',
        run: ({ key, value }) => Effect.suspend(() => Effect.as((settings.set(key, value), applying.run), { key })),
      }),
      contribute(configUnset).impl({ name: 'memory', run: ({ key }) => Effect.suspend(() => Effect.as((settings.delete(key), applying.run), { key })) }),
      contribute(secretsSet).impl({
        name: 'memory',
        run: input =>
          Effect.sync(() => {
            const alias = input.alias ?? 'UNNAMED'
            secrets.set(alias, Redacted.value(input.value))
            return { alias, reference: `secret:${alias}`, store: 'memory', location: 'memory' }
          }),
      }),
      contribute(secretsRemove).impl({
        name: 'memory',
        run: ({ alias }) =>
          Effect.suspend(() =>
            secrets.delete(alias)
              ? Effect.succeed({ alias, store: 'memory' })
              : Effect.fail(
                  new SecretNotFound({
                    ref: `secret:${alias}`,
                    variable: alias,
                    message: `nothing holds ${alias}`,
                    hint: '`notre secrets` lists what is stored.',
                  }),
                ),
          ),
      }),
    ]),
  })

  return { plugin, settings, secrets, applying }
}

type Mode = 'works' | 'never' | 'exits' | 'refuses'

const command = Effect.fn('stand-in command')(function* (input: { readonly home: string; readonly mode: Mode }) {
  const path = yield* Path.Path
  const program = yield* path.fromFileUrl(new URL('./fixtures/notre-stand-in.ts', import.meta.url))

  return { argv: [process.execPath, program] as const, env: { HOME: input.home, NOTRECODE_HOME: input.home, STAND_IN: input.mode } }
})

/** One machine named `desk` in the fleet of an installation with the pairing plugin beside it. */
const machine = Effect.fn('host-connect machine')(function* (mode: Mode = 'works') {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const host = yield* Host
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-host-connect-' })
  const home = path.join(root, 'there')
  const workerHome = path.join(root, 'worker')
  yield* fs.makeDirectory(home, { recursive: true })
  const state = installation()
  const coordinator = yield* makeTestCoordinator({
    leaseTtlMs: 10_000,
    heartbeatMs: 1_000,
    notrecodePortsFile: path.join(root, 'here', 'notrecode-ports.json'),
  })
  const services = yield* Layer.build(Layer.mergeAll(Workspace.layer(root), ShellJobs.layer, SqlitePlatform.node({ filename: path.join(root, 'here.db') })))
  const others = [toolsCorePlugin(), state.plugin, fleetPlugin({ coordinator })] as const
  const kernel = yield* makeKernel([...others, pairedServersPlugin({})]).pipe(Effect.provide(services))
  const apply = Effect.suspend(() => Schema.decodeUnknownEffect(ServerList)(state.settings.get(serversKey) ?? [])).pipe(
    Effect.flatMap(servers => kernel.reload([...others, pairedServersPlugin({ servers })])),
    Effect.orDie,
    Effect.asVoid,
  )
  state.applying.run = apply
  const token = yield* coordinator.issueEnrollmentToken(60_000, { workerId: desk })
  yield* Effect.forkScoped(
    Effect.scoped(
      runWorker({
        url: coordinator.url,
        token,
        workerId: desk,
        homeDirectory: workerHome,
        slots: 1,
        probe: freeDisk(64),
        notrecode: yield* command({ home, mode }),
      }),
    ),
  )
  yield* coordinator.awaitWorkers(1)
  const lines = (name: string) =>
    fs.readFileString(path.join(home, name)).pipe(
      Effect.map(text => text.split('\n').filter(line => line !== '')),
      Effect.orElseSucceed((): Array<string> => []),
    )
  /** The process ids of every server the stand-in was started as. */
  const servers = Effect.map(lines('calls'), calls => calls.filter(call => call.includes(' serve ')).map(call => Number(call.split(' ')[0])))
  const until = <A>(read: Effect.Effect<A>, holds: (value: A) => boolean) =>
    read.pipe(Effect.repeat({ until: holds, schedule: Schedule.spaced('25 millis') }), Effect.timeout('10 seconds'))
  const running = Effect.flatMap(servers, pids => Effect.filter(pids, pid => host.isAlive(pid)))
  // A test that leaves a kept server behind still ends it: nothing outlives its owner.
  yield* Effect.addFinalizer(() => Effect.ignore(coordinator.processCall({ workerId: desk, op: 'stop', input: { name: 'notrecode', timeoutMs: 2_000 } })))

  return { kernel, coordinator, state, apply, home, workerHome, root, lines, servers, until, running }
})

const nothingLeft = Effect.fnUntraced(function* (here: Effect.Success<ReturnType<typeof machine>>) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  yield* here.until(here.running, pids => pids.length === 0)
  assert.strictEqual(here.state.settings.size, 0, 'no pairing')
  assert.strictEqual(here.state.secrets.size, 0, 'no token')
  assert.isFalse(yield* fs.exists(path.join(here.workerHome, 'notrecode-start.json')), 'no start left to undo')
})

/** Every file under a directory, as one text: where a code could have been written. */
const written = Effect.fnUntraced(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const files = yield* fs.readDirectory(directory, { recursive: true })
  const texts = yield* Effect.forEach(files, file => fs.readFileString(path.join(directory, file)).pipe(Effect.orElseSucceed(() => '')))

  return texts.join('\n')
})

describe('choosing a machine of the fleet for a new thread', () => {
  // 20 s: a coordinator, a worker, its process supervisor and two short programs, each a real Node boot.
  it.live(
    "a person's click starts NOTREcode there and pairs it, and the one-time code is written nowhere",
    () =>
      live(
        Effect.gen(function* () {
          const seen: Array<string> = []
          const logger = Logger.make(({ message, cause }) => void seen.push(JSON.stringify(message), String(cause)))
          const spans: Array<Tracer.NativeSpan> = []
          const tracer = Tracer.make({
            span: options => {
              const span = new Tracer.NativeSpan(options)
              spans.push(span)
              return span
            },
          })
          yield* Effect.gen(function* () {
            const here = yield* machine()
            const connected = yield* here.kernel.invoke(fleetHostConnect, { host: desk }).pipe(as(person))
            assert.deepStrictEqual(connected, { server: desk, started: true })
            const [server] = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ name: Schema.String, url: Schema.String, token: Schema.String })))(
              here.state.settings.get(serversKey),
            )
            assert.strictEqual(server?.name, desk)
            assert.match(server?.url ?? '', /^http:\/\/127\.0\.0\.1:\d+$/u)
            assert.strictEqual(yield* here.coordinator.notrecodeOrigin(desk), server?.url)
            assert.lengthOf(yield* here.running, 1)

            const login = (yield* here.lines('calls')).find(call => call.includes(' web login '))
            assert.include(login ?? '', '--ttl 60', 'the code lives a minute')
            const [code = ''] = yield* here.lines('minted')
            assert.isAbove(code.length, 20)
            const fs = yield* FileSystem.FileSystem
            assert.deepStrictEqual(yield* fs.readDirectory(`${here.home}/codes`), [], 'and it is spent')
            assert.notInclude(yield* written(here.workerHome), code, "the worker's records and logs")
            assert.notInclude(yield* written(`${here.root}/here`), code, "this installation's files")
            assert.notInclude(JSON.stringify([connected, [...here.state.settings]]), code)
            seen.push(code)
          }).pipe(Effect.scoped, Effect.provideService(Tracer.Tracer, tracer), Effect.provide(Logger.layer([logger])))
          const code = seen.pop() ?? ''
          assert.notInclude(seen.join('\n'), code, 'no log line')
          const traced = spans.flatMap(span => [span.name, ...[...span.attributes].map(String), ...span.events.map(event => JSON.stringify(event))])
          assert.isAbove(traced.length, 0)
          assert.notInclude(traced.join('\n'), code, 'no span')
        }),
      ),
    20_000,
  )

  // 20 s: as above, twice.
  it.live(
    'a second click finds the server that runs, and a click that fails never stops it',
    () =>
      live(
        Effect.gen(function* () {
          const here = yield* machine()
          yield* here.kernel.invoke(fleetHostConnect, { host: desk })
          const again = yield* here.kernel.invoke(fleetHostConnect, { host: desk })
          assert.deepStrictEqual(again, { server: desk, started: false })
          assert.lengthOf(yield* here.servers, 1, 'one server, started once')

          yield* Effect.scoped(here.coordinator.startNotrecode({ workerId: desk, caller: { owner: true, kind: 'human', id: 'local' } }))
          assert.lengthOf(yield* here.running, 1, 'a start nobody kept leaves the server that ran before it')
        }),
      ),
    20_000,
  )

  // 20 s each: as above.
  it.live(
    'a cancel while it starts leaves no server and no pairing',
    () =>
      live(
        Effect.gen(function* () {
          const here = yield* machine('never')
          const click = yield* Effect.forkScoped(here.kernel.invoke(fleetHostConnect, { host: desk }))
          yield* here.until(here.running, pids => pids.length === 1)
          yield* Fiber.interrupt(click)
          yield* nothingLeft(here)
        }),
      ),
    20_000,
  )
  it.live(
    'a pairing that is refused leaves no server and no pairing',
    () =>
      live(
        Effect.gen(function* () {
          const here = yield* machine('refuses')
          const failed = yield* Effect.flip(here.kernel.invoke(fleetHostConnect, { host: desk }))
          if (failed._tag !== 'FleetFailure') return assert.fail(`expected FleetFailure, got ${failed._tag}`)
          assert.strictEqual(failed.message, 'NOTREcode started on desk, but could not be paired')
          const [code = ''] = yield* here.lines('minted')
          assert.isAbove(code.length, 20)
          assert.notInclude(JSON.stringify(failed), code)
          yield* nothingLeft(here)
        }),
      ),
    20_000,
  )
  it.live(
    'a server that does not start is one sentence with its next step',
    () =>
      live(
        Effect.gen(function* () {
          const here = yield* machine('exits')
          const failed = yield* Effect.flip(here.kernel.invoke(fleetHostConnect, { host: desk }))
          if (failed._tag !== 'FleetFailure') return assert.fail(`expected FleetFailure, got ${failed._tag}`)
          assert.strictEqual(failed.message, 'desk: its server ended before it was ready')
          assert.include(failed.hint, '`notre serve`')
          yield* nothingLeft(here)
        }),
      ),
    20_000,
  )

  const refused: ReadonlyArray<readonly [string, Participant, NotrecodeCaller, ReadonlySet<string>?]> = [
    ['someone else with a sign-in of their own', { id: 'mate', kind: 'human' }, { owner: false, kind: 'human', id: 'mate' }, new Set(['fleet.hostConnect'])],
    ['an agent', agent, { owner: true, kind: 'agent', id: agent.id }],
    ['an agent acting for the owner', { ...agent, onBehalfOf: person }, { owner: true, kind: 'agent', id: agent.id, onBehalfOf: person.id }],
    [
      'a person someone else acts for',
      { ...person, onBehalfOf: { id: 'plan', kind: 'human' } },
      { owner: true, kind: 'human', id: person.id, onBehalfOf: 'plan' },
    ],
    ['a guest', { id: 'guest:invite:1', kind: 'human' }, { owner: true, kind: 'human', id: 'guest:invite:1' }],
    ['a chat guest', { id: 'bridge:telegram:1', kind: 'human' }, { owner: true, kind: 'human', id: 'bridge:telegram:1' }],
    ['another installation', { ...person, installation: 'peer' }, { owner: true, kind: 'human', id: person.id, installation: 'peer' }],
  ]
  it.live(
    'nobody but a person here starts it: the operation refuses, and so does the machine itself',
    () =>
      live(
        Effect.gen(function* () {
          const here = yield* machine()
          for (const [who, participant, caller, grant] of refused) {
            const asked = yield* here.kernel
              .invoke(fleetHostConnect, { host: desk })
              .pipe(as(participant), Effect.provideService(CallerGrant, grant), Effect.flip)
            assert.strictEqual(asked._tag, 'FleetFailure', who)
            const sent = yield* here.coordinator.startNotrecode({ workerId: desk, caller }).pipe(Effect.scoped, Effect.flip)
            if (sent._tag !== 'NotrecodeRefused') return assert.fail(`${who}: expected NotrecodeRefused, got ${sent._tag}`)
            assert.include(sent.message, 'only the person whose machines these are')
          }
          assert.deepStrictEqual(yield* here.lines('calls'), [], 'nothing ran on the machine')
          yield* nothingLeft(here)
        }),
      ),
    20_000,
  )

  it.live(
    'a caller this machine has not joined starts nothing: the frame ends the join',
    () =>
      live(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-stranger-' })
          const server = yield* NodeSocketServer.makeWebSocket({ port: 0, host: '127.0.0.1', maxPayload: 1024 * 1024 })
          yield* Effect.forkScoped(
            server
              .run(socket =>
                Effect.scoped(
                  Effect.gen(function* () {
                    const writer = yield* socket.writer
                    yield* Effect.flatMap(Socket.readerString(socket), pull => pull)
                    yield* writer.write(
                      Schema.encodeSync(CoordinatorMessageJson)({
                        _tag: 'StartNotrecode',
                        requestId: 'stranger',
                        caller: { owner: true, kind: 'human', id: 'local' },
                        origin: 'http://127.0.0.1:1',
                        stopAt: null,
                      }),
                    )
                    yield* Effect.never
                  }),
                ),
              )
              .pipe(Effect.ignore),
          )
          const address = server.address
          const port = address._tag === 'InetAddressV4' || address._tag === 'InetAddressV6' ? address.port : 0
          const ended = yield* runWorker({
            url: `ws://127.0.0.1:${port}`,
            token: 'a-token-it-does-not-know',
            workerId: desk,
            homeDirectory: path.join(home, 'worker'),
            slots: 1,
            notrecode: yield* command({ home, mode: 'works' }),
          }).pipe(Effect.scoped, Effect.flip, Effect.timeout('5 seconds'))
          assert.include(ended.message, 'expected Welcome')
          assert.isFalse(yield* fs.exists(path.join(home, 'calls')), 'nothing ran on the machine')
        }),
      ),
    20_000,
  )

  it.live(
    'a machine that is not for threads or paused is refused here too, for a start and for a thread',
    () =>
      live(
        Effect.gen(function* () {
          const here = yield* machine()
          const cases = [
            [{ takesThreads: false }, { takesThreads: true }, 'desk is not for threads'],
            [{ pauseMinutes: 0 }, { resume: true }, 'desk is paused'],
          ] as const
          for (const [closed, open, says] of cases) {
            yield* here.kernel.invoke(fleetHostSet, { host: desk, ...closed })
            const start = yield* Effect.flip(here.kernel.invoke(fleetHostConnect, { host: desk }))
            assert.include(start.message, says)
            const thread = yield* Effect.flip(here.kernel.invokeEncoded('web.serverStart', { server: 'DESK', title: 'Hello', text: 'Hello' }))
            assert.include(wordsOf(thread), says, 'also when it is already paired')
            yield* here.kernel.invoke(fleetHostSet, { host: desk, ...open })
          }
          assert.deepStrictEqual(yield* here.lines('calls'), [])
          const late = yield* here.kernel.invokeEncoded('web.serverStart', { server: desk, title: 'Hello', text: 'Hello' }).pipe(Effect.flip)
          assert.notInclude(wordsOf(late), 'desk is', 'an open machine is not refused by the fleet')
        }),
      ),
    20_000,
  )

  // 20 s: as above.
  it.live(
    'outside its allowed hours a machine still starts for its owner, and refuses a thread from anyone else',
    () =>
      live(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const here = yield* machine()
          const now = DateTime.toEpochMillis(DateTime.nowUnsafe())
          const wall = (minutes: number) => DateTime.formatIso(DateTime.makeUnsafe(now + minutes * 60_000)).slice(11, 16)
          const hours = { days: HostHours.days, from: wall(120), to: wall(180), timeZone: 'UTC' }
          yield* here.kernel.invoke(fleetHostSet, { host: desk, hours })
          assert.deepStrictEqual(yield* here.kernel.invoke(fleetHostConnect, { host: desk }).pipe(as(person)), { server: desk, started: true })
          assert.lengthOf(yield* here.running, 1, 'it is not stopped for being outside its hours')
          const kept = yield* fs.readFileString(`${here.workerHome}/notrecode-start.json`)
          assert.deepStrictEqual(JSON.parse(kept), { settled: true, stopAt: HostHours.endsAt(hours, now) }, 'it runs until the hours end next')

          const start = here.kernel.invokeEncoded('web.serverStart', { server: desk, title: 'Hello', text: 'Hello' })
          for (const [who, participant, , grant] of refused) {
            const thread = yield* start.pipe(
              as(participant),
              Effect.provideService(CallerGrant, grant === undefined ? undefined : new Set(['web.serverStart'])),
              Effect.flip,
            )
            // Another person's sign-in or installation opens no paired machine at any hour, so that reason comes first.
            const stranger = grant !== undefined || participant.installation !== undefined
            assert.include(wordsOf(thread), stranger ? "a paired server is the owner's" : 'desk is outside its allowed hours', who)
          }
          assert.notInclude(wordsOf(yield* start.pipe(as(person), Effect.flip)), 'allowed hours', 'the fleet lets their own thread through')
        }),
      ),
    20_000,
  )

  it.live(
    'a pairing a person made at another address is never replaced',
    () =>
      live(
        Effect.gen(function* () {
          const here = yield* machine()
          const byHand = [{ name: 'Desk', url: 'http://192.0.2.1:7340', token: 'secret:SERVER_DESK' }]
          here.state.settings.set(serversKey, byHand)
          yield* here.apply
          const failed = yield* Effect.flip(here.kernel.invoke(fleetHostConnect, { host: desk }))
          assert.include(failed.message, 'already paired at http://192.0.2.1:7340')
          assert.deepStrictEqual(here.state.settings.get(serversKey), byHand)
          assert.deepStrictEqual(yield* here.lines('calls'), [])
        }),
      ),
    20_000,
  )

  // The words are the closed list of steps: a step with no words, or words for a step that does not exist, is a red.
  it('every step a click can be on has its words, in the present tense', () => {
    assert.deepStrictEqual(Object.keys(hostStartStepWords).toSorted(), [...HostStartStep.literals].toSorted())
    for (const words of Object.values(hostStartStepWords)) assert.match(words, /^[A-Z][^.!?]*…$/u, words)
  })

  /**
   * The steps a click says, read off the coordinator's own events once it ends: what every `fleet.watch` was told, in the
   * order it was told, so nothing is sampled from a clock and no step falls between two looks.
   */
  const watching = (here: Effect.Success<ReturnType<typeof machine>>) => PubSub.subscribe(here.coordinator.events)

  const stepsSaid = (subscription: PubSub.Subscription<CoordinatorEvent>) =>
    PubSub.takeUpTo(subscription, 256).pipe(
      Effect.map(events =>
        events
          .filter((event): event is Extract<CoordinatorEvent, { _tag: 'HostStarting' }> => event._tag === 'HostStarting' && event.workerId === desk)
          .map(event => event.step),
      ),
    )

  // 20 s: as above.
  it.live(
    'a click says the step it is on, in order, and says nothing once it ends',
    () =>
      live(
        Effect.gen(function* () {
          const here = yield* machine()
          const queue = yield* watching(here)
          assert.deepStrictEqual(yield* here.kernel.invoke(fleetHostConnect, { host: desk }).pipe(as(person)), { server: desk, started: true })
          // Each step once, in the order the call really does them, and the end last: only the steps it reached.
          assert.deepStrictEqual(yield* stepsSaid(queue), ['reaching', 'starting', 'pairing', null])
          // Nothing stays on the machine once the call ends, whichever way it ends.
          assert.strictEqual(yield* here.coordinator.startingStep(desk), null)
        }),
      ),
    20_000,
  )

  // 20 s: a refusal answers before any step, so no step is ever said.
  it.live(
    'a click that is refused before it starts anything says no step at all',
    () =>
      live(
        Effect.gen(function* () {
          const here = yield* machine()
          yield* here.kernel.invoke(fleetHostSet, { host: desk, takesThreads: false })
          const queue = yield* watching(here)
          const failed = yield* Effect.flip(here.kernel.invoke(fleetHostConnect, { host: desk }).pipe(as(person)))
          assert.strictEqual(failed._tag, 'FleetFailure')
          assert.deepStrictEqual(yield* stepsSaid(queue), [], 'a step that does not happen is never said')
          assert.deepStrictEqual(yield* here.lines('calls'), [])
        }),
      ),
    20_000,
  )

  it.live('the address a machine is paired at is the same after a restart', () =>
    live(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const notrecodePortsFile = path.join(yield* fs.makeTempDirectoryScoped(), 'notrecode-ports.json')
        const origin = Effect.scoped(
          Effect.flatMap(makeTestCoordinator({ leaseTtlMs: 10_000, heartbeatMs: 1_000, notrecodePortsFile }), coordinator => coordinator.notrecodeOrigin(desk)),
        )
        assert.strictEqual(yield* origin, yield* origin)
      }),
    ),
  )
})
