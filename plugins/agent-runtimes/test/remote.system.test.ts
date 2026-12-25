import * as NodeCrypto from '@effect/platform-node/NodeCrypto'
import * as NodeServices from '@effect/platform-node/NodeServices'
import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { assert, describe, it } from '@effect/vitest'
import { agentInterrupt, agentRun } from '@notrecode/agent-loop'
import { fleetEnroll, runWorker } from '@notrecode/fleet'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import { usageReport } from '@notrecode/runtime-contracts/usage'
import type { Runtime } from '@notrecode/runtime'
import { runsGet, runsList, runsWatch } from '@notrecode/runs'
import { messagesList, messagesSend, messagesWatch, RemoteStalls, remoteStallPartKind, threadsCreate } from '@notrecode/threads/contracts'
import { Deferred, Effect, Fiber, FileSystem, Layer, Option, Path, type Scope, Stream } from 'effect'
import { agentExternalAccount } from '@notrecode/agent-runtime-contracts/accounts'
import { vibeDefaultModel } from '../src/index.ts'
import { scratch, session, sessionMarkers, type RuntimeMode } from './harness.ts'
import { hostedTestFleetPlugin } from '@notrecode/fleet/testing'

/**
 * A worker runs the fake CLI on this machine through a real loopback WebSocket and a real snapshot, so a loaded machine
 * can spend seconds starting the worker and the child. The deadline bounds a hung run; it asserts nothing about speed.
 */
const deadline = 20_000

/** The CLI profile the leased account names: a path on the worker, which the fake CLI only prints. */
const workerProfile = '/srv/notrecode/w1/claude'

/** A stand-in ai-accounts: every turn leases an account whose CLI profile lives on worker `w1`. */
const accountOnWorker = definePlugin({
  id: 'test-account-on-worker',
  version: '1.0.0',
  operations: [agentExternalAccount],
  setup: Effect.succeed([
    contribute(agentExternalAccount).impl({
      name: 'account-on-worker',
      strength: 'normal',
      run: () => Effect.succeed({ account: 'claude-w1', environment: { CLAUDE_CONFIG_DIR: workerProfile, VIBE_HOME: workerProfile }, host: 'w1' }),
    }),
  ]),
})

/** Provides a plugin's setup services from the test entry point, as the real CLI does at boot. */
const withSpawner = <R>(plugin: Plugin<R>, services: Layer.Layer<R>): Plugin<never> =>
  definePlugin({
    id: plugin.id,
    version: plugin.version,
    operations: plugin.operations ?? [],
    setup: Effect.flatMap(Layer.build(services), context => Effect.provide(plugin.setup, context)),
  })

const platformLayer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layerDigest, NodeCrypto.layerSecureRandom, NodeSocket.layerWebSocketConstructor)

const live = (name: string, test: () => Effect.Effect<void, unknown, Scope.Scope | NodeServices.NodeServices>, timeout: number) =>
  it.live(name, () => Effect.scoped(test()).pipe(Effect.provide(platformLayer)), timeout)

type Scratch = Awaited<Effect.Success<typeof scratch>>
type SessionUse = (dirs: Scratch) => Effect.Effect<void, unknown, Kernel | Runtime | NodeServices.NodeServices>

/** A runtime that hosts the fleet coordinator, a leased account on `w1`, and a real worker joined to that coordinator. */
const withWorker = (mode: RuntimeMode, use: SessionUse, runtimeOptions?: { readonly remoteTurnTimeoutMs?: number; readonly remoteStallMs?: number }) =>
  Effect.gen(function* () {
    const dirs = yield* scratch
    yield* session(
      {
        ...dirs,
        mode,
        runtimeOptions,
        plugins: [withSpawner(hostedTestFleetPlugin({ listen: { host: '127.0.0.1', port: 0 } }), NodeServices.layer), accountOnWorker],
      },
      use(dirs),
    )
  })

