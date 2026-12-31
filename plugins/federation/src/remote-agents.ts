import { AgentLoopFailure, agentRun, agentsList, type AgentInfo } from '@notrecode/agent-loop/contracts'
import { type Contribution, contribute, contributeEach, type EachContribution } from '@notrecode/kernel/contribution'
import { type InvokeError, OperationDenied } from '@notrecode/kernel/errors'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import type { Kernel } from '@notrecode/kernel/kernel-service'
import { Clock, Effect, Option, Result, Schema, Stream } from 'effect'
import { FederatedRequest } from './contracts.ts'
import type { PeerError } from './peer-contracts.ts'
import type { Json } from './redaction.ts'
import type { ForwardedThreadCall } from './remote-thread-contracts.ts'
import { ResourceIds } from './resources.ts'

/**
 * Multiplayer M54 (VISION §6 item 33): another installation's agent, written to and followed by its identity
 * (`agent:<handle>@<did>`) from a thread that installation hosts and shares. The agent runs where it lives: its model,
 * accounts, tools and budget are the host's, so a person here never borrows them by copying the agent. What travels is
 * who it is (its name, glyph, tone and description: never its model, prompt or tools), the message written to it (a run
 * on the host, as the person's peer identity, under the host's own guards) and where it works (its whereabouts in the
 * shared thread). Each rides the share's grant: offering and writing to the host's agents is for a co-editor (the share
 * writes in the thread); reading who they are and following them is for anyone the share lets read and watch it.
 * `participants.resolve` and `presence.whereabouts` are selected by id: federation depends on neither plugin.
 */

/** The operations a host answers about its own agents, beside the thread routes (`peers.thread.*`). */
const agentDirectoryOperation = agentsList.id
const agentProfilesOperation = 'participants.resolve'
export const agentRunOperation = agentRun.id
export const agentFollowOperation = 'presence.whereabouts'

const agentPrefix = 'agent:'

/**
 * An agent identity of another installation, `agent:<handle>@<did>`, or the `<handle>@<did>` a composer row targets;
 * `undefined` for anything else (a bare handle is the reader's own agent). A handle has no `@` and a did no `@`, so
 * the split is unambiguous (`AgentIdentity` in the participants plugin).
 */
const peerAgentOf = (id: string): { readonly handle: string; readonly did: string } | undefined => {
  const rest = id.startsWith(agentPrefix) ? id.slice(agentPrefix.length) : id
  const at = rest.indexOf('@')
  if (at <= 0) return undefined
  const did = rest.slice(at + 1)
  return did.startsWith('did:') && !did.includes('@') ? { handle: rest.slice(0, at), did } : undefined
}

/** Who a host's agent is, as its `agents.list` row says: the fields a reader of the thread may learn, and nothing it runs with. */
const PeerAgent = Schema.Struct({
  id: Schema.String,
  name: Schema.optionalKey(Schema.String),
  glyph: Schema.optionalKey(Schema.String),
  tone: Schema.optionalKey(Schema.NullOr(Schema.Int)),
  description: Schema.optionalKey(Schema.String),
  enabled: Schema.optionalKey(Schema.Boolean),
  available: Schema.optionalKey(Schema.Boolean),
})
type PeerAgent = typeof PeerAgent.Type
const decodePeerAgents = Schema.decodeUnknownOption(Schema.Array(PeerAgent))

/**
 * The host's agents list as it leaves: each agent's identity fields only. The model, system prompt, tools, accounts
 * and routes are the host's own business, and a co-editor writing to an agent needs none of them.
 */
const agentDirectoryAnswer = (json: Json): Json =>
  Option.match(decodePeerAgents(json), {
    onNone: () => [],
    onSome: agents =>
      agents.map(agent => ({
        id: agent.id,
        ...(agent.name === undefined ? {} : { name: agent.name }),
        ...(agent.glyph === undefined ? {} : { glyph: agent.glyph }),
        ...(agent.tone === undefined ? {} : { tone: agent.tone }),
        ...(agent.description === undefined ? {} : { description: agent.description }),
        ...(agent.enabled === undefined ? {} : { enabled: agent.enabled }),
        ...(agent.available === undefined ? {} : { available: agent.available }),
      })),
  })

