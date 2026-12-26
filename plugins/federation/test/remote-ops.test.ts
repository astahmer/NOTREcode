import { assert, describe, it } from '@effect/vitest'
import { agentEvents, agentRun, agentSteer, agentInterrupt } from '@notrecode/agent-loop/contracts'
import { contribute } from '@notrecode/kernel/contribution'
import { OperationDenied } from '@notrecode/kernel/errors'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { membersPlugin, orgsCreate } from '@notrecode/members'
import { builtin } from '@notrecode/runtime'
import { type RunSummary, runsApprove, runsGet, runsList, runsWatch } from '@notrecode/runs'
import { threadTitlesBuiltin } from '@notrecode/thread-titles/builtin'
import { threadsGenerateTitle, threadsSuggestTitle } from '@notrecode/thread-titles/contracts'
import { threadTitlesPlugin } from '@notrecode/thread-titles'
import {
  messagesList,
  messagesSend,
  threadsArchive,
  threadsCreate,
  threadsGet,
  threadsModel,
  threadsRename,
  threadsUnarchive,
} from '@notrecode/threads/contracts'
import { Effect, Option, Schema, Stream } from 'effect'
import { Invitation, capabilitiesAccept, capabilitiesGrant, peersCall } from '../src/contracts.ts'
import { nodeFederationLayer } from '../src/platform.ts'
import { RemoteRunIds } from '../src/remote-run-ids.ts'
import { mergeRunPages } from '../src/remote-thread-routes.ts'
import { ResourceIds } from '../src/resources.ts'
import { type AgentInstallationOptions, startAgentInstallation } from './agent-installation.ts'
import { as, invocationOf, overTheWire, text } from './harness.ts'

const ownerKey = 'did:key:z6MkfV3wZk9pQ2mS8JxW1yBb4vQzN7mCkR1s2t3u4v5w6x'
const resource = ResourceIds.of({ owner: ownerKey, thread: 't1' })

interface RaceHost {
  readonly kernel: KernelShape
  readonly thread: string
  readonly alice: Parameters<typeof as>[0]
}

describe('RemoteRunIds', () => {
  it('of and parse round trip an owner-keyed run id; a bare thread resource is not a run', () => {
    const id = RemoteRunIds.of({ resource, runId: 'run_local' })
    assert.strictEqual(id, `${resource}/run/run_local`)
    assert.deepStrictEqual(RemoteRunIds.parse(id), { resource, runId: 'run_local' })
    assert.isUndefined(RemoteRunIds.parse(resource), 'a thread resource names no run')
    assert.isUndefined(RemoteRunIds.parse('run_local'), 'a local run id is not remote')
    assert.isUndefined(RemoteRunIds.parse('notre://z6MkfV3/thread/t1/run/'), 'an empty run id is not a run')
  })

  it('qualify names the thread and every run id in a host answer as resources, and leaves opaque payloads alone', () => {
    const summary = {
      runId: 'run_local',
      kind: 'agent.turn',
      threadId: 't1',
      state: 'waitingApproval',
      reason: null,
      pendingApproval: null,
      pendingWait: null,
      createdAt: 1,
      updatedAt: 2,
      parentRunId: 'parent_local',
    }
    assert.deepStrictEqual(RemoteRunIds.qualify(summary, { resource, localThread: 't1' }), {
      ...summary,
      runId: `${resource}/run/run_local`,
      threadId: resource,
      parentRunId: `${resource}/run/parent_local`,
    })

    const detail = {
      ...summary,
      input: { threadId: 't1', runId: 'inner_local' },
      output: { runId: 'inner_local' },
      pin: { identity: 'abc', plugins: [] },
      activities: [{ name: 'agent.turn', committedAt: 3 }],
    }
    assert.deepStrictEqual(RemoteRunIds.qualify(detail, { resource, localThread: 't1' }), {
      ...detail,
      runId: `${resource}/run/run_local`,
      threadId: resource,
      parentRunId: `${resource}/run/parent_local`,
    })

    // Already-qualified answers are left as they are, so a re-read of a page qualifies twice without nesting.
    const qualifiedOnce = { runId: `${resource}/run/run_local`, threadId: resource, events: [{ runId: `${resource}/run/child` }] }
    assert.deepStrictEqual(RemoteRunIds.qualify(qualifiedOnce, { resource, localThread: 't1' }), qualifiedOnce)
  })
})

