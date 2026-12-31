import { type Contribution, contribute } from '@notrecode/kernel/contribution'
import { type InvokeError, type OperationDenied, type WireError } from '@notrecode/kernel/errors'
import { minIdPrefix, resolveIdPrefix } from '@notrecode/kernel/id-prefix'
import { Participants, CurrentInvocation, type Invocation, type Participant, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { activity, runKind } from '@notrecode/runs/authoring'
import {
  type MessageAttachmentFailed,
  type ThreadArchived,
  type ThreadNotFound,
  type ThreadParentRefused,
  type ThreadProjectUnavailable,
  type ThreadsStorageFailure,
  messagesList,
  messagesSend,
  threadsCreate,
} from '@notrecode/threads/contracts'
import { MessagePages } from '@notrecode/threads/message-pages'
import { Clock, Context, Effect, Exit, FileSystem, Match, Option, Path, Schema, Stream } from 'effect'
import {
  FederatedRequest,
  Invitation,
  type SignedCapability,
  capabilitiesAccept,
  capabilitiesGrant,
  capabilitiesRevoke,
  federatedOperations,
} from './contracts.ts'
import { InvalidRecord, ShareTargetMissing, UnknownResource } from './errors.ts'
import type { KeyIdentities, KeyIdentity } from '@notrecode/runtime-contracts/key-identity'
import { PeerClient } from './peer-client.ts'
import { Offer, type PeerOperation, peersAuthorize, peersCall, peersDiscover, peersOffers, peersOperations, peersRedact, peersWatch } from './peer-contracts.ts'
import { Records } from './records.ts'
import type { Json, Redactor } from './redaction.ts'
import type { FederationDeps } from './remote.ts'
import { ResourceIds } from './resources.ts'
import {
  type IssuedShare,
  type SharingError,
  CapabilityIdInvalid,
  RemoteAgent,
  RemoteCommandResult,
  RemoteRun,
  RemoteWorker,
  type ShippedFile,
  SpreadInput,
  SpreadOutput,
  SpreadResult,
  agentsRemoteDescribe,
  agentsRemoteEvents,
  agentsRemoteRun,
  agentsShare,
  federationSpread,
  redactionPreview,
  sharesAudit,
  sharesList,
  sharesRevoke,
  spreadRunKind,
  workersRemoteDescribe,
  workersRemoteRun,
  workersShare,
} from './sharing-contracts.ts'
import type { FederationStore } from './store.ts'
import { runsGet, runsStart, RunStates, runsWatch } from '@notrecode/runs/contracts'
import { StartedKind } from '@notrecode/runtime-contracts/started-kind'

const day = 24 * 60 * 60 * 1_000
const threadGrantTtlMs = 60 * 60 * 1_000

/** How far a shared run's reply read looks back from the thread's end: 3 pages of 20 messages, under 80 kB each. */
const replyPage = 20
const replyPages = 3
const replyPageBytes = 80_000

const agentInvoke = ['federation.agents.remote.describe', 'federation.agents.remote.run', 'federation.agents.remote.events'] as const
const agentObserve = ['federation.agents.remote.describe', 'federation.agents.remote.events'] as const
const workerInvoke = ['workers.remote.describe', 'workers.remote.run'] as const
const workerObserve = ['workers.remote.describe'] as const

/** What peers may call here out of the box; other plugins add theirs with `allowPeerOperations`. */
const builtinPeerOperations: ReadonlyArray<PeerOperation> = [
  ...federatedOperations.map(operation => ({ operation, resourceKind: 'thread', resourceField: 'thread' })),
  { operation: 'threads.get', resourceKind: 'thread', resourceField: 'thread', requires: 'messages.list' },
  // Find in thread rides the read grant: sharing a thread for reading is enough, and grants nothing more by name.
  { operation: 'messages.find', resourceKind: 'thread', resourceField: 'thread', requires: 'messages.list' },
  // Runs, approvals, steering and agent events of a shared thread: each rides the grant for the same thing on messages.*.
  { operation: 'peers.thread.room', resourceKind: 'thread', resourceField: 'thread', requires: 'messages.list' },
  { operation: 'peers.thread.read', resourceKind: 'thread', resourceField: 'thread', requires: 'messages.list' },
  { operation: 'peers.thread.watch', resourceKind: 'thread', resourceField: 'thread', requires: 'messages.watch' },
  { operation: 'peers.thread.act', resourceKind: 'thread', resourceField: 'thread', requires: 'messages.send' },
  // No `requires`: approving is granted by name, so sharing a thread never lets a peer approve its runs.
  { operation: 'peers.thread.approve', resourceKind: 'thread', resourceField: 'thread' },
  // The same for the host side of a rename: its own grant, so sharing a thread never lets a peer rename it.
  { operation: 'peers.thread.manage', resourceKind: 'thread', resourceField: 'thread' },
  ...agentInvoke.map(operation => ({ operation, resourceKind: 'agent', resourceField: 'agent' })),
  ...workerInvoke.map(operation => ({ operation, resourceKind: 'worker', resourceField: 'worker' })),
  { operation: 'peers.offers' },
  // Resource-free: a move asks a target which thread settings it knows before deciding what to leave behind.
  { operation: 'hosting.probe' },
]

const encodeInvitation = Schema.encodeSync(Schema.toCodecJson(Invitation))
const decodeInvitation = Schema.decodeUnknownEffect(Invitation)
const decodeSigned = Schema.decodeUnknownOption(Schema.toCodecJson(Invitation.fields.capability))
const AgentRecord = Schema.Struct({ id: Schema.String, description: Schema.String, model: Schema.NullOr(Schema.String) })
const decodeAgent = Schema.decodeUnknownEffect(AgentRecord)
const AgentRunRecord = Schema.Struct({ runId: Schema.String, state: Schema.String })
const decodeAgentRun = Schema.decodeUnknownEffect(AgentRunRecord)
const WorkerRecord = Schema.Struct({ id: Schema.String, platform: Schema.String, slots: Schema.Number, tools: Schema.Array(Schema.String) })
const decodeWorkers = Schema.decodeUnknownEffect(Schema.Array(WorkerRecord))
const FleetRunRecord = Schema.Struct({
  result: Schema.Struct({
    command: Schema.String,
    status: Schema.String,
    exitCode: Schema.NullOr(Schema.Number),
    stdout: Schema.String,
    stderr: Schema.String,
    durationMs: Schema.Number,
    ranOn: Schema.String,
  }),
})
const decodeFleetRun = Schema.decodeUnknownEffect(FleetRunRecord)
const decodeOffers = Schema.decodeUnknownEffect(Schema.Array(Offer))
const encodeSpreadInput = Schema.encodeSync(Schema.toCodecJson(SpreadInput))
const decodeSpreadOutput = Schema.decodeUnknownOption(Schema.toCodecJson(SpreadOutput))
const decodeRemoteAgent = Schema.decodeUnknownEffect(Schema.toCodecJson(RemoteAgent))
const decodeRemoteRun = Schema.decodeUnknownEffect(Schema.toCodecJson(RemoteRun))
const decodeRemoteWorker = Schema.decodeUnknownEffect(Schema.toCodecJson(RemoteWorker))
const decodeRemoteCommand = Schema.decodeUnknownEffect(Schema.toCodecJson(RemoteCommandResult))
const toJson = Schema.decodeUnknownOption(Schema.Json)
const decodeFields = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Json))