/** A host's agent as a row of this installation's `agents.list`: its id is its identity's `<handle>@<did>`, so a pick writes the identity. */
const asListed = (agent: PeerAgent, did: string): AgentInfo => ({
  id: `${agent.id}@${did}`,
  name: agent.name ?? agent.id,
  ...(agent.glyph === undefined ? {} : { glyph: agent.glyph }),
  ...(agent.tone === undefined || (agent.tone !== null && (agent.tone < 0 || agent.tone > 5)) ? {} : { tone: agent.tone }),
  description: agent.description ?? '',
  // It runs on its own installation: nothing here names what it runs with.
  model: null,
  systemPrompt: '',
  tools: [],
  approvalMode: 'inherit',
  maxSteps: null,
  isDefault: false,
})

const JsonObject = Schema.Record(Schema.String, Schema.Json)
const decodeJsonObject = Schema.decodeUnknownOption(JsonObject)
const ResolveInput = Schema.Struct({ ids: Schema.Array(Schema.String) })
const decodeResolveInput = Schema.decodeUnknownOption(ResolveInput)
const ResolveAnswer = Schema.Struct({ profiles: Schema.Array(JsonObject) })
const decodeResolveAnswer = Schema.decodeUnknownOption(ResolveAnswer)
const FollowInput = Schema.Struct({ participant: Schema.String, thread: Schema.optionalKey(Schema.String) })
const decodeFollowInput = Schema.decodeUnknownOption(FollowInput)

/** What the host prepares for one of these calls: its own operation and input, and how its answer leaves. */
export interface PreparedAgentCall {
  readonly operation: string
  readonly input: Record<string, Json>
  readonly answer?: (json: Json) => Json
}

const denied = (operation: string, reason: string, hint: string) => new OperationDenied({ operationId: operation, reason, by: 'federation', hint })

/**
 * Whether the host offers an agent to a co-editor (D134): the ones its own `@` menu offers, so an agent the owner turned
 * off (`enabled: false`) or one this machine cannot run (`available: false`) is neither listed to a peer nor run for one.
 * Locally a turn that names a turned-off agent still runs; a peer has no such say over the host's roster.
 */
const offered = (agent: PeerAgent): boolean => agent.enabled !== false && agent.available !== false

/**
 * The host's side of one call about its agents, after `prepared` checked that it hosts the thread (`thread` is its own
 * id) and decoded the input: `undefined` for any other operation. An identity of another installation is refused here:
 * a host answers for its own agents only, so a peer cannot make it vouch for, or run, anyone else's.
 */