describe('mergeRunPages', () => {
  const summary = (runId: string, updatedAt: number): RunSummary => ({
    runId,
    kind: 'agent.turn',
    threadId: resource,
    state: 'completed',
    reason: null,
    pendingApproval: null,
    pendingWait: null,
    createdAt: updatedAt,
    updatedAt,
  })

  it("joins the runs this installation holds with the host's by run id, newest first, within the limit", () => {
    const joined = mergeRunPages({ local: [summary('b', 2)], remote: [summary('a', 3), summary('b', 1)], limit: 10 })
    assert.deepStrictEqual(
      joined.map(run => [run.runId, run.updatedAt]),
      [
        ['a', 3],
        ['b', 2],
      ],
      'the row stored here wins over the host copy of the same run, and the page is newest first',
    )
    assert.deepStrictEqual(
      mergeRunPages({ local: [summary('b', 2)], remote: [], limit: 1 }).map(run => run.runId),
      ['b'],
    )
  })
})

const NoConfig = Schema.Struct({})

/** The refusal a call failed with; a test that expected a denial reads its reason and author. */
const expectDenied = (error: unknown): OperationDenied => {
  if (!Schema.is(OperationDenied)(error)) throw new Error(`expected an OperationDenied, got ${JSON.stringify(error)}`)
  return error
}

/** Every operation a shared thread needs to be read, watched, steered and interrupted; approving is separate by design. */
const threadOperations = ['messages.send', 'messages.list', 'messages.watch', 'peers.thread.read', 'peers.thread.watch', 'peers.thread.act'] as const

const approvingOperations = [...threadOperations, 'peers.thread.approve'] as const

/** Renaming a shared thread on its host: its own grant, which sharing a thread does not include. */
const managingOperations = [...threadOperations, 'peers.thread.manage'] as const

const membersBuiltin = builtin({
  id: 'members',
  description: 'Membership.',
  enabledByDefault: true,
  config: NoConfig,
  plugins: () => [membersPlugin],
})

const TurnInput = Schema.Struct({ threadId: Schema.String })

/**
 * A on its own runtime (agent loop, runs, approvals asking) with a thread shared to bob on B, and one turn parked on the
 * host's approval guard. Both sides run the full runtime: the caller needs runs.* and agent.* registered to route them.
 */
const startShared = (
  options: {
    readonly operations?: ReadonlyArray<string>
    readonly withMembers?: boolean
    readonly hostModel?: string
    readonly bBuiltins?: AgentInstallationOptions['builtins']
    readonly bPlugins?: AgentInstallationOptions['plugins']
  } = {},
) =>
  Effect.gen(function* () {
    const hostDefaults: AgentInstallationOptions = {
      name: 'a',
      approvals: { defaultMode: 'ask' },
      turns: [{ toolCalls: [{ name: 'fs_write', params: { path: 'from-peer.txt', content: 'written on A' } }] }, { text: ['wrote it'] }],
    }
    const hostBase = options.hostModel === undefined ? hostDefaults : { ...hostDefaults, defaultModel: options.hostModel }
    const a = yield* startAgentInstallation(options.withMembers === true ? { ...hostBase, builtins: [membersBuiltin] } : hostBase)
    const b = yield* startAgentInstallation({
      name: 'b',
      turns: [{ text: ['b answered'] }],
      ...(options.bBuiltins === undefined ? {} : { builtins: options.bBuiltins }),
      ...(options.bPlugins === undefined ? {} : { plugins: options.bPlugins }),
    })
    const alice = yield* a.participant('alice')
    const bob = yield* b.participant('bob')

    const thread = yield* a.kernel.invoke(threadsCreate, { title: 'shared' }).pipe(as(alice))
    const shared = ResourceIds.of({ owner: a.did, thread: thread.id })
    const [firstOperation, ...otherOperations] = options.operations ?? threadOperations
    if (firstOperation === undefined) return yield* Effect.die('a share names at least one operation')
    const invitation = yield* a.kernel
      .invoke(capabilitiesGrant, { resource: shared, grantee: bob.id, operations: [firstOperation, ...otherOperations], ttlMs: 3_600_000 })
      .pipe(as(alice))
    yield* b.kernel.invoke(capabilitiesAccept, overTheWire(Invitation, invitation))

    yield* a.kernel.invoke(messagesSend, { thread: thread.id, parts: [text('write from-peer.txt')] }).pipe(as(alice))
    const run = yield* a.kernel.invoke(agentRun, { threadId: thread.id, wait: true }).pipe(as(alice))

    return {
      a,
      b,
      alice,
      bob,
      resource: shared,
      localThread: thread.id,
      runId: run.runId,
      remoteRunId: RemoteRunIds.of({ resource: shared, runId: run.runId }),
    }
  })