type ThreadFailure = ThreadNotFound | ThreadArchived | ThreadsStorageFailure | MessageAttachmentFailed | ThreadParentRefused | ThreadProjectUnavailable
const threadFailureTags = new Set([
  'ThreadNotFound',
  'ThreadArchived',
  'ThreadsStorageFailure',
  'MessageAttachmentFailed',
  'ThreadParentRefused',
  'ThreadProjectUnavailable',
])

const isThreadFailure = (error: ThreadFailure | InvokeError): error is ThreadFailure => threadFailureTags.has(error._tag)

/** A thread step of a shared run failed: the share's error channel names the thread and keeps the threads hint. */
const threadStep = <A, R>(thread: string, effect: Effect.Effect<A, ThreadFailure | InvokeError, R>): Effect.Effect<A, ShareTargetMissing | InvokeError, R> =>
  Effect.mapError(effect, error =>
    isThreadFailure(error) ? new ShareTargetMissing({ target: thread, reason: describeError(error), hint: error.hint }) : error,
  )

const describeError = (error: { readonly _tag: string }): string => {
  if ('reason' in error && typeof error.reason === 'string') return `${error._tag}: ${error.reason}`
  if ('message' in error && typeof error.message === 'string') return `${error._tag}: ${error.message}`
  return error._tag
}

const wireReason = (error: WireError): string =>
  Match.valueTags(error, {
    OperationFailed: failed => `${failed.operationId} failed: ${JSON.stringify(failed.error).slice(0, 300)}`,
    OperationDenied: denied => `${denied.operationId} denied: ${denied.reason}`,
    ResolutionError: unresolved => unresolved.message,
    ApprovalRequired: other => other._tag,
    InvalidInput: other => other._tag,
    PlanDrift: other => other._tag,
  })

/** An operation of another plugin called by id: its domain failure becomes ShareTargetMissing; kernel errors pass through. */
const byId = <A, R>(operation: string, effect: Effect.Effect<A, WireError, R>): Effect.Effect<A, ShareTargetMissing | InvokeError, R> =>
  Effect.mapError(effect, error =>
    error._tag === 'OperationFailed'
      ? new ShareTargetMissing({ target: operation, reason: wireReason(error), hint: `${operation} refused on the owner installation; see the reason` })
      : error,
  )

const protocol = (target: string) => (error: { readonly message: string }) =>
  new InvalidRecord({
    reason: `the answer for ${target} does not decode: ${error.message}`,
    hint: 'both installations must run the same federation contract; update the lagging one',
  })

/** A peer's request context must not make host-side work route back out as a peer: it runs as this installation's own work. */
export class OwnWork {
  static readonly of = <A, E>(effect: Effect.Effect<A, E, Kernel>): Effect.Effect<A, E, Kernel> =>
    Effect.updateContext(effect, (context: Context.Context<Kernel>) => Context.omit(FederatedRequest)(context))

  static readonly stream = <A, E>(stream: Stream.Stream<A, E, Kernel>): Stream.Stream<A, E, Kernel> =>
    Stream.updateContext(stream, (context: Context.Context<Kernel>) => Context.omit(FederatedRequest)(context))
}

const agentParticipant = (agent: string, onBehalfOf: Participant): Participant => ({ id: `agent:${agent}`, kind: 'agent', onBehalfOf })

const skippedDirectories = new Set(['node_modules', '.git', '.jj', 'dist', '.turbo'])
const maxShippedBytes = 8 * 1024 * 1024

/**
 * A share audit row is a security record, but a storage failure must not change the answer the checks already reached:
 * the gap is logged as a warning (one line in `notre traces`), never dropped and never turned into a defect.
 */
const auditFailure = Effect.ignore({ log: 'Warn', message: 'federation audit write failed' })