export const hostAgentCall = Effect.fn('host agent call')(function* <R>(options: {
  readonly self: string
  readonly operation: string
  readonly thread: string
  readonly resource: string
  readonly input: Record<string, Json>
  /** The caller's share writes in the thread (`messages.send`): it is offered the roster, not only the agents it names. */
  readonly writes: boolean
  /** The host's own `agents.list` answer, read only for a run: the run must name an agent the roster offers. */
  readonly ownAgents: Effect.Effect<Json, PeerError | InvokeError, R>
}): Effect.fn.Return<PreparedAgentCall | undefined, PeerError | InvokeError, R> {
  const own = (id: string): string | undefined => {
    const peer = peerAgentOf(id)
    if (peer !== undefined) return peer.did === options.self ? peer.handle : undefined
    const bare = id.startsWith(agentPrefix) ? id.slice(agentPrefix.length) : id
    return bare === '' || bare.includes('@') ? undefined : bare
  }
  switch (options.operation) {
    case agentDirectoryOperation: {
      // The roster is offered to write to, so a co-editor (the share sends in the thread) reads the agents the host
      // offers (`offered`). A chip's read names its agents: any share that reads learns those and nothing more, even
      // one turned off since, since the thread already shows its name, never the host's other agents. Decided here, on
      // the host: the caller's own composer check is not a guard.
      const asked = options.input['agents']
      if (!Array.isArray(asked))
        return {
          operation: options.operation,
          input: {},
          answer: json => (options.writes ? agentDirectoryAnswer(Option.getOrElse(decodePeerAgents(json), () => []).filter(offered)) : []),
        }
      const named = new Set(asked.flatMap(id => (typeof id === 'string' ? [own(id)] : [])))
      return {
        operation: options.operation,
        input: {},
        answer: json => {
          const rows = agentDirectoryAnswer(json)
          return Array.isArray(rows) ? rows.filter(row => typeof row === 'object' && row !== null && !Array.isArray(row) && named.has(String(row['id']))) : []
        },
      }
    }
    case agentProfilesOperation: {
      const ids = Option.getOrUndefined(decodeResolveInput(options.input))?.ids ?? []
      const handles = ids.flatMap(id => {
        const handle = own(id)
        return handle === undefined || !id.startsWith(agentPrefix) ? [] : [handle]
      })
      if (handles.length === 0 || handles.length !== ids.length)
        return yield* denied(
          options.operation,
          "another installation reads the profiles of this installation's own agents here, and nobody else's",
          "ask for agent identities of the installation hosting the thread (agent:<handle>@<its did>); ask each person's own installation for theirs",
        )
      return { operation: options.operation, input: { ids: handles.map(handle => `${agentPrefix}${handle}`) } }
    }
    case agentRunOperation: {
      const named = typeof options.input['agent'] === 'string' ? own(options.input['agent']) : undefined
      if (named === undefined)
        return yield* denied(
          options.operation,
          "another installation runs this installation's own agents on the shared thread, named by handle or identity",
          'name one of the agents agents.list answers for the shared thread',
        )
      // Only an agent the roster offers runs for a peer (D134): one turned off here, or one this installation never
      // had, is refused before any turn starts, whatever the peer's own page offered. An agent an external CLI runtime
      // serves runs when listed: the owner chose to keep it on.
      const roster = Option.getOrElse(decodePeerAgents(yield* options.ownAgents), () => [])
      if (!roster.some(agent => agent.id === named && offered(agent)))
        return yield* denied(
          options.operation,
          `agent ${named} is not one this installation offers to co-editors of the shared thread: it is turned off here, or there is no such agent`,
          'name one of the agents agents.list answers for the shared thread; the owner turns an agent on in their Agents panel',
        )
      // The agent and the message only: the model, account, route and spend are the host's, never the caller's.
      const message = options.input['message']
      const key = options.input['idempotencyKey']
      return {
        operation: options.operation,
        input: {
          threadId: options.thread,
          agent: named,
          ...(message === undefined ? {} : { message }),
          ...(typeof key === 'string' ? { idempotencyKey: key } : {}),
        },
        answer: json => withoutBusOffset(json),
      }
    }
    case agentFollowOperation: {
      const participant = Option.getOrUndefined(decodeFollowInput(options.input))?.participant
      const handle = participant === undefined || !participant.startsWith(agentPrefix) ? undefined : own(participant)
      if (participant === undefined || handle === undefined)
        return yield* denied(
          options.operation,
          "another installation follows this installation's own agents in the shared thread, and nobody else",
          'follow an agent identity of the installation hosting the thread (agent:<handle>@<its did>)',
        )
      // Scoped to the shared thread: following from a peer never reveals the agent's work in another thread here.
      return {
        operation: options.operation,
        input: { participant: `${agentPrefix}${handle}`, thread: options.thread },
        answer: json => followedInResourceTerms(json, { resource: options.resource, thread: options.thread, participant }),
      }
    }
    default:
      return undefined
  }
})

/** The host's bus offset means nothing to a peer: its `agent.events` read goes through the host's route, from now. */
const withoutBusOffset = (json: Json): Json =>
  Option.match(decodeJsonObject(json), {
    onNone: () => json,
    onSome: fields => {
      const { eventsFrom: _offset, ...rest } = fields
      return rest
    },
  })

