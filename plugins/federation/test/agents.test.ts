import { assert, describe, it } from '@effect/vitest'
import { runsApprove, runsGet, runsList } from '@notrecode/runs'
import { messagesList, messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { builtin } from '@notrecode/runtime'
import { workspaceRoot } from '@notrecode/tools-core/contracts'
import { Cause, Effect, Exit, FileSystem, Path, Queue, Schema, Stream } from 'effect'
import { budgetsPlugin } from '@notrecode/budgets'
import { agentsRemoteDescribe, agentsRemoteEvents, agentsRemoteRun, agentsShare, peersDiscover, sharesAudit } from '../src/contracts.ts'
import { nodeFederationLayer } from '../src/platform.ts'
import { ResourceIds } from '../src/resources.ts'
import { startAgentInstallation } from './agent-installation.ts'
import { as, invocationOf, messageRows, startInstallation, text } from './harness.ts'

const plantedKey = `sk-ant-api03-${'K'.repeat(24)}reply`

const startCaller = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notre-agent-caller-' })
  return yield* startInstallation({ databasePath: path.join(directory, 'a.sqlite') })
})

describe('federation: sharing an agent with another installation', () => {
  it.live(
    "federation.agents.share: alice on A discovers B's agent and runs it; the loop, the model and the reply stay on B; the reply is redacted; observe scope cannot run",
    () =>
      Effect.gen(function* () {
        const b = yield* startAgentInstallation({ name: 'b', turns: [{ text: [`Reviewed. Use ${plantedKey} for staging.`] }] })
        const a = yield* startCaller
        const alice = yield* a.participant('alice')
        const carol = yield* a.participant('carol')

        const shared = yield* b.kernel.invoke(agentsShare, { agent: 'default', with: alice.id, scope: 'invoke' })
        yield* b.kernel.invoke(agentsShare, { agent: 'default', with: carol.id, scope: 'observe' })
        const missing = yield* Effect.flip(b.kernel.invoke(agentsShare, { agent: 'nobody', with: alice.id, scope: 'invoke' }))
        assert.strictEqual(missing._tag, 'ShareTargetMissing')

        const found = yield* a.kernel.invoke(peersDiscover, { url: b.url, kind: 'agent', accept: true }).pipe(as(alice))
        assert.deepStrictEqual(
          found.offers.map(offer => [offer.kind, offer.name]),
          [['agent', 'default']],
        )
        const agent = shared.resource
        const described = yield* a.kernel.invoke(agentsRemoteDescribe, { agent }).pipe(as(alice))
        assert.strictEqual(described.did, shared.agentDid)

        const run = yield* a.kernel.invoke(agentsRemoteRun, { agent, text: 'review the schema change' }).pipe(as(alice))
        assert.strictEqual(run.state, 'completed')
        assert.strictEqual(ResourceIds.ownerOf(run.thread), b.did, 'the owner opened the thread')
        assert.include(run.reply ?? '', 'Reviewed.')
        assert.notInclude(run.reply ?? '', plantedKey)
        assert.include(run.reply ?? '', '[redacted:anthropic-key]')
        const ownerRun = yield* b.kernel.invoke(runsGet, { runId: run.runId })
        assert.strictEqual(ownerRun.kind, 'agent.turn', 'the durable run lives on the owner')

        yield* a.kernel.invoke(peersDiscover, { url: b.url, accept: true }).pipe(as(carol))
        const observer = yield* Effect.flip(a.kernel.invoke(agentsRemoteRun, { agent, text: 'run it anyway' }).pipe(as(carol)))
        assert.strictEqual(observer._tag, 'OperationDenied')
        assert.include(observer._tag === 'OperationDenied' ? observer.reason : '', 'does not include federation.agents.remote.run')

        const audit = yield* b.kernel.invoke(sharesAudit, { resource: agent })
        assert.isTrue(audit.some(entry => entry.outcome === 'allowed' && entry.operation === 'federation.agents.remote.run' && entry.participant === alice.id))
        assert.isTrue(audit.some(entry => entry.outcome === 'denied' && entry.operation === 'federation.agents.remote.run' && entry.participant === carol.id))
      }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
    // A full runtime with the agent loop boots once (~1 s) beside a plain installation.
    15_000,
  )

  it.live(
    "approvals stay with the owner: B's approval guard parks the shared agent's write; nothing is written until B approves",
    () =>
      Effect.gen(function* () {
        const b = yield* startAgentInstallation({
          name: 'b',
          approvals: { defaultMode: 'ask' },
          turns: [{ toolCalls: [{ name: 'fs_write', params: { path: 'from-peer.txt', content: 'written on B' } }] }, { text: ['wrote it'] }],
        })
        const a = yield* startCaller
        const alice = yield* a.participant('alice')
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const shared = yield* b.kernel.invoke(agentsShare, { agent: 'default', with: alice.id, scope: 'invoke' })
        yield* a.kernel.invoke(peersDiscover, { url: b.url, accept: true }).pipe(as(alice))

        const parked = yield* a.kernel.invoke(agentsRemoteRun, { agent: shared.resource, text: 'create from-peer.txt' }).pipe(as(alice))
        assert.strictEqual(parked.state, 'waitingApproval')
        assert.isFalse(yield* fs.exists(path.join(b.workspace, 'from-peer.txt')), 'the guard on B held the write')

        // A follows the parked run from its own installation: events stream back from B until B's journal says it ended.
        const events = yield* Queue.unbounded<Schema.Json, unknown>()
        yield* a.kernel.stream(agentsRemoteEvents, { agent: shared.resource, runId: parked.runId }).pipe(
          Stream.provideService(CurrentInvocation, invocationOf(alice)),
          Stream.runForEach(event => Queue.offer(events, event)),
          Effect.matchEffect({ onFailure: error => Queue.fail(events, error), onSuccess: () => Queue.end(events) }),
          Effect.forkScoped,
        )
        assert.deepInclude(yield* Queue.take(events), { _tag: 'Subscribed', state: 'waitingApproval' })

        const approved = yield* b.kernel.invoke(runsApprove, { runId: parked.runId })
        assert.strictEqual(approved.run.state, 'completed')
        const followed = yield* Stream.runCollect(Stream.fromQueue(events))
        const tags = followed.map(event => (event !== null && typeof event === 'object' && '_tag' in event ? String(event._tag) : ''))
        assert.include(tags, 'RunEnded', 'the journal ended the stream')
        // B's progress crosses as `agent.events` deliveries: the envelope every reader of that operation unwraps.
        const progress = followed.map(event =>
          event !== null && typeof event === 'object' && '_tag' in event && event._tag === 'Delivery' && 'event' in event ? event.event : null,
        )
        assert.include(
          progress.map(event => (event !== null && typeof event === 'object' && '_tag' in event ? String(event._tag) : '')),
          'ToolFinished',
          'the approved write streamed back as it finished on B',
        )
        assert.deepInclude(
          followed.find(event => event !== null && typeof event === 'object' && '_tag' in event && event._tag === 'RunEnded'),
          { state: 'completed' },
        )
        assert.isTrue(
          followed.every(event => !JSON.stringify(event).includes(b.workspace)),
          'B paths are redacted or absent',
        )
        assert.strictEqual(yield* fs.readFileString(path.join(b.workspace, 'from-peer.txt')), 'written on B')
      }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
    15_000,
  )

  it.live(
    "the owner budget: B's zero-token budget refuses a shared agent's run started by A, naming the budget, and B writes nothing",
    () =>
      Effect.gen(function* () {
        const b = yield* startAgentInstallation({
          name: 'b',
          turns: [{ toolCalls: [{ name: 'fs_write', params: { path: 'from-peer.txt', content: 'written on B' } }] }, { text: ['wrote it'] }],
          builtins: [
            builtin({
              id: 'budgets',
              description: 'Budgets, with a zero-token installation budget.',
              enabledByDefault: true,
              config: Schema.Struct({}),
              plugins: () => [budgetsPlugin({ budgets: [{ id: 'no-tokens', scope: 'installation', metric: 'tokens', window: 'day', limit: 0 }] })],
            }),
          ],
        })
        const a = yield* startCaller
        const alice = yield* a.participant('alice')
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const shared = yield* b.kernel.invoke(agentsShare, { agent: 'default', with: alice.id, scope: 'invoke' })
        yield* a.kernel.invoke(peersDiscover, { url: b.url, accept: true }).pipe(as(alice))

        const refused = yield* Effect.flip(a.kernel.invoke(agentsRemoteRun, { agent: shared.resource, text: 'create from-peer.txt' }).pipe(as(alice)))
        assert.strictEqual(refused._tag, 'OperationDenied')
        assert.include(refused._tag === 'OperationDenied' ? refused.reason : '', 'budget no-tokens', 'the reason names the budget, not a generic denial')

        assert.isFalse(yield* fs.exists(path.join(b.workspace, 'from-peer.txt')), "the budget held the run's write")
        assert.deepStrictEqual(yield* b.kernel.invoke(runsList, {}), [], 'B started no run')
        // The request text is all B stores: a refused turn adds no run, no tool call and no answer.
        assert.deepStrictEqual(
          (yield* messageRows(b.databasePath)).map(row => row.seq),
          [1],
          'B holds the refused request and nothing the run would have written',
        )
      }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
    15_000,
  )

  it.live(
    "VT1: the agent loop runs on B for A's thread: B's tools write in B's workspace, the thread and every message stay in A's database",
    () =>
      Effect.gen(function* () {
        const b = yield* startAgentInstallation({
          name: 'b',
          turns: [{ toolCalls: [{ name: 'fs_write', params: { path: 'remote-loop.txt', content: 'loop ran on B' } }] }, { text: ['done on B'] }],
        })
        const a = yield* startCaller
        const alice = yield* a.participant('alice')
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const shared = yield* b.kernel.invoke(agentsShare, { agent: 'default', with: alice.id, scope: 'invoke' })
        yield* a.kernel.invoke(peersDiscover, { url: b.url, accept: true }).pipe(as(alice))

        const thread = yield* a.kernel.invoke(threadsCreate, { title: 'remote loop' }).pipe(as(alice))
        const resource = ResourceIds.of({ owner: a.did, thread: thread.id })
        yield* a.kernel.invoke(messagesSend, { thread: resource, parts: [text('write remote-loop.txt')] }).pipe(as(alice))

        const run = yield* a.kernel.invoke(agentsRemoteRun, { agent: shared.resource, thread: resource }).pipe(as(alice))
        const ownerRun = yield* b.kernel.invoke(runsGet, { runId: run.runId })
        assert.strictEqual(run.state, 'completed', ownerRun.reason ?? undefined)
        assert.strictEqual(run.thread, resource)
        assert.strictEqual(run.reply, 'done on B')
        assert.strictEqual(yield* fs.readFileString(path.join(b.workspace, 'remote-loop.txt')), 'loop ran on B', "B's tool ran in B's workspace")

        const page = yield* a.kernel.invoke(messagesList, { thread: resource }).pipe(as(alice))
        assert.deepStrictEqual(
          page.messages.map(message => (message.author.id === alice.id ? 'alice' : message.author.id === shared.agentDid ? 'agent' : message.author.id)),
          ['alice', 'agent', 'agent', 'agent'],
          'the request, the tool call, its result and the answer, all on A',
        )
        assert.strictEqual((yield* messageRows(a.databasePath)).length, page.messages.length)
        assert.deepStrictEqual(yield* messageRows(b.databasePath), [], 'B stores no message of the thread')
        assert.strictEqual(ownerRun.threadId, resource, 'the durable turn on B names A’s thread')
      }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
    15_000,
  )

  it.live("an installation's folder serves a thread hosted elsewhere; a thread it hosts without a folder is refused, by its id or its address", () =>
    Effect.gen(function* () {
      const b = yield* startAgentInstallation({ name: 'b', turns: [] })
      const a = yield* startCaller
      const rootOf = (thread: string) =>
        b.kernel.invoke(workspaceRoot, {}).pipe(
          withInvocation({ participant: { id: 'local', kind: 'human' }, scope: { thread, project: '/named/by/the/caller' }, correlationId: 'root' }),
          Effect.exit,
          Effect.map(exit => (Exit.isSuccess(exit) ? exit.value.root : String(Cause.squash(exit.cause)))),
        )

      assert.strictEqual(yield* rootOf(ResourceIds.of({ owner: a.did, thread: 'elsewhere' })), b.workspace, 'never the folder the caller named')
      assert.include(yield* rootOf('unrecorded'), 'WorkspaceRootMissing')
      assert.include(yield* rootOf(ResourceIds.of({ owner: b.did, thread: 'unrecorded' })), 'WorkspaceRootMissing')
    }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
  )
})