export interface SharingOptions {
  readonly self: KeyIdentity
  readonly store: FederationStore
  readonly deps: FederationDeps
  readonly identities: KeyIdentities['Service']
  readonly redactor: Redactor
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
}

/** Agents, workers, discovery, audit, redaction and the cross-installation run, on top of grants and peer calls. */
export const sharingContributions = (options: SharingOptions): ReadonlyArray<Contribution> => {
  const { self, store, deps, identities, redactor, fs, path } = options
  const now = Clock.currentTimeMillis

  const owned = (resource: string, kind: string) => {
    const parsed = ResourceIds.parseAny(resource)
    if (parsed === undefined || parsed.kind !== kind) {
      return Effect.fail(
        new UnknownResource({ resource, reason: `not a ${kind} resource id`, hint: `use the id a share printed: notre://<owner>/${kind}/<name>` }),
      )
    }
    return Effect.succeed({ ...parsed, local: parsed.owner === self.did })
  }

  const callerOf: Effect.Effect<Invocation> = Effect.gen(function* () {
    return yield* CurrentInvocation
  })

  const remote = (resource: string, operation: string, input: Json) =>
    Effect.gen(function* () {
      const invocation: Invocation = yield* callerOf
      return yield* PeerClient.call(deps, { resource, operation, input, participant: invocation.participant, correlationId: invocation.correlationId })
    })

  const issuedShare = (record: { readonly signed: SignedCapability; readonly grantedAt: number; readonly revoked: boolean }): IssuedShare => {
    const parsed = ResourceIds.parseAny(record.signed.capability.resource)
    return {
      capabilityId: record.signed.capability.id,
      resource: record.signed.capability.resource,
      kind: parsed?.kind ?? 'unknown',
      name: parsed?.id ?? record.signed.capability.resource,
      grantee: record.signed.capability.grantee,
      operations: record.signed.capability.operations,
      grantedAt: record.grantedAt,
      expiresAt: record.signed.capability.expiresAt,
      revoked: record.revoked,
    }
  }

  const share = (input: { readonly resource: string; readonly grantee: string; readonly operations: ReadonlyArray<string>; readonly ttlMs: number }) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const [first, ...rest] = input.operations
      if (first === undefined) return yield* new InvalidRecord({ reason: 'a share names no operation', hint: 'pick a scope: invoke or observe' })
      const invitation = yield* Participants.asPartOf('federation')(
        kernel.invoke(capabilitiesGrant, {
          resource: input.resource,
          grantee: input.grantee,
          operations: [first, ...rest],
          ttlMs: input.ttlMs,
        }),
      )

      return {
        resource: input.resource,
        capabilityId: invitation.capability.capability.id,
        operations: invitation.capability.capability.operations,
        expiresAt: invitation.capability.capability.expiresAt,
        invitation: encodeInvitation(invitation),
      }
    })

  const describeLocalAgent = (resource: string, agent: string) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const raw = yield* kernel.invokeEncoded('agents.get', { id: agent }).pipe(
        Effect.mapError(
          error =>
            new ShareTargetMissing({
              target: agent,
              reason: wireReason(error),
              hint: 'list the agents with `notre agents list`; sharing an agent needs the agent loop on this installation',
            }),
        ),
      )
      const info = yield* decodeAgent(raw).pipe(Effect.mapError(protocol('agents.get')))
      const key = yield* store.identity(`participant:agent:${agent}`)

      return { resource, agent: info.id, description: info.description, model: info.model, did: key.did }
    })

  const localWorker = (worker: string) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const raw = yield* kernel.invokeEncoded('fleet.workers', {}).pipe(
        Effect.mapError(
          error =>
            new ShareTargetMissing({
              target: worker,
              reason: wireReason(error),
              hint: 'sharing a worker needs the fleet coordinator: set fleet.enabled, run `notre serve`, then `notre worker join` on the worker machine',
            }),
        ),
      )
      const workers = yield* decodeWorkers(raw).pipe(Effect.mapError(protocol('fleet.workers')))
      const found = workers.find(each => each.id === worker)
      if (found === undefined) {
        return yield* new ShareTargetMissing({
          target: worker,
          reason: `no connected worker is called ${worker} (connected: ${workers.map(each => each.id).join(', ') || 'none'})`,
          hint: 'run `notre fleet workers` to see the connected ones; join it with `notre worker join <url> --token <t> --id <name>`',
        })
      }

      return found
    })

  /**
   * The thread's newest agent text, read from its end: clipped to text, a page at a time, so the reply to a shared run
   * never walks a whole history (`messages.list` answered 12 MB for one answer on a 600 × 20 kB thread).
   */
  const lastAgentText = (thread: string, agent: string, as: Participant) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const { found } = yield* MessagePages.upTo(
        page => threadStep(thread, kernel.invoke(messagesList, page)).pipe(withInvocation({ participant: as, scope: {}, correlationId: `reply-${agent}` })),
        {
          query: { thread, order: 'desc', limit: replyPage, maxBytes: replyPageBytes, view: 'text' },
          atMost: replyPages * replyPage,
          until: message => message.author.id === `agent:${agent}` || message.author.kind === 'agent',
        },
      )
      if (Option.isNone(found)) return null
      const text = found.value.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : [])).join('\n')

      return text.length === 0 ? null : redactor.text(text).text
    })

  const hostRunAgent = (input: typeof agentsRemoteRun.input.Type, agent: string) =>
    OwnWork.of(
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const caller: Invocation = yield* callerOf
        const request = yield* Effect.serviceOption(FederatedRequest)
        const described = yield* describeLocalAgent(input.agent, agent)
        const capabilityId = Option.match(request, { onNone: () => 'local', onSome: value => value.capability?.capability.id ?? 'local' })
        if (input.thread !== undefined) {
          // The agent loop runs here on the caller's thread: it reads and writes that thread over federation as the agent key.
          if (input.invitation !== undefined) {
            const invitation = yield* decodeInvitation(input.invitation).pipe(Effect.mapError(protocol('invitation')))
            if (invitation.capability.capability.grantee !== described.did || invitation.capability.capability.resource !== input.thread) {
              return yield* new InvalidRecord({
                reason: 'the thread invitation is not for this agent and thread',
                hint: `grant ${input.thread} to ${described.did} (federation.agents.remote.describe), then run again`,
              })
            }
            yield* kernel.invoke(capabilitiesAccept, invitation)
          }
          const as = agentParticipant(agent, caller.participant)
          const raw = yield* byId('agent.run', kernel.invokeEncoded('agent.run', { threadId: input.thread, agent, wait: input.wait ?? true })).pipe(
            withInvocation({ participant: as, scope: { thread: input.thread }, correlationId: caller.correlationId }),
          )
          const run = yield* decodeAgentRun(raw).pipe(Effect.mapError(protocol('agent.run')))
          yield* store.recordSharedRun({ runId: run.runId, resource: input.agent, capabilityId })
          const reply = RunStates.isTerminal(run.state) ? yield* lastAgentText(input.thread, agent, as) : null
          return { runId: run.runId, thread: input.thread, state: run.state, reply }
        }
        if (input.text === undefined) {
          return yield* new InvalidRecord({
            reason: 'nothing to run: no text and no thread',
            hint: 'pass text (a new thread here) or thread (your own thread)',
          })
        }
        const thread = yield* threadStep('new thread', kernel.invoke(threadsCreate, { title: `${agent} for ${caller.participant.id.slice(-8)}` }))
        yield* threadStep(thread.id, kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: input.text }] }))
        const raw = yield* byId('agent.run', kernel.invokeEncoded('agent.run', { threadId: thread.id, agent, wait: input.wait ?? true }))
        const run = yield* decodeAgentRun(raw).pipe(Effect.mapError(protocol('agent.run')))
        yield* store.recordSharedRun({ runId: run.runId, resource: input.agent, capabilityId })
        const reply = RunStates.isTerminal(run.state) ? yield* lastAgentText(thread.id, agent, caller.participant) : null

        return { runId: run.runId, thread: ResourceIds.of({ owner: self.did, thread: thread.id }), state: run.state, reply }
      }),
    )

  /** Client side of a remote loop: grant the agent's key this thread for an hour, then ask the owner to run it here. */
  const callerRunAgent = (input: typeof agentsRemoteRun.input.Type) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      if (input.thread === undefined || input.invitation !== undefined) {
        return yield* decodeRemoteRun(yield* remote(input.agent, agentsRemoteRun.id, encodeRemoteRunInput(input))).pipe(Effect.mapError(protocol(input.agent)))
      }
      const thread = input.thread
      if (ResourceIds.ownerOf(thread) !== self.did) {
        return yield* new InvalidRecord({ reason: 'a remote loop runs on a thread this installation owns', hint: 'pass one of your own notre:// thread ids' })
      }
      if (input.text !== undefined) yield* threadStep(thread, kernel.invoke(messagesSend, { thread, parts: [{ _tag: 'Text', text: input.text }] }))
      const described = yield* decodeRemoteAgent(yield* remote(input.agent, agentsRemoteDescribe.id, { agent: input.agent })).pipe(
        Effect.mapError(protocol(input.agent)),
      )
      const invitation = yield* Participants.asPartOf('federation')(
        kernel.invoke(capabilitiesGrant, {
          resource: thread,
          grantee: described.did,
          operations: [...federatedOperations],
          ttlMs: threadGrantTtlMs,
        }),
      )
      const { text: _text, ...rest } = input
      return yield* decodeRemoteRun(
        yield* remote(input.agent, agentsRemoteRun.id, encodeRemoteRunInput({ ...rest, invitation: encodeInvitation(invitation) })),
      ).pipe(Effect.mapError(protocol(input.agent)))
    })

  const hostRunWorker = (input: typeof workersRemoteRun.input.Type, worker: string) =>
    OwnWork.of(
      Effect.scoped(
        Effect.gen(function* () {
          const kernel = yield* Kernel
          yield* localWorker(worker)
          const bytes = input.files.reduce((total, file) => total + file.text.length, 0)
          if (bytes > maxShippedBytes) {
            return yield* new InvalidRecord({
              reason: `shipped files are ${bytes} bytes, over ${maxShippedBytes}`,
              hint: 'ship fewer files (sources and tests only)',
            })
          }
          // The paths are workspace-relative by contract (`ShippedFile`), so a write can only land under this temp root.
          const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notre-shared-worker-' }).pipe(
            Effect.mapError(
              error =>
                new InvalidRecord({
                  reason: `the temp folder for the shipped workspace could not be made: ${error.message}`,
                  hint: 'Check the owner installation home (free space, permissions: `notre doctor`), then retry the call.',
                }),
            ),
          )
          yield* Effect.forEach(
            input.files,
            file =>
              Effect.gen(function* () {
                const target = path.join(root, file.path)
                yield* fs.makeDirectory(path.dirname(target), { recursive: true })
                yield* fs.writeFileString(target, file.text)
              }).pipe(
                Effect.mapError(
                  error =>
                    new InvalidRecord({
                      reason: `shipped file ${file.path} could not be written: ${error.message}`,
                      hint: 'Check free space and permissions on the owner installation home (`notre doctor`), then retry the call.',
                    }),
                ),
              ),
            { discard: true, concurrency: 8 },
          )
          const raw = yield* Participants.asPartOf('federation')(
            kernel.invokeEncoded('fleet.run', {
              command: input.command,
              workerId: worker,
              placement: 'remote',
              workspace: root,
              ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
            }),
          ).pipe(
            Effect.mapError(
              error => new ShareTargetMissing({ target: worker, reason: wireReason(error), hint: 'check `notre fleet workers` on the owner installation' }),
            ),
          )
          const run = yield* decodeFleetRun(raw).pipe(Effect.mapError(protocol('fleet.run')))

          return {
            worker: input.worker,
            command: run.result.command,
            status: run.result.status,
            exitCode: run.result.exitCode,
            stdout: redactor.text(run.result.stdout).text,
            stderr: redactor.text(run.result.stderr).text,
            ranOn: run.result.ranOn,
            durationMs: run.result.durationMs,
          }
        }),
      ),
    )

  /** The workspace as shipped files: text files only, build output and VCS folders skipped, bounded. */
  const collectWorkspace = (root: string) =>
    Effect.gen(function* () {
      const entries = yield* fs.readDirectory(root, { recursive: true })
      const candidates = entries.toSorted().filter(entry => !entry.split(/[\\/]/).some(segment => skippedDirectories.has(segment)))
      const read = yield* Effect.forEach(
        candidates,
        entry =>
          Effect.gen(function* () {
            const absolute = path.join(root, entry)
            const info = yield* fs.stat(absolute)
            if (info.type !== 'File') return []
            const text = yield* fs.readFileString(absolute)

            return text.includes('\0') ? [] : [{ path: entry.split(path.sep).join('/'), text }]
          }),
        { concurrency: 8 },
      )

      const files: Array<ShippedFile> = []
      let bytes = 0
      for (const file of read.flat()) {
        bytes += file.text.length
        if (bytes > maxShippedBytes || files.length >= 2_000) break
        files.push(file)
      }
      return files
    })

  const spreadContributions = runKind({
    kind: spreadRunKind,
    description: 'Edits a workspace here, then runs a command on shared workers of other installations in parallel and joins the results.',
    // The operation a user calls to fan work out; it ships the workspace and runs commands on other installations, so a
    // caller granted only `runs.start` must not reach it through the kind.
    startOperation: federationSpread.id,
    input: SpreadInput,
    output: SpreadOutput,
    run: input =>
      Effect.gen(function* () {
        const edited = yield* activity(
          'edit',
          Effect.forEach(
            input.edits,
            edit =>
              Effect.gen(function* () {
                const target = path.join(input.workspace, edit.path)
                yield* fs.makeDirectory(path.dirname(target), { recursive: true }).pipe(Effect.mapError(error => error.message))
                yield* fs.writeFileString(target, edit.text).pipe(Effect.mapError(error => error.message))

                return edit.path
              }),
            { concurrency: 1 },
          ),
          { output: Schema.Array(Schema.String) },
        )
        const results = yield* Effect.forEach(
          input.workers,
          (worker, index) =>
            activity(
              `test:${index}`,
              Effect.gen(function* () {
                const files = yield* collectWorkspace(input.workspace).pipe(Effect.mapError(error => error.message))
                const json = yield* remote(worker, workersRemoteRun.id, {
                  worker,
                  command: input.command,
                  files,
                  ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
                }).pipe(Effect.mapError(error => `${worker}: ${describeError(error)}`))
                const result = yield* decodeRemoteCommand(json).pipe(Effect.mapError(error => error.message))

                return { worker, exitCode: result.exitCode, status: result.status, stdout: result.stdout, stderr: result.stderr, ranOn: result.ranOn }
              }),
              { output: SpreadResult },
            ),
          // SpreadInput caps workers at 32, so every shard starts at once.
          { concurrency: input.workers.length },
        )

        return { edited, results, passed: results.every(result => result.exitCode === 0) }
      }),
  })

  return [
    contribute(peersOperations).impl({ name: 'builtin', strength: 'default', run: () => Effect.succeed(builtinPeerOperations) }),

    contribute(peersRedact).impl({ name: 'rules', strength: 'default', run: input => Effect.succeed(redactor.json(input.value)) }),

    contribute(redactionPreview).impl({
      name: 'rules',
      strength: 'default',
      run: input => Effect.sync(() => redactor.text(input.text)),
    }),

    contribute(peersAuthorize).impl({
      name: 'capability',
      strength: 'default',
      run: input =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const at = yield* now
          const deny = (resource: string, reason: string) =>
            Effect.as(
              store.audit({ at, resource, participant: input.participant, operation: input.operation, outcome: 'denied', detail: reason }).pipe(auditFailure),
              { _tag: 'Denied' as const, reason },
            )
          const allowed = yield* kernel.invoke(peersOperations, {})
          // One operation may be federated on several resource kinds (agents.send on an agent and on a thread): the entry
          // whose declared kind matches the resource in its own field authorizes the request.
          const candidates = allowed.filter(each => each.operation === input.operation)
          if (candidates.length === 0) return yield* deny('-', `${input.operation} is not federated; call it on its own installation`)
          const fields = decodeFields(input.input)
          const bound = candidates.map(candidate => {
            if (candidate.resourceField === undefined) return { entry: candidate, resource: undefined, parsed: undefined }
            const field = Option.isSome(fields) ? fields.value[candidate.resourceField] : undefined
            const resource = typeof field === 'string' ? field : undefined
            return { entry: candidate, resource, parsed: resource === undefined ? undefined : ResourceIds.parseAny(resource) }
          })
          const matched = bound.find(candidate => {
            if (candidate.entry.resourceField === undefined) return true
            if (candidate.resource === undefined || candidate.parsed === undefined) return false
            return candidate.entry.resourceKind === undefined || candidate.parsed.kind === candidate.entry.resourceKind
          })
          if (matched === undefined) {
            const first = bound[0]
            if (first === undefined || first.entry.resourceField === undefined)
              return yield* deny('-', `${input.operation} is not federated; call it on its own installation`)
            if (first.resource === undefined || first.parsed === undefined) {
              return yield* deny(
                first.resource ?? '-',
                `a federated call must name an owner-keyed resource id (notre://…/${first.entry.resourceKind ?? 'thread'}/…) in ${first.entry.resourceField}, not a local id`,
              )
            }
            const kinds = [...new Set(bound.flatMap(candidate => (candidate.entry.resourceKind === undefined ? [] : [candidate.entry.resourceKind])))]
            return yield* deny(first.resource, `${input.operation} needs a ${kinds.join(' or ') || 'keyed'} resource, got ${first.parsed.kind}`)
          }
          if (matched.entry.resourceField === undefined || matched.resource === undefined) {
            yield* store
              .audit({ at, resource: '-', participant: input.participant, operation: input.operation, outcome: 'allowed', detail: 'resource-free' })
              .pipe(auditFailure)
            return { _tag: 'Allowed' as const, resource: null }
          }
          const resource = matched.resource
          const entry = matched.entry
          // A moved resource is answered with the owner-signed redirect; its new host checks the capability.
          const hostResult = yield* Effect.result(store.hostRecord(resource))
          if (hostResult._tag === 'Failure' && input.recheck) return yield* deny(resource, 'the host record is unavailable; retry when storage is available')
          if (hostResult._tag === 'Failure') {
            yield* Effect.logWarning('federation host record unreadable; the capability is checked here instead', { resource, error: hostResult.failure })
          }
          const host = hostResult._tag === 'Success' ? hostResult.success : undefined
          if (host !== undefined && host.record.installation !== self.did) return { _tag: 'Allowed' as const, resource }
          const signed = Option.flatMap(Option.fromNullishOr(input.capability), value => decodeSigned(value))
          if (Option.isNone(signed)) {
            return yield* deny(resource, 'the request carries no capability; ask the owner to share the resource and accept the invitation')
          }
          const denial = yield* Records.capabilityDenial({
            identities,
            signed: signed.value,
            resource,
            grantee: input.participant,
            operation: entry.requires ?? entry.operation,
            now: at,
          })
          if (denial !== undefined) return yield* deny(resource, denial)
          const revoked = yield* store.isRevoked(signed.value.capability.id).pipe(Effect.orElseSucceed(() => true))
          if (revoked) return yield* deny(resource, 'capability was revoked by the owner; ask the owner for a new invitation')
          if (!input.recheck) {
            yield* store
              .audit({ at, resource, participant: input.participant, operation: input.operation, outcome: 'allowed', detail: signed.value.capability.id })
              .pipe(auditFailure)
          }

          return { _tag: 'Allowed' as const, resource }
        }),
    }),

    contribute(capabilitiesGrant).prepare({
      name: 'other installation-operations',
      map: input =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const parsed = ResourceIds.parseAny(input.resource)
          const allowed = yield* kernel.invoke(peersOperations, {}).pipe(Effect.orElseSucceed(() => builtinPeerOperations))
          const forKind = allowed.filter(entry => entry.resourceField !== undefined && entry.resourceKind === parsed?.kind).map(entry => entry.operation)
          const unknown = input.operations.filter(operation => !forKind.includes(operation))
          if (unknown.length > 0) {
            return yield* new InvalidRecord({
              reason: `${unknown.join(', ')} cannot be granted on a ${parsed?.kind ?? 'malformed'} resource`,
              hint: `grantable on ${parsed?.kind ?? 'it'}: ${forKind.join(', ') || 'nothing'} (peers.operations lists them)`,
            })
          }

          return input
        }),
    }),

    contribute(capabilitiesGrant).finalize({
      name: 'record-issued',
      map: invitation =>
        Effect.gen(function* () {
          const at = yield* now
          yield* store.recordIssued({ signed: invitation.capability, grantedAt: at })
          yield* store.audit({
            at,
            resource: invitation.capability.capability.resource,
            participant: invitation.capability.capability.grantee,
            operation: 'capabilities.grant',
            outcome: 'granted',
            detail: `${invitation.capability.capability.id} ${invitation.capability.capability.operations.join(',')}`,
          })

          return invitation
        }),
    }),

    contribute(capabilitiesRevoke).observe({
      name: 'audit',
      tap: event =>
        event._tag === 'Succeeded'
          ? Effect.flatMap(now, at =>
              store
                .audit({
                  at,
                  resource: event.input.resource,
                  participant: '-',
                  operation: 'capabilities.revoke',
                  outcome: 'revoked',
                  detail: event.input.capabilityId,
                })
                .pipe(auditFailure),
            )
          : Effect.void,
    }),

    contribute(sharesList).impl({
      name: 'store',
      strength: 'default',
      run: input => Effect.map(store.issued({}), records => records.map(issuedShare).filter(record => input.kind === undefined || record.kind === input.kind)),
    }),

    contribute(sharesRevoke).impl({
      name: 'store',
      strength: 'default',
      run: input =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const resolution = yield* resolveIdPrefix({ raw: input.capabilityId, candidates: store.matchingIssued })
          if (resolution._tag === 'TooShort')
            return yield* new CapabilityIdInvalid({
              id: resolution.prefix,
              reason: 'too-short',
              matches: [],
              message: `share id ${resolution.prefix} is too short to name one grant`,
              hint: `Pass at least the first ${minIdPrefix} characters \`notre shares list\` prints, or the full id.`,
            })
          if (resolution._tag === 'Ambiguous')
            return yield* new CapabilityIdInvalid({
              id: resolution.prefix,
              reason: 'ambiguous',
              matches: resolution.candidates,
              message: `share id ${resolution.prefix} matches ${resolution.candidates.length} grants`,
              hint: `Pass a longer prefix or the full id: ${resolution.candidates.join(', ')}.`,
            })
          const capabilityId = resolution._tag === 'Found' ? resolution.id : resolution.prefix
          const [record] = yield* store.issued({ capabilityId })
          if (record === undefined) {
            return yield* new UnknownResource({
              resource: capabilityId,
              reason: 'no share with this id was issued here',
              hint: 'list them with `notre shares list`',
            })
          }
          yield* kernel.invoke(capabilitiesRevoke, { resource: record.signed.capability.resource, capabilityId, confirm: true })

          return issuedShare({ ...record, revoked: true })
        }),
    }),

    contribute(sharesAudit).impl({
      name: 'store',
      strength: 'default',
      run: input => store.auditTrail({ resource: input.resource, limit: input.limit ?? 50 }),
    }),

    contribute(agentsShare).impl({
      name: 'grant',
      strength: 'default',
      run: input =>
        Effect.gen(function* () {
          const resource = ResourceIds.of({ owner: self.did, kind: 'agent', id: input.agent })
          const described = yield* describeLocalAgent(resource, input.agent)
          const shared = yield* share({
            resource,
            grantee: input.with,
            operations: input.scope === 'invoke' ? agentInvoke : agentObserve,
            ttlMs: input.ttlMs ?? day,
          })

          return { ...shared, agentDid: described.did }
        }),
    }),

    contribute(workersShare).impl({
      name: 'grant',
      strength: 'default',
      run: input =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          // A one-shot CLI shares while `notre serve` hosts the fleet: the grant is valid, the host checks the worker per call.
          if (Exit.isSuccess(yield* Effect.exit(kernel.operation('fleet.workers')))) yield* localWorker(input.worker)
          return yield* share({
            resource: ResourceIds.of({ owner: self.did, kind: 'worker', id: input.worker }),
            grantee: input.with,
            operations: input.scope === 'invoke' ? workerInvoke : workerObserve,
            ttlMs: input.ttlMs ?? day,
          })
        }),
    }),

    contribute(agentsRemoteDescribe).impl({
      name: 'route',
      strength: 'default',
      run: input =>
        Effect.gen(function* () {
          const target = yield* owned(input.agent, 'agent')
          if (target.local) return yield* OwnWork.of(describeLocalAgent(input.agent, target.id))
          return yield* decodeRemoteAgent(yield* remote(input.agent, agentsRemoteDescribe.id, { agent: input.agent })).pipe(
            Effect.mapError(protocol(input.agent)),
          )
        }),
    }),

    contribute(agentsRemoteRun).impl({
      name: 'route',
      strength: 'default',
      run: input =>
        Effect.gen(function* () {
          const target = yield* owned(input.agent, 'agent')
          if (target.local) return yield* hostRunAgent(input, target.id)
          return yield* callerRunAgent(input)
        }),
    }),

    contribute(agentsRemoteEvents).impl({
      name: 'route',
      strength: 'default',
      run: input =>
        Stream.unwrap(
          Effect.gen(function* () {
            const target = yield* owned(input.agent, 'agent')
            if (!target.local) {
              const invocation: Invocation = yield* callerOf
              const forwarded: Stream.Stream<Json, SharingError | OperationDenied | InvokeError, Kernel> = PeerClient.watch(deps, {
                resource: input.agent,
                operation: agentsRemoteEvents.id,
                input: { agent: input.agent, runId: input.runId },
                participant: invocation.participant,
                correlationId: invocation.correlationId,
              })
              return forwarded
            }
            const shared = yield* store.sharedRun(input.runId)
            if (shared === undefined || shared.resource !== input.agent) {
              return yield* new ShareTargetMissing({
                target: input.runId,
                reason: 'this run was not started through this shared agent',
                hint: 'watch a run id federation.agents.remote.run returned for this agent',
              })
            }
            const kernel = yield* Kernel
            const state = yield* kernel.invoke(runsGet, { runId: input.runId }).pipe(
              Effect.map(detail => detail.state),
              Effect.orElseSucceed(() => 'unknown'),
            )

            const unavailable = (reason: string) =>
              new ShareTargetMissing({ target: input.runId, reason, hint: 'the owner needs the agent loop and the runs plugin loaded' })
            const live = kernel.streamEncoded('agent.events', { runId: input.runId }).pipe(
              Stream.mapError(error => unavailable(wireReason(error))),
              Stream.map(event => toJson(event)),
              Stream.filter(Option.isSome),
              Stream.map(event => event.value),
            )
            // The journal is durable: it ends the stream even when a live delta was emitted before this subscription.
            const ended = kernel.stream(runsWatch, { runId: input.runId }).pipe(
              Stream.mapError(error => unavailable(error._tag)),
              Stream.map(entry => (entry.event._tag === 'Lifecycle' && RunStates.isTerminal(entry.event.state) ? entry.event.state : '')),
              Stream.filter(final => final !== ''),
              Stream.take(1),
              Stream.map((final): Json => ({ _tag: 'RunEnded', runId: input.runId, state: final })),
            )
            const events: Stream.Stream<Json, SharingError | OperationDenied | InvokeError, Kernel> = Stream.concat(
              Stream.succeed<Json>({ _tag: 'Subscribed', runId: input.runId, state }),
              Stream.merge(live, ended, { haltStrategy: 'right' }),
            )
            return events
          }),
        ),
    }),

    contribute(workersRemoteDescribe).impl({
      name: 'route',
      strength: 'default',
      run: input =>
        Effect.gen(function* () {
          const target = yield* owned(input.worker, 'worker')
          if (!target.local) {
            return yield* decodeRemoteWorker(yield* remote(input.worker, workersRemoteDescribe.id, { worker: input.worker })).pipe(
              Effect.mapError(protocol(input.worker)),
            )
          }
          const found = yield* OwnWork.of(localWorker(target.id))

          return { resource: input.worker, worker: found.id, platform: found.platform, slots: found.slots, tools: found.tools }
        }),
    }),

    contribute(workersRemoteRun).impl({
      name: 'route',
      strength: 'default',
      run: input =>
        Effect.gen(function* () {
          const target = yield* owned(input.worker, 'worker')
          if (target.local) return yield* hostRunWorker(input, target.id)
          return yield* decodeRemoteCommand(yield* remote(input.worker, workersRemoteRun.id, encodeWorkerRunInput(input))).pipe(
            Effect.mapError(protocol(input.worker)),
          )
        }),
    }),

    contribute(peersCall).impl({
      name: 'signed',
      strength: 'default',
      run: input => remote(input.resource, input.operation, input.input),
    }),

    contribute(peersWatch).impl({
      name: 'signed',
      strength: 'default',
      run: input =>
        Stream.unwrap(
          Effect.map(callerOf, invocation =>
            PeerClient.watch(deps, {
              resource: input.resource,
              operation: input.operation,
              input: input.input,
              participant: invocation.participant,
              correlationId: invocation.correlationId,
            }),
          ),
        ),
    }),

    contribute(peersOffers).impl({
      name: 'issued',
      strength: 'default',
      run: () =>
        Effect.gen(function* () {
          const invocation: Invocation = yield* callerOf
          const at = yield* now
          const records = yield* store.issued({ grantee: invocation.participant.id }).pipe(
            // An unreadable grant table must not read as "this participant holds no grants": say so, then answer as if it
            // were empty, because the peer's offers are only a preview of what it may call.
            Effect.catchTag('FederationStorageFailure', error =>
              Effect.as(Effect.logWarning('federation issued grants unreadable; offering none', { error }), []),
            ),
          )
          const live = records.filter(record => !record.revoked && record.signed.capability.expiresAt > at)
          return yield* Effect.forEach(live, record =>
            Effect.gen(function* () {
              const resource = record.signed.capability.resource
              const host = yield* store
                .hostRecord(resource)
                .pipe(
                  Effect.catchTag('FederationStorageFailure', error =>
                    Effect.as(Effect.logWarning('federation host record unreadable; leaving this grant out of the offers', { resource, error }), undefined),
                  ),
                )

              const parsed = ResourceIds.parseAny(resource)
              if (host === undefined || parsed === undefined) return []
              return [
                {
                  resource,
                  kind: parsed.kind,
                  name: parsed.id,
                  operations: record.signed.capability.operations,
                  expiresAt: record.signed.capability.expiresAt,
                  capabilityId: record.signed.capability.id,
                  invitation: encodeInvitation({ capability: record.signed, host }),
                },
              ]
            }),
          ).pipe(Effect.map(rows => rows.flat()))
        }),
    }),

    contribute(peersDiscover).impl({
      name: 'signed',
      strength: 'default',
      run: input =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const invocation: Invocation = yield* callerOf
          const answer = yield* PeerClient.offers(deps, { url: input.url, participant: invocation.participant, correlationId: invocation.correlationId })
          const offers = (yield* decodeOffers(answer.offers).pipe(Effect.mapError(protocol('peers.offers')))).filter(
            offer => input.kind === undefined || offer.kind === input.kind,
          )
          if (input.accept !== true) return { installation: answer.installation, offers, accepted: 0 }
          const accepted = yield* Effect.forEach(offers, offer =>
            Effect.flatMap(decodeInvitation(offer.invitation).pipe(Effect.mapError(protocol('invitation'))), invitation =>
              Effect.as(kernel.invoke(capabilitiesAccept, invitation), 1),
            ),
          )

          return { installation: answer.installation, offers, accepted: accepted.length }
        }),
    }),

    contribute(federationSpread).impl({
      name: 'runs',
      strength: 'default',
      run: input =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const started = yield* kernel.invoke(runsStart, { kind: spreadRunKind, input: encodeSpreadInput(input) }).pipe(
            StartedKind.startedBy(federationSpread.id),
            Effect.mapError(error => new ShareTargetMissing({ target: spreadRunKind, reason: error._tag, hint: 'federation.spread needs the runs plugin' })),
          )
          const detail = yield* kernel.invoke(runsGet, { runId: started.runId }).pipe(Effect.option)

          const output = Option.flatMap(detail, value => decodeSpreadOutput(value.output))
          return { runId: started.runId, state: started.state, output: Option.getOrNull(output) }
        }),
    }),

    ...spreadContributions,
  ]
}

const encodeRemoteRunInput = Schema.encodeSync(Schema.toCodecJson(agentsRemoteRun.input))
const encodeWorkerRunInput = Schema.encodeSync(Schema.toCodecJson(workersRemoteRun.input))