/**
 * A whereabouts answer as the follower reads it: the agent under the identity they asked by, the shared thread under
 * its resource id, and a move into any other thread of the host's dropped to nowhere (the scope already keeps it out).
 */
const followedInResourceTerms = (json: Json, at: { readonly resource: string; readonly thread: string; readonly participant: string }): Json =>
  Option.match(decodeJsonObject(json), {
    onNone: () => json,
    onSome: fields => {
      const thread = fields['thread']
      const inside = thread === at.thread
      return { ...fields, participant: at.participant, thread: inside ? at.resource : null, focus: inside ? (fields['focus'] ?? null) : null }
    },
  })

export interface AgentRouteOptions {
  readonly self: string
  readonly routeOf: (resource: string) => Effect.Effect<'local' | 'remote'>
  /** The installation a remote thread lives on: its host record's, else its owner's. */
  readonly hostOf: (resource: string) => Effect.Effect<string>
  /** Whether the caller's share of the thread lets them write in it and follow it live. */
  readonly coEditor: (resource: string) => Effect.Effect<boolean, never, Kernel>
  /** A thread hosted by `did` that the caller's share lets them read (and watch), if any. */
  readonly readableThreadOf: (did: string) => Effect.Effect<string | undefined, never, Kernel>
  readonly callPeer: (call: ForwardedThreadCall) => Effect.Effect<Json, PeerError | OperationDenied, Kernel>
  readonly watchPeer: (call: ForwardedThreadCall) => Effect.Effect<Stream.Stream<Json, PeerError | OperationDenied, Kernel>, never, Kernel>
  /** A host answer with its run ids and thread id in resource terms. */
  readonly qualified: (json: Json, resource: string) => Json
}

const encodeRunInput = Schema.encodeSync(Schema.toCodecJson(agentRun.input))
const decodeRunOutput = Schema.decodeUnknownEffect(Schema.toCodecJson(agentRun.output))
const runError = agentRun.error
/** A host's typed refusal of a run, carried back as itself; the contract always declares one, the guard only satisfies its optional type. */
const decodeRunError = (error: unknown) => (runError === undefined ? Option.none() : Schema.decodeUnknownOption(Schema.toCodecJson(runError))(error))

/** How long a host's roster stands for the `@` list: long enough to span typing a name, short enough to see a new agent soon. */
const hostRosterFreshMs = 15_000
/** How long the `@` list waits on a host before it shows this installation's own agents without the host's. */
const hostRosterWaitMs = 3_000
/** Rosters kept at once; past it they are all dropped and read again, rather than grown without end. */
const hostRosterLimit = 256

/** The routes about other installations' agents: on operations federation depends on, and on ones selected by id. */
interface AgentRoutes {
  readonly contributions: ReadonlyArray<Contribution>
  readonly byId: ReadonlyArray<EachContribution>
}