describe('federation: runs, approvals, steering and agent events routed to the thread host', () => {
  it.live(
    'runs.list of a shared thread answers the run the host holds, with a resource-keyed run id and thread id',
    () =>
      Effect.gen(function* () {
        const shared = yield* startShared({})
        const listed = yield* shared.b.kernel.invoke(runsList, { threadId: shared.resource }).pipe(as(shared.bob))
        assert.lengthOf(listed, 1)
        const [run] = listed
        assert.strictEqual(run?.runId, shared.remoteRunId)
        assert.strictEqual(run?.threadId, shared.resource)
        assert.strictEqual(run?.state, 'waitingApproval')

        // The run itself never left the host: the caller's own installation stores no run of that thread.
        assert.lengthOf(yield* shared.b.kernel.invoke(runsList, {}).pipe(as(shared.bob)), 0)
        assert.strictEqual((yield* shared.a.kernel.invoke(runsGet, { runId: shared.runId })).threadId, shared.localThread)
      }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
    // Two full installations (agent loop, runs, loopback federation server) and one parked turn.
    15_000,
  )

  it.live(
    'threads.model of a shared thread answers the model it runs on at the host, not the caller’s',
    () =>
      Effect.gen(function* () {
        const shared = yield* startShared({ hostModel: 'scripted/host-only' })
        const remote = yield* shared.b.kernel.invoke(threadsModel, { thread: shared.resource }).pipe(as(shared.bob))
        assert.deepStrictEqual(remote.current, { model: 'scripted/host-only', provider: 'scripted', effort: null })
        assert.deepStrictEqual(
          remote.changes.map(change => [change.reason, change.to.model]),
          [['initial', 'scripted/host-only']],
        )
        assert.isNull(remote.parent, 'the caller records no lineage for a thread it does not host')
      }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
    // Two full installations and one parked turn on the host.
    15_000,
  )

  it.live(
    'runs.get and runs.watch reach the run on the host; the run input stays as the host wrote it',
    () =>
      Effect.gen(function* () {
        const shared = yield* startShared({})
        const detail = yield* shared.b.kernel.invoke(runsGet, { runId: shared.remoteRunId }).pipe(as(shared.bob))
        assert.strictEqual(detail.runId, shared.remoteRunId)
        assert.strictEqual(detail.threadId, shared.resource)
        assert.strictEqual(detail.kind, 'agent.turn')
        assert.strictEqual(detail.state, 'waitingApproval')
        assert.strictEqual(Schema.decodeUnknownSync(TurnInput)(detail.input).threadId, shared.localThread)

        const parked = yield* shared.b.kernel.stream(runsWatch, { runId: shared.remoteRunId }).pipe(
          Stream.provideService(CurrentInvocation, invocationOf(shared.bob)),
          Stream.filter(entry => entry.event._tag === 'Lifecycle' && entry.event.state === 'waitingApproval'),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        )
        assert.strictEqual(parked.runId, shared.remoteRunId, 'watch events name the resource-keyed run')
      }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
    // Two full installations, one parked turn and one live peer subscription.
    15_000,
  )

  it.live(
    'approving a remote run needs peers.thread.approve; without it the owner refuses by capability, with it the run completes',
    () =>
      Effect.gen(function* () {
        const shared = yield* startShared({})
        const refused = expectDenied(yield* Effect.flip(shared.b.kernel.invoke(runsApprove, { runId: shared.remoteRunId }).pipe(as(shared.bob))))
        assert.include(refused.by, 'federation/capability', 'the owner refused the call before it ran anything')
        assert.include(refused.reason, 'peers.thread.approve')
        assert.strictEqual((yield* shared.a.kernel.invoke(runsGet, { runId: shared.runId })).state, 'waitingApproval')

        // The owner grants approving on its own: sharing a thread never includes it.
        const generous = yield* shared.a.kernel
          .invoke(capabilitiesGrant, {
            resource: shared.resource,
            grantee: shared.bob.id,
            operations: [...approvingOperations],
            ttlMs: 3_600_000,
          })
          .pipe(as(shared.alice))
        yield* shared.b.kernel.invoke(capabilitiesAccept, overTheWire(Invitation, generous))

        const approved = yield* shared.b.kernel.invoke(runsApprove, { runId: shared.remoteRunId }).pipe(as(shared.bob))
        assert.strictEqual(approved.recorded, true)
        assert.strictEqual(approved.run.runId, shared.remoteRunId)
        assert.strictEqual(approved.run.state, 'completed')
        const onHost = yield* shared.a.kernel.invoke(runsGet, { runId: shared.runId })
        assert.strictEqual(onHost.state, 'completed', 'the run completed on the installation that holds it')
      }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
    // Two full installations, a refused peer call and an approval that resumes the parked turn.
    15_000,
  )

  it.live(
    'a title generated on a shared thread renames the host with expectedTitle and a meanwhile rename comes back as ThreadTitleRenamedMeanwhile',
    () =>
      Effect.gen(function* () {
        const race = { renameHost: false, nextTitle: 'Model title' }
        let raceHost: RaceHost | undefined
        const racePlugin = definePlugin({
          id: 'test-title-race',
          version: '1.0.0',
          setup: Effect.succeed([
            contribute(threadsSuggestTitle).impl({
              name: 'race',
              overrides: ['thread-titles/model'],
              run: () =>
                Effect.gen(function* () {
                  if (raceHost === undefined) return yield* Effect.die('host not ready')
                  if (race.renameHost)
                    yield* raceHost.kernel
                      .invoke(threadsRename, { thread: raceHost.thread, title: 'Host changed meanwhile' })
                      .pipe(as(raceHost.alice), Effect.orDie)

                  return { title: race.nextTitle, suggestedBy: 'test/race', model: 'test/model', costMicros: 0 }
                }),
            }),
          ]),
        })
        const configuredTitles = builtin({
          ...threadTitlesBuiltin,
          load: async () => [threadTitlesPlugin({ model: { model: 'scripted/default', account: null, effort: null } })],
        })
        const shared = yield* startShared({ bBuiltins: [configuredTitles], bPlugins: [racePlugin] })
        raceHost = { kernel: shared.a.kernel, thread: shared.localThread, alice: shared.alice }
        const generous = yield* shared.a.kernel
          .invoke(capabilitiesGrant, {
            resource: shared.resource,
            grantee: shared.bob.id,
            operations: [...managingOperations],
            ttlMs: 3_600_000,
          })
          .pipe(as(shared.alice))
        yield* shared.b.kernel.invoke(capabilitiesAccept, overTheWire(Invitation, generous))

        const first = yield* shared.b.kernel.invoke(threadsGenerateTitle, { thread: shared.resource }).pipe(as(shared.bob))
        assert.strictEqual(first.title, 'Model title')
        assert.strictEqual(first.outcome, 'renamed')
        assert.strictEqual((yield* shared.a.kernel.invoke(threadsGet, { thread: shared.localThread })).title, 'Model title')

        race.renameHost = true
        race.nextTitle = 'Second title'
        const failed = yield* Effect.flip(shared.b.kernel.invoke(threadsGenerateTitle, { thread: shared.resource }).pipe(as(shared.bob)))
        assert.strictEqual(failed._tag, 'ThreadTitleRenamedMeanwhile', JSON.stringify(failed))
        assert.include(failed.message, 'Host changed meanwhile')
        assert.strictEqual((yield* shared.a.kernel.invoke(threadsGet, { thread: shared.localThread })).title, 'Host changed meanwhile')
      }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
    20_000,
  )

  it.live(
    'renaming a shared thread needs peers.thread.manage; without it the owner refuses, with it the host is renamed',
    () =>
      Effect.gen(function* () {
        const shared = yield* startShared({})
        const refused = expectDenied(
          yield* Effect.flip(shared.b.kernel.invoke(threadsRename, { thread: shared.resource, title: 'Renamed by bob' }).pipe(as(shared.bob))),
        )
        assert.include(refused.by, 'federation', 'the owner refused the rename before it ran anything')
        assert.include(refused.reason, 'peers.thread.manage')
        const untouched = yield* shared.a.kernel.invoke(threadsGet, { thread: shared.localThread })
        assert.strictEqual(untouched.title, 'shared', 'the host thread kept its title')

        // The owner grants managing on its own: sharing a thread never includes it.
        const generous = yield* shared.a.kernel
          .invoke(capabilitiesGrant, {
            resource: shared.resource,
            grantee: shared.bob.id,
            operations: [...managingOperations],
            ttlMs: 3_600_000,
          })
          .pipe(as(shared.alice))
        yield* shared.b.kernel.invoke(capabilitiesAccept, overTheWire(Invitation, generous))

        const renamed = yield* shared.b.kernel.invoke(threadsRename, { thread: shared.resource, title: 'Renamed by bob' }).pipe(as(shared.bob))
        assert.strictEqual(renamed.title, 'Renamed by bob')
        assert.strictEqual(renamed.id, shared.resource, 'the caller reads the resource id it listed')
        const onHost = yield* shared.a.kernel.invoke(threadsGet, { thread: shared.localThread })
        assert.strictEqual(onHost.title, 'Renamed by bob', 'the rename landed on the installation that hosts the thread')
      }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
    // Two full installations, a refused peer call and a rename that lands on the host.
    15_000,
  )

  it.live(
    'archiving a shared thread needs peers.thread.manage; without it the owner refuses, with it the host archives and restores it',
    () =>
      Effect.gen(function* () {
        const shared = yield* startShared({})
        const refused = expectDenied(yield* Effect.flip(shared.b.kernel.invoke(threadsArchive, { thread: shared.resource }).pipe(as(shared.bob))))
        assert.include(refused.by, 'federation', 'the owner refused the archive before it ran anything')
        assert.include(refused.reason, 'peers.thread.manage')
        const open = yield* shared.a.kernel.invoke(threadsGet, { thread: shared.localThread })
        assert.isNull(open.archivedAt, 'the host thread is still open')

        // The owner grants managing on its own: sharing a thread never includes it.
        const generous = yield* shared.a.kernel
          .invoke(capabilitiesGrant, {
            resource: shared.resource,
            grantee: shared.bob.id,
            operations: [...managingOperations],
            ttlMs: 3_600_000,
          })
          .pipe(as(shared.alice))
        yield* shared.b.kernel.invoke(capabilitiesAccept, overTheWire(Invitation, generous))

        const archived = yield* shared.b.kernel.invoke(threadsArchive, { thread: shared.resource }).pipe(as(shared.bob))
        assert.strictEqual(archived.id, shared.resource, 'the caller reads the resource id it listed')
        assert.isNotNull(archived.archivedAt)
        const onHost = yield* shared.a.kernel.invoke(threadsGet, { thread: shared.localThread })
        assert.isNotNull(onHost.archivedAt, 'the archive landed on the installation that hosts the thread')

        const restored = yield* shared.b.kernel.invoke(threadsUnarchive, { thread: shared.resource }).pipe(as(shared.bob))
        assert.strictEqual(restored.id, shared.resource)
        assert.isNull(restored.archivedAt)
        assert.isNull((yield* shared.a.kernel.invoke(threadsGet, { thread: shared.localThread })).archivedAt)
      }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
    // Two full installations, a refused peer call, an archive and a restore that land on the host.
    15_000,
  )

  it.live(
    "agent.steer posts bob's message to the host thread and agent.interrupt cancels the run there",
    () =>
      Effect.gen(function* () {
        const shared = yield* startShared({})
        const steered = yield* shared.b.kernel
          .invoke(agentSteer, { runId: shared.remoteRunId, text: 'look at the flaky test first', mode: 'next-step' })
          .pipe(as(shared.bob))
        assert.strictEqual(steered.runId, shared.remoteRunId)
        assert.strictEqual(steered.delivered, 'next-step', 'the parked turn takes the message at its next step')

        const page = yield* shared.a.kernel.invoke(messagesList, { thread: shared.localThread }).pipe(as(shared.alice))
        const steering = page.messages.filter(message => message.author.id === shared.bob.id)
        assert.lengthOf(steering, 1, "the message was written to the host's thread as bob")
        assert.deepStrictEqual(steering[0]?.parts, [text('look at the flaky test first')])

        const interrupted = yield* shared.b.kernel.invoke(agentInterrupt, { runId: shared.remoteRunId }).pipe(as(shared.bob))
        assert.strictEqual(interrupted.runId, shared.remoteRunId)
        assert.strictEqual(interrupted.state, 'cancelled')
        assert.strictEqual((yield* shared.a.kernel.invoke(runsGet, { runId: shared.runId })).state, 'cancelled')
      }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
    // Two full installations, one steer post on the host thread and one cancel.
    15_000,
  )

  it.live(
    'a run of another thread is refused: the host checks the run belongs to the shared thread it was called on',
    () =>
      Effect.gen(function* () {
        const shared = yield* startShared({})
        const other = yield* shared.a.kernel.invoke(threadsCreate, { title: 'not shared' }).pipe(as(shared.alice))
        yield* shared.a.kernel.invoke(messagesSend, { thread: other.id, parts: [text('elsewhere')] }).pipe(as(shared.alice))
        const otherRun = yield* shared.a.kernel.invoke(agentRun, { threadId: other.id, wait: true }).pipe(as(shared.alice))

        const denied = expectDenied(
          yield* Effect.flip(
            shared.b.kernel
              .invoke(peersCall, {
                resource: shared.resource,
                operation: 'peers.thread.act',
                input: { thread: shared.resource, operation: 'agent.steer', input: { runId: otherRun.runId, text: 'not yours', mode: 'next-step' } },
              })
              .pipe(as(shared.bob)),
          ),
        )
        assert.include(denied.reason, 'belongs to another thread')
        assert.include(denied.by, 'federation')
        const untouched = yield* shared.a.kernel.invoke(messagesList, { thread: other.id }).pipe(as(shared.alice))
        assert.isFalse(
          untouched.messages.some(message => message.author.id === shared.bob.id),
          'nothing was posted to the thread the run belongs to',
        )
      }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
    // Two full installations, a second turn on the host and one hand-crafted peer call.
    15_000,
  )

  it.live(
    'agent.events on a remote thread is answered by its host: a participant without the grant is refused instead of reading locally',
    () =>
      Effect.gen(function* () {
        const shared = yield* startShared({})
        // carol holds no capability on the resource: a locally served stream would simply stay silent, while the routed
        // subscription asks the caller's federation layer for a capability on the resource first.
        const carol = yield* shared.b.participant('carol')
        const refused = yield* shared.b.kernel
          .stream(agentEvents, { threadId: shared.resource })
          .pipe(Stream.provideService(CurrentInvocation, invocationOf(carol)), Stream.runHead, Effect.flip, as(carol))
        const denied = expectDenied(refused)
        assert.include(denied.by, 'federation')
        assert.include(denied.reason, 'no capability for')
      }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
    // Two full installations and one forwarded subscription the host refuses.
    15_000,
  )

  it.live(
    "members on the host decides: a peer that is no member of the organization cannot steer the shared thread's run",
    () =>
      Effect.gen(function* () {
        const shared = yield* startShared({ withMembers: true })
        yield* shared.a.kernel.invoke(orgsCreate, { id: 'team' })

        const denied = expectDenied(
          yield* Effect.flip(shared.b.kernel.invoke(agentSteer, { runId: shared.remoteRunId, text: 'sneak in' }).pipe(as(shared.bob))),
        )
        assert.include(denied.by, 'members/', "the host's membership guard refused the forwarded call")
        assert.strictEqual((yield* shared.a.kernel.invoke(runsGet, { runId: shared.runId })).state, 'waitingApproval')
      }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer)),
    // Two full installations, the members built-in on the host and one refused forwarded call.
    15_000,
  )
})