const joinWorker = (home: string) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const path = yield* Path.Path
    const enrollment = yield* kernel.invoke(fleetEnroll, {})
    const joined = yield* Deferred.make<void>()
    const workerHome = path.join(home, 'worker')
    // Detached on purpose: the worker outlives this helper's scope and the test interrupts it once it is done.
    const fiber = yield* Effect.forkDetach(
      Effect.scoped(
        runWorker({
          url: enrollment.url,
          token: enrollment.token,
          workerId: 'w1',
          homeDirectory: workerHome,
          onJoined: Deferred.succeed(joined, undefined),
        }),
      ).pipe(Effect.provide(platformLayer)),
    )
    yield* Deferred.await(joined).pipe(Effect.timeout('10 seconds'))

    return { workerHome, fiber }
  })

describe.concurrent('turns on the worker that holds the account', () => {
  live(
    'a message too long for the command line of a CLI there is refused before the turn starts, and says what to do',
    () =>
      withWorker('vibe', dirs =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const fs = yield* FileSystem.FileSystem
          const worker = yield* joinWorker(dirs.home)
          yield* fs.writeFileString(`${dirs.workspace}/README.md`, '# fixture\n')
          yield* Effect.gen(function* () {
            const thread = yield* kernel.invoke(threadsCreate, { title: 'remote turn' })
            yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'x'.repeat(200_000) }] })
            const started = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'vibe', wait: true })
            assert.strictEqual(started.state, 'failed')
            const reason = (yield* kernel.invoke(runsGet, { runId: started.runId })).reason ?? ''
            assert.include(reason, 'this message is 200000 characters, more than vibe takes on a worker, so the turn was not started')
            assert.include(reason, 'Send it to Claude Code or OpenCode')
            assert.deepStrictEqual(yield* fs.readDirectory(`${worker.workerHome}/runs`), [], 'nothing was sent to the worker')
          }).pipe(Effect.ensuring(Fiber.interrupt(worker.fiber)))
        }),
      ),
    deadline,
  )

  live(
    'the CLI runs in the worker snapshot with the leased profile, and the run records where it ran',
    () =>
      withWorker('claude', dirs =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const fs = yield* FileSystem.FileSystem
          const worker = yield* joinWorker(dirs.home)
          const workerHome = worker.workerHome
          // A workspace always has files; the fake CLI's snapshot must carry the thread's content to the worker.
          yield* fs.writeFileString(`${dirs.workspace}/README.md`, '# fixture\n')
          yield* Effect.gen(function* () {
            const thread = yield* kernel.invoke(threadsCreate, { title: 'remote turn' })
            yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'read the readme' }] })
            const started = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code', wait: true })
            const detail = yield* kernel.invoke(runsGet, { runId: started.runId })
            assert.strictEqual(started.state, 'completed', detail.reason ?? '')
            const page = yield* kernel.invoke(messagesList, { thread: thread.id, limit: 200 })
            const text = page.messages
              .flatMap(message => message.parts)
              .flatMap(part => (part._tag === 'Text' ? [part.text] : []))
              .join('\n')
            // The CLI's cwd is the worker's materialized snapshot, not the coordinator's thread workspace.
            const realWorkerHome = yield* fs.realPath(workerHome)
            assert.include(text, `cwd:${realWorkerHome}/runs/`)
            assert.notInclude(text, `cwd:${dirs.workspace}`)
            // PWD names the same directory: a CLI that reads it instead of its own cwd must not start in the worker's own.
            assert.include(text, `pwd:${workerHome}/runs/`)
            assert.notInclude(text, `pwd:${dirs.workspace}`)
            // The lease named a profile the CLI on the worker reads; the environment carried it there.
            assert.include(text, `profile:${workerProfile}`)
            assert.deepInclude((yield* kernel.invoke(runsGet, { runId: started.runId })).output, { ranOn: 'w1' })
          }).pipe(Effect.ensuring(Fiber.interrupt(worker.fiber)))
        }),
      ),
    deadline,
  )

  live(
    'a remote turn edits files in the worker snapshot and the edits are visible in the local workspace',
    () =>
      withWorker('claude', dirs =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const fs = yield* FileSystem.FileSystem
          const worker = yield* joinWorker(dirs.home)
          yield* fs.writeFileString(`${dirs.workspace}/README.md`, '# fixture\n')
          yield* Effect.gen(function* () {
            const thread = yield* kernel.invoke(threadsCreate, { title: 'remote edit' })
            yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'edit-me' }] })
            const started = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code', wait: true })
            const detail = yield* kernel.invoke(runsGet, { runId: started.runId })
            assert.strictEqual(started.state, 'completed', detail.reason ?? '')
            // The CLI ran in the worker's snapshot and wrote there: the file it created has to arrive here…
            const notes = yield* fs.readFileString(`${dirs.workspace}/NOTES.md`).pipe(Effect.orElseSucceed(() => '<the turn did not write NOTES.md back>'))
            assert.include(notes, 'edited on the worker')
            // …and its edit to a file this workspace already had has to arrive too, not just the new one.
            const readme = yield* fs.readFileString(`${dirs.workspace}/README.md`)
            assert.include(readme, 'appended on the worker')
          }).pipe(Effect.ensuring(Fiber.interrupt(worker.fiber)))
        }),
      ),
    deadline,
  )

  live(
    'agent.interrupt on a remote turn records the cancel and kills the worker process group',
    () =>
      withWorker('hang', dirs =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const path = yield* Path.Path
          const worker = yield* joinWorker(dirs.home)
          yield* FileSystem.FileSystem.pipe(Effect.flatMap(fs => fs.writeFileString(`${dirs.workspace}/README.md`, '# fixture\n')))
          yield* Effect.gen(function* () {
            const thread = yield* kernel.invoke(threadsCreate, { title: 'remote hang' })
            yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'work forever' }] })
            const started = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code' })
            const working = yield* kernel.stream(messagesWatch, { thread: thread.id }).pipe(
              Stream.filter(event => event._tag === 'Delta' && event.message.parts.some(part => part._tag === 'Text' && part.text.includes('working'))),
              Stream.runHead,
              Effect.timeout('10 seconds'),
            )
            assert.isTrue(working._tag === 'Some', 'the worker streamed the CLI output before the interrupt')
            // The worker materialized the snapshot it ran the CLI in: a local turn would leave its runs directory empty.
            const runs = yield* FileSystem.FileSystem.pipe(Effect.flatMap(fs => fs.readDirectory(path.join(worker.workerHome, 'runs'))))
            assert.isAbove(runs.length, 0, 'the worker ran the turn in its own snapshot')
            yield* kernel.invoke(agentInterrupt, { runId: started.runId })
            const cancelled = yield* kernel.stream(runsWatch, { runId: started.runId }).pipe(
              Stream.filter(event => event.event._tag === 'Lifecycle' && event.event.state === 'cancelled'),
              Stream.runHead,
              Effect.timeout('10 seconds'),
            )
            assert.isTrue(cancelled._tag === 'Some', 'the run ends cancelled')
          }).pipe(Effect.ensuring(Fiber.interrupt(worker.fiber)))
        }),
      ),
    deadline,
  )

  live(
    'a remote turn with no output for remoteStallMs posts a stall line that names the worker and the next step',
    () =>
      withWorker(
        'hang',
        dirs =>
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const worker = yield* joinWorker(dirs.home)
            yield* FileSystem.FileSystem.pipe(Effect.flatMap(fs => fs.writeFileString(`${dirs.workspace}/README.md`, '# fixture\n')))
            yield* Effect.gen(function* () {
              const thread = yield* kernel.invoke(threadsCreate, { title: 'remote stall' })
              yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'work forever' }] })
              const started = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code' })
              const stalled = yield* kernel.stream(messagesWatch, { thread: thread.id }).pipe(
                Stream.flatMap(event =>
                  event._tag === 'Delta' ? Stream.fromIterable(event.message.parts.flatMap(part => (part._tag === 'Extension' ? [part] : []))) : Stream.empty,
                ),
                Stream.filter(part => part.kind === remoteStallPartKind),
                Stream.runHead,
                Effect.timeout('10 seconds'),
              )
              assert.isTrue(stalled._tag === 'Some', 'a silent remote turn says so in the thread')
              const stall = Option.flatMap(stalled, part => Option.fromNullishOr(RemoteStalls.decode(part.data)))
              assert.isTrue(Option.isSome(stall))
              const line = RemoteStalls.describe(Option.getOrThrow(stall))
              assert.include(line, 'w1')
              assert.include(line, 'notre fleet workers')
              assert.strictEqual((yield* kernel.invoke(runsGet, { runId: started.runId })).state, 'running', 'the line reports; it stops nothing')
              yield* kernel.invoke(agentInterrupt, { runId: started.runId })
            }).pipe(Effect.ensuring(Fiber.interrupt(worker.fiber)))
          }),
        { remoteStallMs: 300 },
      ),
    deadline,
  )

  live(
    'a remote turn past remoteTurnTimeoutMs fails as a timeout that names the setting, not sign-in',
    () =>
      withWorker(
        'hang',
        dirs =>
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const worker = yield* joinWorker(dirs.home)
            yield* FileSystem.FileSystem.pipe(Effect.flatMap(fs => fs.writeFileString(`${dirs.workspace}/README.md`, '# fixture\n')))
            yield* Effect.gen(function* () {
              const thread = yield* kernel.invoke(threadsCreate, { title: 'remote timeout' })
              yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'work forever' }] })
              const started = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code', wait: true })
              assert.strictEqual(started.state, 'failed')
              const reason = (yield* kernel.invoke(runsGet, { runId: started.runId })).reason ?? ''
              // The worker killed the process group at its limit: the reason says so, and names the setting that raises it.
              assert.include(reason, 'timed out after 1s')
              assert.include(reason, 'remoteTurnTimeoutMs')
              assert.notInclude(reason, 'authenticated')
            }).pipe(Effect.ensuring(Fiber.interrupt(worker.fiber)))
          }),
        { remoteTurnTimeoutMs: 1_000 },
      ),
    deadline,
  )

  live(
    'a held remote turn joins only a binding it recorded: a matching execution joins it, another worker, account or model is refused without a second process',
    () =>
      withWorker('hang', dirs =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const path = yield* Path.Path
          const worker = yield* joinWorker(dirs.home)
          yield* FileSystem.FileSystem.pipe(Effect.flatMap(fs => fs.writeFileString(`${dirs.workspace}/README.md`, '# fixture\n')))
          yield* Effect.gen(function* () {
            const thread = yield* kernel.invoke(threadsCreate, { title: 'remote claim' })
            yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'work forever' }] })
            const execution = { workerId: 'w1', account: 'claude-w1' }
            const started = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code', execution })
            const working = yield* kernel.stream(messagesWatch, { thread: thread.id }).pipe(
              Stream.filter(event => event._tag === 'Delta' && event.message.parts.some(part => part._tag === 'Text' && part.text.includes('working'))),
              Stream.runHead,
              Effect.timeout('10 seconds'),
            )
            assert.isTrue(working._tag === 'Some', 'the worker runs the bound turn')
            // The same binding joins the turn that already runs: one lease, one CLI, one prompt.
            const joined = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code', execution })
            assert.deepInclude(joined, { runId: started.runId, started: false, state: joined.state })
            assert.isDefined(joined.eventsFrom)
            // A different executor for the same prompt is refused before any second run exists.
            const elsewhere = yield* Effect.flip(
              kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code', execution: { workerId: 'w2', account: 'claude-w1' } }),
            )
            assert.strictEqual(elsewhere._tag, 'AgentLoopFailure')
            assert.include(elsewhere.hint, 'runs.get')
            const otherAccount = yield* Effect.flip(
              kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code', execution: { workerId: 'w1', account: 'claude-w2' } }),
            )
            assert.strictEqual(otherAccount._tag, 'AgentLoopFailure')
            const otherModel = yield* Effect.flip(
              kernel.invoke(agentRun, {
                threadId: thread.id,
                agent: 'claude-code',
                execution: { workerId: 'w1', account: 'claude-w1', model: 'claude-opus-4-1' },
              }),
            )
            assert.strictEqual(otherModel._tag, 'AgentLoopFailure')
            // No second run was claimed and the worker materialized one snapshot: the refusals started nothing.
            const runs = yield* kernel.invoke(runsList, { threadId: thread.id, kind: 'agent.external.claude-code', limit: 10 })
            assert.deepStrictEqual(
              runs.map(run => run.runId),
              [started.runId],
            )
            const snapshots = yield* FileSystem.FileSystem.pipe(Effect.flatMap(fs => fs.readDirectory(path.join(worker.workerHome, 'runs'))))
            assert.strictEqual(snapshots.length, 1, 'one worker snapshot, so one CLI process')
            // The original turn is still the thread's: it finishes as its own run.
            yield* kernel.invoke(agentInterrupt, { runId: started.runId })
            const cancelled = yield* kernel.stream(runsWatch, { runId: started.runId }).pipe(
              Stream.filter(event => event.event._tag === 'Lifecycle' && event.event.state === 'cancelled'),
              Stream.runHead,
              Effect.timeout('10 seconds'),
            )
            assert.isTrue(cancelled._tag === 'Some', 'the joined run ends cancelled as the one turn it is')
          }).pipe(Effect.ensuring(Fiber.interrupt(worker.fiber)))
        }),
      ),
    deadline,
  )

  live(
    'a remote vibe turn keeps the session and usage its report names',
    () =>
      withWorker('vibe', dirs =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const worker = yield* joinWorker(dirs.home)
          yield* FileSystem.FileSystem.pipe(Effect.flatMap(fs => fs.writeFileString(`${dirs.workspace}/README.md`, '# fixture\n')))
          yield* Effect.gen(function* () {
            const thread = yield* kernel.invoke(threadsCreate, { title: 'remote vibe' })
            yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'read the readme' }] })
            const started = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'vibe', wait: true })
            const detail = yield* kernel.invoke(runsGet, { runId: started.runId })
            assert.strictEqual(started.state, 'completed', detail.reason ?? '')
            const page = yield* kernel.invoke(messagesList, { thread: thread.id, limit: 200 })
            // The report wrote on the worker came back: the marker a follow-up turn resumes from, exactly as a local turn's.
            assert.deepStrictEqual(sessionMarkers(page.messages), ['vibe-sess-1'])
            assert.include(
              page.messages
                .flatMap(message => message.parts)
                .flatMap(part => (part._tag === 'Text' ? [part.text] : []))
                .join('\n'),
              `profile:${workerProfile}`,
            )
            // ...and the tokens it spent were recorded, so budgets count a worker turn too.
            const usage = yield* kernel.invoke(usageReport, { groupBy: 'model' })
            assert.deepInclude(
              usage.groups.find(entry => entry.key === vibeDefaultModel),
              {
                calls: 1,
                inputTokens: 100,
                cachedTokens: 10,
                outputTokens: 20,
                costMicros: 1200,
              },
            )
            assert.deepInclude(detail.output, { ranOn: 'w1' })
          }).pipe(Effect.ensuring(Fiber.interrupt(worker.fiber)))
        }),
      ),
    deadline,
  )
})