/** The calls a person here makes about another installation's agents, routed to the installation that runs them. */
export const remoteAgentContributions = (options: AgentRouteOptions): AgentRoutes => {
  /**
   * Another installation's agent runs only on a thread that installation hosts and shares with the caller to write in:
   * anywhere else nothing can deliver the message to it, so the run is refused rather than started on a local agent.
   */
  const runRemote = (input: typeof agentRun.input.Type, agent: { readonly handle: string; readonly did: string }) =>
    Effect.gen(function* () {
      const thread = input.threadId
      const remote = (yield* options.routeOf(thread)) === 'remote'
      if (!remote || (yield* options.hostOf(thread)) !== agent.did)
        return yield* denied(
          agentRun.id,
          `agent:${agent.handle}@${agent.did} runs on its own installation, which does not host this thread`,
          'write to another installation’s agent from a thread that installation shares with you; here, name one of your own agents',
        )
      if (!(yield* options.coEditor(thread)))
        return yield* denied(
          agentRun.id,
          'writing to the agent of the installation hosting this thread takes a share that writes in it and follows it live',
          'ask the owner for a share that includes messages.send and messages.watch',
        )
      const answer = yield* options
        .callPeer({
          thread,
          operation: agentRun.id,
          input: encodeRunInput({
            threadId: thread,
            agent: agent.handle,
            ...(input.message === undefined ? {} : { message: input.message }),
            ...(input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey }),
          }),
        })
        .pipe(
          Effect.mapError(error =>
            error._tag === 'OperationDenied'
              ? error
              : ((error._tag === 'PeerCallFailed' ? Option.getOrUndefined(decodeRunError(error.error)) : undefined) ??
                new AgentLoopFailure({
                  message: `agent.run could not be answered by the installation running agent:${agent.handle}@${agent.did} (${error._tag})`,
                  hint: 'check that the owner installation runs with the agent loop loaded and shares this thread with you, then retry',
                })),
          ),
        )
      return yield* decodeRunOutput(options.qualified(answer, thread)).pipe(
        Effect.mapError(
          error =>
            new AgentLoopFailure({
              message: `the installation running agent:${agent.handle}@${agent.did} answered agent.run with a value this installation cannot read: ${error.message}`,
              hint: 'both installations must run the same agent contracts; update the lagging one and retry',
            }),
        ),
      )
    })

  /**
   * The host's roster as last read, per caller and thread. The `@` list reads `agents.list` again on every key, and
   * this installation's own agents wait on the host's answer: without it each key would be a round trip to the host,
   * and a slow host would hold back the local rows every time rather than once in a while.
   */
  const hostRosters = new Map<string, { readonly at: number; readonly rows: ReadonlyArray<AgentInfo> }>()

  /** The host's agents for a composer in its shared thread, as rows of this list; a host that cannot answer adds none. */
  const hostAgents = (thread: string) =>
    Effect.gen(function* () {
      if ((yield* options.routeOf(thread)) !== 'remote' || !(yield* options.coEditor(thread))) return []
      const key = `${(yield* CurrentInvocation).participant.id}\u0000${thread}`
      const now = yield* Clock.currentTimeMillis
      const kept = hostRosters.get(key)
      if (kept !== undefined && now - kept.at < hostRosterFreshMs) return kept.rows
      const did = yield* options.hostOf(thread)
      const answer = yield* Effect.result(
        options.callPeer({ thread, operation: agentDirectoryOperation, input: {} }).pipe(Effect.timeoutOption(hostRosterWaitMs)),
      )
      // A host that does not answer is remembered as answering none, so the next keys do not wait on it again.
      if (Result.isFailure(answer) || Option.isNone(answer.success))
        yield* Effect.logWarning("a shared thread's composer lists no agents of its host; the host did not answer", {
          cause: Result.isFailure(answer) ? answer.failure : `no answer within ${hostRosterWaitMs}ms`,
        })

      const rows =
        Result.isFailure(answer) || Option.isNone(answer.success)
          ? []
          : Option.getOrElse(decodePeerAgents(answer.success.value), () => [])
              .filter(agent => agent.enabled !== false && agent.available !== false)
              .map(agent => asListed(agent, did))
      if (hostRosters.size >= hostRosterLimit) hostRosters.clear()
      hostRosters.set(key, { at: now, rows })
      return rows
    })

  /**
   * The agents of other installations a caller names by identity (a chip's targets), each read from its installation
   * through a thread it shares with the caller to read. One no share reaches, or whose host does not answer, is left
   * out: the chip draws it as gone, as it draws an agent this installation no longer has.
   */
  const namedAgents = (ids: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const byDid = new Map<string, Set<string>>()
      for (const id of ids) {
        const peer = peerAgentOf(id)
        if (peer === undefined || peer.did === options.self) continue
        byDid.set(peer.did, (byDid.get(peer.did) ?? new Set()).add(peer.handle))
      }
      const read = yield* Effect.forEach(
        byDid,
        ([did, handles]) =>
          Effect.gen(function* () {
            const thread = yield* options.readableThreadOf(did)
            if (thread === undefined) return []
            // The handles asked: a host answers a share that only reads for these alone (`hostAgentCall`).
            const answer = yield* Effect.result(options.callPeer({ thread, operation: agentDirectoryOperation, input: { agents: [...handles] } }))
            if (Result.isFailure(answer)) {
              yield* Effect.logWarning("another installation's agents named here were not read; their installation did not answer", { cause: answer.failure })
              return []
            }

            return Option.getOrElse(decodePeerAgents(answer.success), () => [])
              .filter(agent => handles.has(agent.id))
              .map(agent => asListed(agent, did))
          }),
        { concurrency: 4 },
      )

      return read.flat()
    })

  /**
   * Profiles of other installations' agents, read from each one through a thread it shares with the caller and merged
   * into the answer this installation gave: the name, initials and agent face are the host's; the caller's own nickname
   * for the agent still wins. A host that cannot answer leaves the local answer (the handle, no glyph), as before.
   * `undefined` when no asked id names another installation's agent: the local answer stands as it came.
   */
  const withPeerProfiles = (ids: ReadonlyArray<string>, local: typeof ResolveAnswer.Type) =>
    Effect.gen(function* () {
      const byDid = new Map<string, Array<string>>()
      for (const id of ids) {
        const peer = id.startsWith(agentPrefix) ? peerAgentOf(id) : undefined
        if (peer === undefined || peer.did === options.self) continue
        byDid.set(peer.did, [...(byDid.get(peer.did) ?? []), id])
      }
      if (byDid.size === 0) return undefined
      const learned = new Map<string, Record<string, Json>>()
      yield* Effect.forEach(
        byDid,
        ([did, asked]) =>
          Effect.gen(function* () {
            const thread = yield* options.readableThreadOf(did)
            if (thread === undefined) return
            const unique = [...new Set(asked)]
            const read = yield* Effect.result(options.callPeer({ thread, operation: agentProfilesOperation, input: { ids: unique } }))
            if (Result.isFailure(read)) return
            const profiles = Option.getOrUndefined(decodeResolveAnswer(read.success))?.profiles ?? []
            for (const [index, profile] of profiles.entries()) {
              const id = unique[index]
              if (id !== undefined) learned.set(id, profile)
            }
          }),
        { concurrency: 4, discard: true },
      )

      const profiles = local.profiles.map(profile => {
        const participant = typeof profile['participant'] === 'string' ? profile['participant'] : ''
        const remote = learned.get(participant)
        const peer = peerAgentOf(participant)
        if (remote === undefined || peer === undefined) return profile
        const agent = decodeJsonObject(remote['agent'] ?? null)
        const nicknamed = typeof profile['nickname'] === 'string' && profile['nickname'] !== ''
        return {
          ...profile,
          installation: peer.did,
          ...(nicknamed ? {} : pick(remote, ['name', 'initials', 'color', 'avatar'])),
          defaultName: typeof remote['defaultName'] === 'string' ? remote['defaultName'] : profile['defaultName'],
          agent: Option.isNone(agent) ? (profile['agent'] ?? null) : { ...agent.value, identity: participant, handle: peer.handle },
        }
      })
      return { ...local, profiles }
    })

  /** The asked identities that name this installation's own agents, answered as those agents under the identity. */
  const selfNamed = (listed: ReadonlyArray<(typeof agentsList.output.Type)[number]>, ids: ReadonlyArray<string>) =>
    ids.flatMap(id => {
      const peer = peerAgentOf(id)
      const agent = peer === undefined || peer.did !== options.self ? undefined : listed.find(each => each.id === peer.handle)
      return agent === undefined ? [] : [{ ...agent, id }]
    })

  return {
    contributions: [
      contribute(agentsList).around({
        name: 'remote-agents.list',
        band: 'outermost',
        wrap: next => input =>
          Effect.gen(function* () {
            const listed = yield* next(input)
            if (Option.isSome(yield* Effect.serviceOption(FederatedRequest))) return listed
            // A peer's message names this installation's agent by its identity (`<handle>@<own did>`): its chip here
            // reads the agent this installation knows by its handle.
            const own = [...listed, ...selfNamed(listed, input.agents ?? [])]
            const offered = input.thread === undefined || input.thread === '' ? [] : yield* hostAgents(input.thread)
            const offeredIds = new Set(offered.map(agent => agent.id))
            const named = yield* namedAgents((input.agents ?? []).filter(id => !offeredIds.has(id)))

            const peers = [...offered, ...named]
            return peers.length === 0 ? own : [...own, ...peers]
          }),
      }),
      contribute(agentRun).around({
        name: 'remote-agent.run',
        band: 'outermost',
        wrap: next => input =>
          Effect.gen(function* () {
            const agent = input.agent === undefined ? undefined : peerAgentOf(input.agent)
            if (agent === undefined) return yield* next(input)
            // This installation's own agent named by its identity: the loop knows it by its handle.
            if (agent.did === options.self) return yield* next({ ...input, agent: agent.handle })
            return yield* runRemote(input, agent)
          }),
      }),
    ],
    byId: [
      contributeEach({
        select: operation => operation.id === agentProfilesOperation,
        build: () => ({
          phase: 'around',
          name: 'remote-participants.resolve',
          band: 'outermost',
          wrap: next => input =>
            Effect.gen(function* () {
              // SAFETY: `participants.resolve` is a query, so the kernel hands its around an effect; `Next` covers both kinds.
              const answer = yield* next(input) as Effect.Effect<unknown, unknown, Kernel>
              // A peer's own request is answered here: asking another peer back would loop.
              if (Option.isSome(yield* Effect.serviceOption(FederatedRequest))) return answer
              const ids = Option.getOrUndefined(decodeResolveInput(input))?.ids ?? []
              const local = Option.getOrUndefined(decodeResolveAnswer(answer))
              if (local === undefined) return answer
              const merged = yield* withPeerProfiles(ids, local)

              return merged ?? answer
            }),
        }),
      }),
      contributeEach({
        select: operation => operation.id === agentFollowOperation,
        build: operation => ({
          phase: 'around',
          name: 'remote-presence.whereabouts',
          band: 'outermost',
          wrap: next => input =>
            Stream.unwrap(
              Effect.gen(function* () {
                // SAFETY: `presence.whereabouts` is a subscription, so the kernel hands its around a stream; `Next` covers both kinds.
                const local = () => next(input) as Stream.Stream<unknown, unknown, Kernel>
                if (Option.isSome(yield* Effect.serviceOption(FederatedRequest))) return local()
                const followed = Option.getOrUndefined(decodeFollowInput(input))
                const agent = followed === undefined || !followed.participant.startsWith(agentPrefix) ? undefined : peerAgentOf(followed.participant)
                if (followed === undefined || agent === undefined || agent.did === options.self) return local()
                // Followed from a thread its installation hosts and shares: its runs there, read where they run. Followed
                // from any other thread it is nowhere, as before: a follow never jumps to its work in another thread.
                const scoped = followed.thread
                const thread =
                  scoped === undefined
                    ? yield* options.readableThreadOf(agent.did)
                    : ResourceIds.parse(scoped) !== undefined && (yield* options.routeOf(scoped)) === 'remote' && (yield* options.hostOf(scoped)) === agent.did
                      ? scoped
                      : undefined
                if (thread === undefined) return local()
                const stream = yield* options.watchPeer({ thread, operation: operation.id, input: { participant: followed.participant } })

                return stream.pipe(
                  Stream.catchIf(
                    (error): error is PeerError => error._tag !== 'OperationDenied',
                    error =>
                      Stream.fromEffect(
                        Effect.logWarning("following another installation's agent stopped; its host did not answer", { error }).pipe(
                          Effect.as({ participant: followed.participant, thread: null, focus: null } satisfies Json),
                        ),
                      ),
                  ),
                  Stream.map(json => decodeJsonObject(json)),
                  Stream.filter(Option.isSome),
                  Stream.map(fields => fields.value),
                )
              }),
            ),
        }),
      }),
    ],
  }
}

const pick = (from: Record<string, Json>, keys: ReadonlyArray<string>): Record<string, Json> =>
  Object.fromEntries(keys.flatMap(key => (from[key] === undefined ? [] : [[key, from[key]] as const])))
