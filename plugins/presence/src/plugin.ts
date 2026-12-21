import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { EventBus, type EventBusShape, EventTopic } from '@notrecode/events-bus'
import { Host } from '@notrecode/host'
import { contribute, contributeEach } from '@notrecode/kernel/contribution'
import { CurrentInvocation, type Participant } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { Clock, Duration, Effect, Option, Ref, Schema, Stream } from 'effect'
import { SqlClient } from 'effect/sql'
import { Agents } from './agents.ts'
import { type Board, type Boards, makeBoards, Reader, readerTrustMillis, type RowsAnswer } from './board.ts'
import {
  type AgentFace,
  peerOfPresenceId,
  PresenceDenied,
  PresenceInputInvalid,
  presenceLeave,
  presenceIdOf,
  presenceList,
  type PresenceView,
  presenceWatch,
  type Watcher,
  type WatcherKind,
} from './contracts/heartbeat.ts'
import {
  type AgentsChoice,
  operations,
  presenceChanged,
  presenceHere,
  type PresenceOverview,
  presenceOverview,
  presenceSetStatus,
  presenceSetVisibility,
  presenceTyping,
  presenceVisibility,
  presenceWhereabouts,
  type PresenceStatus,
  rowFaces,
  type RowWatcher,
  type Whereabouts,
} from './contracts/views.ts'
import { Here } from './here.ts'
import { PresenceOptions, type PresenceSettings, settingsOf } from './settings.ts'
import { type LeaseRow, type LeaseStore, makeLeaseStore, type TypingRow } from './store.ts'
import {
  backChip,
  hereNow,
  hereNowChip,
  presenceSettings,
  statusCommand,
  presentBar,
  presentCommand,
  readingMarks,
  rowAvatars,
  toolReadingMarks,
  typingBeat,
  typingLine,
  watchingChip,
} from './ui-metadata.ts'
import { isGuestSubject } from '@notrecode/runtime-contracts/guests'

/**
 * Presence leases over SQLite. Nothing happens at setup but resolving the bus: the table is created by the first
 * presence call, heartbeats renew one row in place, and expired rows go when a read or a heartbeat meets them.
 * Changes (a lease started, left or expired) are announced on the events bus, so `presence.changed` followers in
 * every process sharing it re-read; a renewal announces nothing.
 */

const PresenceNotice = Schema.Struct({ thread: Schema.String })
const presenceTopic = EventTopic.make({ name: 'presence.changes', schema: PresenceNotice })

/**
 * The members plugin's own change feed (`plugins/members/src/access.ts`), published after every membership or sharing
 * write: a reader of the rows asks its read rights again when it arrives. Named here, with the very schema it is
 * published with, because presence takes no dependency on members (an installation without it publishes nothing and the
 * rights are simply re-asked after `readerTrustMillis`); `overview-cost.test.ts` fails if the two drift apart.
 */
const accessChanges = EventTopic.make({ name: 'members.changes', schema: Schema.Struct({ at: Schema.Number }) })

const defaultSession = 'default'

/** The fields of a `runs.list` row this plugin reads; the runs plugin owns the rest. */
const ActiveRuns = Schema.Array(
  Schema.Struct({ runId: Schema.String, kind: Schema.String, state: Schema.String, createdAt: Schema.Number, updatedAt: Schema.Number }),
)
const decodeRuns = Schema.decodeUnknownOption(ActiveRuns)
const activeStates = ['running', 'waitingApproval', 'waiting']
/** One row of a `runs.list` answer. */
type ActiveRun = (typeof ActiveRuns.Type)[number]

/**
 * The fields of a `runs.list` row following an agent reads (M38): the agent its turn runs as (`RunSummary.agent`) and
 * its thread, so the agent's live runs are found in one list rather than one `runs.get` each.
 */
const decodeAgentRuns = Schema.decodeUnknownOption(
  Schema.Array(
    Schema.Struct({
      runId: Schema.String,
      threadId: Schema.NullOr(Schema.String),
      createdAt: Schema.Number,
      agent: Schema.optionalKey(Schema.Struct({ id: Schema.String })),
    }),
  ),
)

/**
 * An agent's identity as one follows or mentions it (M33's `agent:<handle>@<installation did>`), or the bare
 * `agent:<handle>` an older chip carries. A handle is one word, so a person's id is never mistaken for it.
 */
const agentIdentityOf = (participant: string) => {
  const match = /^agent:([A-Za-z0-9][\w.-]*)(?:@(did:[^\s@]+))?$/u.exec(participant)
  return match === null ? null : { handle: match[1] ?? '', did: match[2] ?? null }
}

/** The field of a `participants.resolve` answer that says which identity this installation gives a handle. */
const decodeAgentIdentity = Schema.decodeUnknownOption(
  Schema.Struct({ profiles: Schema.Array(Schema.Struct({ agent: Schema.optionalKey(Schema.NullOr(Schema.Struct({ identity: Schema.String }))) })) }),
)

/** How many of an agent's live runs one follow step weighs: a page of the runs list, not the server's history. */
const agentRunsPage = 100

/** The field of a `runs.get` answer following an agent reads (M43): the agent a run works as, absent for a run of none. */
const decodeRunAgent = Schema.decodeUnknownOption(Schema.Struct({ agent: Schema.optionalKey(Schema.Struct({ id: Schema.String })) }))

/** The field of a `runs.get` answer this plugin reads: the thread an agent run works in. */
const decodeRunThread = Schema.decodeUnknownOption(Schema.Struct({ threadId: Schema.NullOr(Schema.String) }))

/** The field of a `threads.get` answer the overview reads: the title a row of "Here now" names. */
const decodeTitle = Schema.decodeUnknownOption(Schema.Struct({ title: Schema.String }))

/**
 * The fields of a `runs.get` answer this plugin reads: the agent an agent turn runs as (`agent-loop`'s
 * `TurnInput.agent`), and where it comes from (owner round 41) — the person whose turn it is (`user`) and the fleet
 * worker a bound turn names.
 */
const decodeRunRecord = Schema.decodeUnknownOption(
  Schema.Struct({
    /** The run that started this one (a subagent's lead, M35); absent for a top-level run. */
    parentRunId: Schema.optionalKey(Schema.NullOr(Schema.String)),
    input: Schema.Struct({
      agent: Schema.optionalKey(Schema.String),
      user: Schema.optionalKey(Schema.NullOr(Schema.Struct({ id: Schema.String }))),
      execution: Schema.optionalKey(Schema.NullOr(Schema.Struct({ workerId: Schema.String }))),
    }),
  }),
)

/** What one `runs.get` says about a run's agent: who it runs as, for whom, and on which fleet worker; null unreadable. */
type RunFacts = {
  readonly agent: string | null
  readonly owner: string | null
  readonly worker: string | null
  readonly parent: string | null
} | null

/** The fields of an `agents.get` answer this plugin reads: who the agent is on screen, nothing it runs with. */
const decodeAgentFace = Schema.decodeUnknownOption(
  Schema.Struct({
    id: Schema.String,
    name: Schema.optionalKey(Schema.String),
    glyph: Schema.optionalKey(Schema.String),
    tone: Schema.optionalKey(Schema.NullOr(Schema.Int)),
  }),
)

/**
 * The fields of a `participants.resolve` answer an agent's face reads (M33's `Profile.agent`): its name and the identity,
 * glyph and tone its square wears on every surface.
 */
const decodeAgentProfiles = Schema.decodeUnknownOption(
  Schema.Struct({
    profiles: Schema.Array(
      Schema.Struct({
        participant: Schema.String,
        name: Schema.String,
        agent: Schema.optionalKey(Schema.NullOr(Schema.Struct({ identity: Schema.String, glyph: Schema.String, tone: Schema.NullOr(Schema.Int) }))),
      }),
    ),
  }),
)

/** The field of a `delegation.lineage` answer this plugin reads: which coordinator turn delegated each run (M38). */
const decodeLineage = Schema.decodeUnknownOption(Schema.Struct({ lineage: Schema.Array(Schema.Struct({ runId: Schema.String, parentRunId: Schema.String })) }))

/** How many runs one `delegation.lineage` takes (its page). */
const lineagePage = 100

/** How many ids one `participants.resolve` takes (its page). */
const profilePage = 200

/** The participant an agent acts as is `agent:<id>` (`agent-loop`'s `participantIdOf`). */
const agentPrefix = 'agent:'

/** How many runs' agents a process remembers: a run never changes agent, and this bounds a long-lived server. */
const rememberedRuns = 1_000

/** The fields of a `runs.watch` element this plugin reads: a run's lifecycle step, which starts or ends an agent watcher. */
const decodeLifecycle = Schema.decodeUnknownOption(Schema.Struct({ runId: Schema.String, event: Schema.Struct({ _tag: Schema.Literal('Lifecycle') }) }))

/** The fields of an `agent.events` delivery (agent loop) this plugin reads: a tool call an agent run makes, and where. */
const decodeToolCalled = Schema.decodeUnknownOption(
  Schema.Struct({ event: Schema.Struct({ _tag: Schema.Literal('ToolCalled'), threadId: Schema.String, callId: Schema.String }) }),
)

/** The fields of a `presence.get` answer (threads plugin) this plugin reads. */
const decodeSubscribers = Schema.decodeUnknownOption(
  Schema.Struct({ watchers: Schema.Array(Schema.Struct({ id: Schema.String, kind: Schema.String, installation: Schema.NullOr(Schema.String) })) }),
)

/** Whether this tab's own lease presents in the view its heartbeat answers with (a hidden presenter reads as not). */
const presentsIn = (view: PresenceView, participant: string, session: string) =>
  view.watchers.some(watcher => watcher.participant === participant && watcher.session === session && watcher.presenting)

/** Watchers that make a thread attended: people, not agents or services. */
const peopleKinds: ReadonlySet<WatcherKind> = new Set(['human', 'device', 'peer'])

/** The fields of a `participants.resolve` answer this plugin reads: the name to show for a participant. */
const decodeProfiles = Schema.decodeUnknownOption(Schema.Struct({ profiles: Schema.Array(Schema.Struct({ participant: Schema.String, name: Schema.String })) }))

/** The person a caller acts for: itself, or the person whose turn it runs, however many hops away (`presenceIdOf`). */
const personOf = (who: Participant): string => (who.onBehalfOf === undefined ? presenceIdOf(who) : personOf(who.onBehalfOf))

/**
 * The id `participants.resolve` names a watcher by: its own, or another installation's person's key (a `did:`), which is
 * the same person everywhere. Another installation's other ids name nobody here: its `alice` is not ours.
 */
const resolvableOf = (participant: string): string | undefined => {
  const peer = peerOfPresenceId(participant)
  if (peer === undefined) return participant
  return peer.id.startsWith('did:') ? peer.id : undefined
}

/** What an agent's origin needs before its owner can be named: the machine, and the person's participant id. */
interface OriginFacts {
  readonly machine: string | null
  readonly owner: string | null
}

/** What a watcher is, from the identity the kernel resolved for the call. */
const kindOf = (who: { readonly id: string; readonly kind: string; readonly installation?: string | null | undefined }): WatcherKind => {
  if (who.kind === 'agent') return 'agent'
  if (who.installation !== undefined && who.installation !== null) return 'peer'
  if (who.id.startsWith('did:')) return 'device'
  if (who.kind === 'human') return 'human'
  return 'service'
}

const exposures = exposeTools({
  name: 'presence',
  entries: [
    {
      _tag: 'Tool',
      operation: presenceList.id,
      title: 'Who is watching a thread',
      cli: { positional: ['thread'], capabilities: [] },
      render: {
        _tag: 'Text',
        lines: [
          '{watching} watching {thread} · {state}',
          {
            each: 'watchers',
            lines: ['{participant} · {kind} via {via}[[ · run {runId}]] · since {since|time} · seen {ageMillis} ms ago{stale|yes: · stale}'],
            empty: 'Nobody is watching.',
          },
        ],
      },
    },
    {
      _tag: 'Tool',
      operation: presenceWatch.id,
      title: 'Announce that you are watching a thread',
      cli: { positional: ['thread'], capabilities: [] },
      render: {
        _tag: 'Text',
        lines: ['{watching} watching {thread}{joined|yes: · joined}', { status: 'heartbeat every {heartbeatMillis} ms; a lease lasts {ttlMillis} ms' }],
      },
    },
    {
      _tag: 'Tool',
      operation: presenceLeave.id,
      title: 'Stop watching a thread',
      cli: { positional: ['thread'], capabilities: [] },
      render: { _tag: 'Text', lines: [{ status: '{left|yes:left}{left|no:was not watching} {thread}' }] },
    },
    {
      _tag: 'Tool',
      operation: presenceSetVisibility.id,
      title: 'Show or hide where you are, and choose how agents show to you',
      cli: { capabilities: [] },
      render: { _tag: 'Text', lines: ['where you are: {where|yes:shared}{where|no:hidden}', 'agents: {agents}'] },
    },
    {
      _tag: 'Tool',
      operation: presenceVisibility.id,
      title: 'Whether you share where you are',
      cli: { capabilities: [] },
      render: { _tag: 'Text', lines: ['status: {status}', 'where you are: {where|yes:shared}{where|no:hidden}', 'agents: {agents}'] },
    },
    {
      _tag: 'Tool',
      operation: presenceSetStatus.id,
      title: 'Choose who sees you: visible, hide where you are, or invisible',
      cli: { path: ['presence', 'status'], positional: ['status'], capabilities: [] },
      render: { _tag: 'Text', lines: ['status: {status}', 'idle shown: {showIdle|yes:yes}{showIdle|no:no}'] },
    },
    {
      _tag: 'Tool',
      operation: presenceHere.id,
      title: 'Who else is where now',
      cli: { capabilities: [] },
      render: {
        _tag: 'Text',
        lines: [{ each: 'here', lines: ['{name} · {kind} · {title} · {place}'], empty: 'Nobody else is here now.' }],
      },
    },
    {
      _tag: 'Internal',
      operation: presenceChanged.id,
      reason: 'subscription: the thread header chip and live clients follow it; presence.list is the exposed read and tools are unary calls',
    },
    {
      _tag: 'Internal',
      operation: presenceOverview.id,
      reason: 'subscription: the thread list rows follow it; presence.list is the exposed read of one thread and tools are unary calls',
    },
    {
      _tag: 'Internal',
      operation: presenceTyping.id,
      reason: 'keystrokes: the thread composer sends it as its person types; an agent is never typing and a terminal has no composer',
    },
    {
      _tag: 'Internal',
      operation: presenceWhereabouts.id,
      reason: 'subscription: the web follow mode tracks it; presence.list names where each watcher of a thread is as a unary read',
    },
  ],
})

/** One overview reads at most this many fresh leases and names at most this many threads: a page's list, not the server. */
const overviewLeases = 1_000
const overviewThreads = 200

const leaseWatcher = (row: LeaseRow, options: { readonly now: number; readonly staleAfterMillis: number }): Watcher => {
  const ageMillis = Math.max(0, options.now - row.seen_at)
  return {
    participant: row.participant,
    kind: row.kind,
    via: row.via,
    session: row.session,
    name: row.name,
    agent: null,
    runId: row.run_id,
    focus: Here.focusOf(row.focus_panel, row.focus_anchor),
    source: 'lease',
    since: row.since,
    seenAt: row.seen_at,
    ageMillis,
    stale: ageMillis >= options.staleAfterMillis,
    activity: null,
    following: row.following,
    origin: null,
    presenting: row.presenting === 1,
  }
}

/** A typist with no fresh lease, as the row's face reads it: it is on the thread, typing, since its first keystroke. */
const typingLease = (row: TypingRow): LeaseRow => ({
  participant: row.participant,
  session: 'typing',
  kind: row.kind,
  via: 'other',
  name: null,
  run_id: null,
  focus_panel: null,
  focus_anchor: null,
  following: null,
  host: null,
  owner: null,
  presenting: 0,
  invisible: 0,
  since: row.since,
  seen_at: row.since,
})

/** A run's state as presence words it: what a person reading the header needs, nothing about other states. */
const activityOf = (state: string): Watcher['activity'] => (state === 'waitingApproval' ? 'waiting-approval' : state === 'running' ? 'running' : null)

const makePresence = (options: {
  readonly settings: PresenceSettings
  readonly store: LeaseStore
  readonly bus: EventBusShape
  readonly lastSweep: Ref.Ref<number>
  readonly boards: Boards
}) => {
  const { settings, store, bus, boards } = options
  const announce = (thread: string) => bus.publish(presenceTopic, { thread })

  /** This machine's name, from the host facts: where this installation's runs live and where its heartbeats land. */
  const thisMachine = Effect.map(
    Effect.flatMap(Effect.service(Host), host => host.hostname),
    name => name ?? null,
  )

  const threadOf = (thread: string | undefined) =>
    Effect.gen(function* () {
      if (thread !== undefined) return thread
      const scoped = (yield* CurrentInvocation).scope.thread
      if (scoped !== undefined) return scoped
      return yield* new PresenceInputInvalid({
        message: 'no thread given',
        hint: 'Pass the thread id (`notre presence list <thread>`); only a call made inside a thread defaults to it.',
      })
    })

  /**
   * Presence follows the thread's read right without depending on the members plugin: it asks `threads.get` as the
   * caller, which the members guards (when loaded) refuse on a private thread. Only a refusal denies: no threads
   * plugin, or a thread this installation does not hold (a peer's), leaves presence open like the thread itself.
   * Answers whether the threads plugin is loaded, so a read asks it for its subscriptions only when it can answer.
   */
  const guard = (thread: string) =>
    Effect.flatMap(Effect.service(Kernel), kernel =>
      kernel.invokeEncoded('threads.get', { thread }).pipe(
        Effect.as(true),
        Effect.catch(error => {
          if (error._tag === 'OperationDenied')
            return Effect.fail(
              new PresenceDenied({
                thread,
                reason: error.reason,
                hint: 'Ask someone who can share the thread to grant you read access (`notre threads share <thread> --with <you>`).',
              }),
            )
          return Effect.succeed(!(error._tag === 'ResolutionError' && error.kind === 'UnknownOperation'))
        }),
      ),
    )

  /** The threads plugin's process-local `messages.watch` subscribers (`presence.get`, an internal operation). */
  const subscribers = (thread: string, threadsLoaded: boolean) =>
    threadsLoaded
      ? Effect.flatMap(Effect.service(Kernel), kernel =>
          kernel.invokeEncoded('presence.get', { thread }).pipe(
            Effect.map(output => {
              const decoded = decodeSubscribers(output)
              return decoded._tag === 'Some' ? decoded.value.watchers : []
            }),
            Effect.catch(() => Effect.succeed([])),
          ),
        )
      : Effect.succeed([])

  const activeRuns = (thread: string) =>
    settings.includeRuns
      ? Effect.flatMap(Effect.service(Kernel), kernel =>
          kernel.invokeEncoded('runs.list', { threadId: thread, states: activeStates, limit: settings.maxWatchers }).pipe(
            Effect.map(output => {
              const decoded = decodeRuns(output)
              return decoded._tag === 'Some' ? decoded.value : []
            }),
            // No runs plugin, or a runs.list this caller may not read: no agent watchers, never a broken presence.
            Effect.catch(() => Effect.succeed([])),
          ),
        )
      : Effect.succeed([])

  /**
   * Each lifecycle step of a run in `thread`: a turn that starts or ends is a watcher arriving or leaving, announced to
   * this follower at once rather than at the next heartbeat. Followed only while someone follows `presence.changed`, so
   * a server nobody watches pays nothing; no runs plugin, or a `runs.watch` this caller may not read, sends nothing.
   */
  const runSteps = (thread: string) =>
    settings.includeRuns
      ? Stream.unwrap(
          Effect.map(Effect.service(Kernel), kernel => {
            // A run never changes thread: each one is asked once.
            const threads = new Map<string, boolean>()
            const inThread = (runId: string) => {
              const known = threads.get(runId)
              if (known !== undefined) return Effect.succeed(known)
              return kernel.invokeEncoded('runs.get', { runId }).pipe(
                Effect.map(answer => Option.exists(decodeRunThread(answer), run => run.threadId === thread)),
                Effect.catch(() => Effect.succeed(false)),
                Effect.tap(here => Effect.sync(() => threads.set(runId, here))),
              )
            }
            return kernel.streamEncoded('runs.watch', { fromNow: true }).pipe(
              Stream.filterEffect(element =>
                Option.match(decodeLifecycle(element), { onNone: () => Effect.succeed(false), onSome: step => inThread(step.runId) }),
              ),
              Stream.catch(() => Stream.empty),
            )
          }),
        )
      : Stream.empty

  const expireThread = (thread: string, now: number) => Effect.flatMap(store.expire({ thread, now }), removed => (removed > 0 ? announce(thread) : Effect.void))

  /**
   * The display names presence shows, in one `participants.resolve` for every id a view needs: a watcher whose lease
   * carries none, and the person an agent runs for. A guest is `guest:<invite>:<n>` in the transport and `Bea` to the
   * people in the thread, so the chip and every caret label read the name here instead of showing a credential. The read
   * decorates a lease that already exists: a server without the participants plugin, or a caller that may not read
   * profiles, keeps the raw id on the watcher and drops the origin's owner — the same fallback a caret has without a
   * profile (`plugins/drafts/src/ui/cursor-overlay.ts`). Presence itself never fails over a name.
   */
  const withNames = (watchers: ReadonlyArray<Watcher>, people: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const asked = [...new Set([...watchers.flatMap(watcher => (watcher.name === null ? [watcher.participant] : [])), ...people])]
      const resolved = yield* profilesOf([...new Set(asked.flatMap(id => resolvableOf(id) ?? []))])
      const names = new Map(
        asked.flatMap(id => Option.toArray(Option.map(Option.fromNullishOr(resolved.get(resolvableOf(id) ?? '')), name => [id, name] as const))),
      )

      return {
        names,
        watchers: watchers.map(watcher => {
          const name = watcher.name === null ? names.get(watcher.participant) : undefined
          return name === undefined ? watcher : { ...watcher, name }
        }),
      }
    })

  /** The display names of these participants, as one `participants.resolve` answers them; none when it cannot answer. */
  const profilesOf = (ids: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      if (ids.length === 0) return new Map<string, string>()
      const kernel = yield* Effect.service(Kernel)
      const decoded = yield* kernel.invokeEncoded('participants.resolve', { ids }).pipe(
        Effect.flatMap(answer => Effect.fromOption(decodeProfiles(answer))),
        Effect.match({
          onFailure: () => Option.none<ReadonlyArray<{ readonly participant: string; readonly name: string }>>(),
          onSuccess: answer => Option.some(answer.profiles),
        }),
      )

      return Option.isNone(decoded) ? new Map<string, string>() : new Map(decoded.value.map(profile => [profile.participant, profile.name] as const))
    })

  /** What each run's record says about its agent, asked once per run (`runs.get`): a run never changes agent or owner. */
  const factsOfRun = new Map<string, RunFacts>()
  const runFacts = (runId: string) =>
    Effect.gen(function* () {
      const known = factsOfRun.get(runId)
      if (known !== undefined) return known
      const kernel = yield* Effect.service(Kernel)
      const facts = yield* kernel.invokeEncoded('runs.get', { runId }).pipe(
        Effect.map(answer =>
          Option.getOrNull(
            Option.map(decodeRunRecord(answer), run => ({
              agent: run.input.agent ?? null,
              owner: run.input.user?.id ?? null,
              worker: run.input.execution?.workerId ?? null,
              parent: run.parentRunId ?? null,
            })),
          ),
        ),
        Effect.catch(() => Effect.succeed<RunFacts>(null)),
      )

      if (factsOfRun.size >= rememberedRuns) factsOfRun.clear()
      factsOfRun.set(runId, facts)
      return facts
    })

  /** The agent a run turns as; a run whose record names none reads as nobody. */
  const runAgent = (runId: string) => Effect.map(runFacts(runId), facts => facts?.agent ?? null)

  /**
   * Where an agent run comes from (owner round 41), from its own record: the person whose turn it is (`input.user`) and
   * the fleet worker a bound turn names. The machine a run lives on with no binding is this one, which holds the runs.
   * A record this caller may not read, or a runs plugin without `runs.get`, leaves the facts out: presence never guesses.
   */
  const runOrigin = (runId: string, machine: string | null) =>
    Effect.map(runFacts(runId), (facts): OriginFacts =>
      facts === null ? { machine: null, owner: null } : { machine: facts.worker ?? machine, owner: facts.owner },
    )

  /** Who an agent is on screen (`agents.get`, as the caller); an agent the directory cannot answer keeps its id. */
  const faceOf = (id: string) =>
    Effect.flatMap(Effect.service(Kernel), kernel =>
      kernel.invokeEncoded('agents.get', { id }).pipe(
        Effect.map(answer => decodeAgentFace(answer)),
        Effect.catch(() => Effect.succeed(Option.none())),
        Effect.map((found): AgentFace =>
          Option.match(found, {
            onNone: () => ({ id, name: id, glyph: '', tone: null }),
            onSome: agent => ({ id, name: agent.name ?? id, glyph: agent.glyph ?? '', tone: agent.tone ?? null }),
          }),
        ),
      ),
    )

  /**
   * Who these agents are on screen (M35): the face the participants plugin answers for `agent:<id>` (M33), the same name,
   * glyph, tone and identity a thread row and a mention chip read, in one `participants.resolve` per page of ids. An
   * agent it answers no `agent` for, or a server without that plugin (or a caller who may not read profiles), falls back
   * to the directory (`agents.get`), as presence read it before.
   */
  const facesOf = (ids: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const kernel = yield* Effect.service(Kernel)
      const pages = Array.from({ length: Math.ceil(ids.length / profilePage) }, (_, index) => ids.slice(index * profilePage, (index + 1) * profilePage))
      const profiled = new Map<string, AgentFace>()
      yield* Effect.forEach(
        pages,
        page =>
          kernel.invokeEncoded('participants.resolve', { ids: page.map(id => `${agentPrefix}${id}`) }).pipe(
            Effect.map(answer => decodeAgentProfiles(answer)),
            Effect.catch(() => Effect.succeed(Option.none())),
            Effect.map(found => {
              if (Option.isNone(found)) return
              for (const profile of found.value.profiles) {
                if (profile.agent === undefined || profile.agent === null || !profile.participant.startsWith(agentPrefix)) continue
                const id = profile.participant.slice(agentPrefix.length)
                const { identity, glyph, tone } = profile.agent
                profiled.set(id, { id, name: profile.name, glyph, tone, identity })
              }
            }),
          ),
        { discard: true },
      )

      return new Map(
        yield* Effect.forEach(
          ids,
          id => {
            const known = profiled.get(id)
            return known === undefined ? Effect.map(faceOf(id), face => [id, face] as const) : Effect.succeed([id, known] as const)
          },
          { concurrency: 'unbounded' },
        ),
      )
    })

  /** The coordinator turn each delegated run came from, once known: a run is delegated once, by one turn. */
  const delegatedBy = new Map<string, string>()

  /**
   * Learns which coordinator turn delegated each of these runs (M38, D103), in one `delegation.lineage` per page: a
   * subagent `agent.delegate` started is a top-level run with no `parentRunId`, and only the delegation records whose
   * it is. A run found delegated by nobody is asked again on the next read (its row may not be written yet); no
   * delegation plugin, or a caller it refuses, leaves every run its own face.
   */
  const learnLineage = (runIds: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const unknown = [...new Set(runIds.filter(runId => !delegatedBy.has(runId)))]
      if (unknown.length === 0) return
      const kernel = yield* Effect.service(Kernel)
      const pages = Array.from({ length: Math.ceil(unknown.length / lineagePage) }, (_, index) => unknown.slice(index * lineagePage, (index + 1) * lineagePage))
      yield* Effect.forEach(
        pages,
        page =>
          kernel.invokeEncoded('delegation.lineage', { runIds: page }).pipe(
            Effect.map(answer => decodeLineage(answer)),
            // No delegation plugin, or a caller it refuses: nothing is learned, and every run keeps its own face.
            Effect.catch(() => Effect.succeed(Option.none())),
            Effect.map(found => {
              if (Option.isNone(found)) return
              if (delegatedBy.size >= rememberedRuns) delegatedBy.clear()
              for (const entry of found.value.lineage) delegatedBy.set(entry.runId, entry.parentRunId)
            }),
          ),
        { discard: true },
      )
    })

  /**
   * The agent whose run started this one (M35): a subagent's lead, by its run's `parentRunId`, else the coordinator turn
   * that delegated it (M38, `learnLineage` first). Only a lead running as a
   * different agent counts — a child that runs as its parent is just its parent — and a parent whose record cannot be
   * read leaves the run its own face.
   */
  const leadOf = (runId: string, agent: string) =>
    Effect.gen(function* () {
      const parent = (yield* runFacts(runId))?.parent ?? delegatedBy.get(runId) ?? null
      if (parent === null) return null
      const lead = yield* runAgent(parent)

      return lead === null || lead === agent ? null : lead
    })

  /**
   * Names every agent watcher by its agent (D47): an `agent:<id>` heartbeat by that id, a run by the agent its turn input
   * names. A subagent run wears its lead's face and says via whom (M35). Every distinct agent is resolved in one read; a
   * watcher whose agent nobody names is left as it is.
   */
  const withAgents = (watchers: ReadonlyArray<Watcher>) =>
    Effect.gen(function* () {
      const ids = yield* Effect.forEach(
        watchers,
        watcher => {
          if (watcher.kind !== 'agent') return Effect.succeed(null)
          if (watcher.participant.startsWith(agentPrefix)) return Effect.succeed(watcher.participant.slice(agentPrefix.length))
          return watcher.source === 'run' && watcher.runId !== null ? runAgent(watcher.runId) : Effect.succeed(null)
        },
        { concurrency: 'unbounded' },
      )
      // A run its own record gives no parent may still be a delegated subagent (M38): asked for every such run at once.
      const orphans = yield* Effect.forEach(
        watchers,
        (watcher, index) =>
          watcher.runId === null || ids[index] === null || ids[index] === undefined
            ? Effect.succeed([])
            : Effect.map(runFacts(watcher.runId), facts => (facts !== null && facts.parent === null ? [watcher.runId ?? ''] : [])),
        { concurrency: 'unbounded' },
      )
      yield* learnLineage(orphans.flat())
      const leads = yield* Effect.forEach(
        watchers,
        (watcher, index) => {
          const id = ids[index]
          return watcher.runId === null || id === null || id === undefined ? Effect.succeed(null) : leadOf(watcher.runId, id)
        },
        { concurrency: 'unbounded' },
      )
      const distinctIds = [...new Set([...ids, ...leads].filter(id => id !== null && id !== undefined))]
      if (distinctIds.length === 0) return watchers
      const faces = yield* facesOf(distinctIds)

      return watchers.map((watcher, index) => {
        const id = ids[index]
        const own = id === null || id === undefined ? undefined : faces.get(id)
        if (own === undefined) return watcher
        const lead = leads[index]
        const parent = lead === null || lead === undefined ? undefined : faces.get(lead)
        if (parent === undefined) return { ...watcher, name: own.name, agent: own }
        const face: AgentFace = {
          id: own.id,
          name: own.name,
          glyph: parent.glyph,
          tone: parent.tone,
          ...(parent.identity === undefined ? {} : { identity: parent.identity }),
          via: { id: parent.id, name: parent.name },
        }
        return { ...watcher, name: own.name, agent: face }
      })
    })

  /** At most once per `sweepEveryMillis`, a heartbeat also clears every other thread's expired leases. */
  const sweepIfDue = (now: number) =>
    Effect.gen(function* () {
      const due = yield* Ref.modify(options.lastSweep, last => (now - last >= settings.sweepEveryMillis ? [true, now] : [false, last]))
      if (!due) return
      const threads = yield* store.sweep(now)
      yield* Effect.forEach(threads, announce, { discard: true })
      yield* Effect.annotateCurrentSpan({ threads: threads.length })
    }).pipe(Effect.withSpan('presence sweep'))

  const read = (thread: string, now: number, threadsLoaded: boolean) =>
    Effect.gen(function* () {
      const [rows, runs, subscribed] = yield* Effect.all(
        [store.live({ thread, now, limit: settings.maxWatchers }), activeRuns(thread), subscribers(thread, threadsLoaded)],
        { concurrency: 3 },
      )
      const states = new Map(runs.map(run => [run.runId, activityOf(run.state)] as const))
      const leases = rows.map(row => {
        const lease = leaseWatcher(row, { now, staleAfterMillis: settings.staleAfterMillis })
        return lease.runId === null ? lease : { ...lease, activity: states.get(lease.runId) ?? null }
      })
      const announced = new Set(leases.flatMap(lease => (lease.runId === null ? [] : [lease.runId])))
      const activeAgents = rows.filter(row => row.kind === 'agent')
      const unannounced = runs.filter(run => !announced.has(run.runId))
      // Where an agent comes from: a lease recorded the machine and the person at beat time; a run says it in its record.
      // A view with no agent in it asks the host nothing.
      const machine = activeAgents.length === 0 && unannounced.length === 0 ? null : yield* thisMachine
      const facts = new Map<string, OriginFacts>(activeAgents.map(row => [row.participant, { machine: row.host, owner: row.owner }] as const))
      const fromRuns = yield* Effect.forEach(
        unannounced,
        (run: ActiveRun) =>
          Effect.map(runOrigin(run.runId, machine), origin => {
            facts.set(`run:${run.runId}`, origin)
            return {
              participant: `run:${run.runId}`,
              kind: 'agent',
              via: 'agent',
              session: run.runId,
              // A run whose agent nobody names (a workflow, a missing runs.get) reads as its kind in words, never "Agent".
              name: run.kind.replaceAll('.', ' '),
              agent: null,
              runId: run.runId,
              focus: null,
              source: 'run',
              since: run.createdAt,
              seenAt: run.updatedAt,
              ageMillis: Math.max(0, now - run.updatedAt),
              stale: false,
              activity: activityOf(run.state),
              following: null,
              origin: null,
              presenting: false,
            } satisfies Watcher
          }),
        { concurrency: 3 },
      )
      const subscribedIds = new Set(subscribed.map(ref => presenceIdOf(ref)))
      // Only a fresh lease outranks a subscription: a stale one is a view that stopped heartbeating, not a view that left.
      const leased = new Set(leases.filter(lease => !lease.stale).map(lease => lease.participant))
      // A subscriber that also heartbeats is listed once, by its lease (which knows how and since when).
      const fromSubscriptions = [...new Map(subscribed.filter(ref => !leased.has(presenceIdOf(ref))).map(ref => [presenceIdOf(ref), ref])).values()].map(
        (ref): Watcher => ({
          participant: presenceIdOf(ref),
          kind: kindOf(ref),
          via: 'other',
          session: 'subscription',
          name: null,
          agent: null,
          runId: null,
          focus: null,
          source: 'subscription',
          since: now,
          seenAt: now,
          ageMillis: 0,
          stale: false,
          activity: null,
          following: null,
          origin: null,
          presenting: false,
        }),
      )
      // A stale lease whose holder still has the view open is shown once, as that subscription.
      const shownLeases = leases.filter(lease => !lease.stale || !subscribedIds.has(lease.participant))
      // One resolve names every watcher that has none and every person an agent runs for; presence never prints an id.
      const caller = (yield* CurrentInvocation).participant
      const me = personOf(caller)
      /** The caller itself, by the strict id: not even an agent she runs is her. */
      const self = presenceIdOf(caller)
      const { watchers, names } = yield* withNames(
        yield* withAgents([...shownLeases, ...fromSubscriptions, ...fromRuns]),
        [...facts.values()].flatMap(origin => (origin.owner === null ? [] : [origin.owner])),
      )
      /** An agent's origin in words: its machine, and the person whose installation it works for, or `you` for the reader. */
      const originOf = (owner: string | null) => (owner === null ? null : owner === me ? 'you' : (names.get(owner) ?? null))
      const all = watchers.map(watcher => {
        const found = facts.get(watcher.participant)
        if (found === undefined) return watcher
        const owner = originOf(found.owner)
        return found.machine === null && owner === null ? watcher : { ...watcher, origin: { machine: found.machine, owner } }
      })
      // Hiding where is per participant and per server, and it never hides who: the lease and its kind stay listed.
      const people = [...new Set(all.map(watcher => watcher.participant))]
      const [hidden, invisible, hidingIdle] = yield* Effect.all([store.hidden(people), store.invisibleAmong(people), store.hidingIdleAmong(people)])
      // Invisible (M75) hides who as well: every watcher of an Invisible person, or of a lease another installation sent
      // for one, is left out for every reader but that participant itself (the strict id: not even an agent she runs).
      for (const row of rows) if (row.invisible === 1) invisible.add(row.participant)
      const seen = all.flatMap((watcher): ReadonlyArray<Watcher> => {
        if (watcher.participant === self) return invisible.has(self) ? [{ ...watcher, invisible: true }] : [watcher]
        if (invisible.has(watcher.participant)) return []
        // "Don't show when I'm idle": present for others, never faded nor aged (its last beat would give the age back);
        // the person still reads its own age.
        return hidingIdle.has(watcher.participant) ? [{ ...watcher, stale: false, seenAt: now, ageMillis: 0, hidesIdle: true }] : [watcher]
      })

      // Hiding where also hides whom one follows: following someone is where one is. A hidden presenter is never announced.
      const masked = seen.map(watcher =>
        hidden.has(watcher.participant) && (watcher.focus !== null || watcher.following !== null || watcher.presenting)
          ? { ...watcher, focus: null, following: null, presenting: false }
          : watcher,
      )
      // Hiding agents (M21) is the caller's own view: whether the thread is attended still counts everyone.
      const listed = Agents.shown(yield* store.agentsOf(self), masked, self)

      return {
        thread,
        state: masked.some(watcher => !watcher.stale && peopleKinds.has(watcher.kind)) ? 'attended' : 'unattended',
        watching: new Set(listed.map(watcher => watcher.participant)).size,
        watchers: listed.slice(0, settings.maxWatchers),
        heartbeatMillis: settings.heartbeatMillis,
        ttlMillis: settings.ttlMillis,
      } satisfies PresenceView
    })

  const list = (thread: string) =>
    Effect.gen(function* () {
      const threadsLoaded = yield* guard(thread)
      const now = yield* Clock.currentTimeMillis
      yield* expireThread(thread, now)
      return yield* read(thread, now, threadsLoaded)
    })

  /**
   * Whether a heartbeat may present (M12): a person offering where they are to follow. An agent or a service cannot
   * present, nor can a guest or a person hiding where they are. One presenter per thread at a time: a second Present is
   * refused unless it takes over, which ends the other presentation. Omitted, the lease keeps its flag.
   */
  const presentingOf = (
    input: typeof presenceWatch.input.Type,
    caller: { readonly thread: string; readonly participant: Participant; readonly kind: WatcherKind; readonly now: number },
  ) =>
    Effect.gen(function* () {
      if (input.presenting !== true) return input.presenting
      const id = presenceIdOf(caller.participant)
      // A guest (`members`' policy: an invitation's or a bridged chat poster's id) may follow a presenter, never present.
      if (!peopleKinds.has(caller.kind) || isGuestSubject(caller.participant.id) || !(yield* store.sharesWhere(id))) return false
      const others = yield* store.presentersElse({ thread: caller.thread, participant: id, now: caller.now })
      if (others.length === 0) return true
      if (input.takeOver !== true) return false
      yield* store.handOver({ thread: caller.thread, participant: id })

      return true
    })

  /**
   * Whom a heartbeat says its tab follows, as everyone on the thread reads it back ("Bea is following you"). It is the
   * caller's own string, so it is kept only when it names someone the caller can see right now (PR #82 review,
   * should-fix 6): a person or run where the caller would find them (`whereIs`: not hiding, not Invisible, in a thread
   * it may read), or an agent of this installation it may follow from this thread. Anything else is stored as no one,
   * so a heartbeat cannot make anyone appear followed, nor tell the thread of someone it cannot see. Omitted keeps it.
   */
  const followable = (following: string | null | undefined, thread: string) =>
    Effect.gen(function* () {
      if (following === undefined || following === null) return following
      const agent = agentIdentityOf(following)
      if (agent === null) return (yield* whereIs(following)).thread === null ? null : following
      if (!(yield* namesAgent(following, agent.handle, agent.did))) return null
      const found = yield* whereIsAgent({ participant: following, handle: agent.handle, scope: thread, held: null, last: null })

      return found.where.thread === null ? null : following
    })

  /**
   * Whether this installation's directory names the agent a follow names, as the caller reads it: unlike
   * `isLocalAgent`, which lets an unresolvable handle through so a follow keeps waiting, a follow the thread is told of
   * needs an agent that is there. No participants plugin, or a caller that may not ask, names none.
   */
  const namesAgent = (following: string, handle: string, did: string | null) =>
    Effect.flatMap(Effect.service(Kernel), kernel =>
      kernel.invokeEncoded('participants.resolve', { ids: [`${agentPrefix}${handle}`] }).pipe(
        Effect.map(answer => {
          const identity = Option.getOrUndefined(decodeAgentIdentity(answer))?.profiles[0]?.agent?.identity
          return identity !== undefined && (did === null || identity === following)
        }),
        Effect.orElseSucceed(() => false),
      ),
    )

  /** A heartbeat's focus, kept only when it names a panel this server knows (`Here.panels`); any other is none. */
  const knownFocus = (focus: (typeof presenceWatch.input.Type)['focus']) =>
    focus === undefined || focus === null || Here.panels.has(focus.panel) ? focus : null

  const watch = (input: typeof presenceWatch.input.Type) =>
    Effect.gen(function* () {
      const thread = yield* threadOf(input.thread)
      const threadsLoaded = yield* guard(thread)
      const participant = (yield* CurrentInvocation).participant
      const kind = kindOf(participant)
      const now = yield* Clock.currentTimeMillis
      const session = input.session ?? defaultSession
      yield* sweepIfDue(now)
      yield* expireThread(thread, now)
      const presenting = yield* presentingOf(input, { thread, participant, kind, now })
      // Another installation's person (M75): its Invisible outlives this lease, for the thread its hidden tab keeps open.
      const id = presenceIdOf(participant)
      if (kind === 'peer') yield* store.rememberForwarded({ participant: id, invisible: input.invisible === true })
      const joined = yield* store.beat({
        thread,
        participant: id,
        session,
        kind,
        via: input.via ?? (kind === 'agent' ? 'agent' : kind === 'peer' ? 'peer' : 'other'),
        name: input.name ?? null,
        runId: input.runId ?? null,
        focus: knownFocus(input.focus),
        following: yield* followable(input.following, thread),
        presenting,
        // The mark is another installation's person's Invisible (M75); an agent or a service never hides its lease.
        invisible: input.invisible === true && peopleKinds.has(kind),
        // Where it comes from (owner round 41): the machine this heartbeat runs on, and the person it acts for.
        host: yield* thisMachine,
        owner: personOf(participant),
        now,
        expiresAt: now + settings.ttlMillis,
      })
      // A join and a move are presence changes; a plain renewal is not, unless the lease had gone quiet: the rows and the
      // header showed it gone or stale meanwhile, and the shared board (`board.ts`) learns of a return only this way.
      const revived = joined.seenBefore !== null && now - joined.seenBefore >= settings.staleAfterMillis
      if (joined.joined || joined.focusChanged || revived) yield* announce(thread)

      const view = yield* read(thread, now, threadsLoaded)

      return { ...view, joined: joined.joined, self: { participant: id, session, presenting: presentsIn(view, id, session) } }
    })

  const leave = (input: typeof presenceLeave.input.Type) =>
    Effect.gen(function* () {
      const thread = yield* threadOf(input.thread)
      yield* guard(thread)
      const participant = (yield* CurrentInvocation).participant
      const left = yield* store.leave({ thread, participant: presenceIdOf(participant), session: input.session ?? defaultSession })
      if (left) yield* announce(thread)

      return { thread, left }
    })

  /**
   * The caller types in a thread's composer, or stopped (a send): one short-lived row, renewed by each keystroke the
   * composer reports and lapsing `typingMillis` after the last. Only a start or a stop announces; a renewal is quiet.
   * An agent is never typing (plan §8.1): its words arrive as its turn, so its call records nothing.
   */
  const typing = (input: typeof presenceTyping.input.Type) =>
    Effect.gen(function* () {
      const thread = yield* threadOf(input.thread)
      yield* guard(thread)
      const participant = (yield* CurrentInvocation).participant
      const kind = kindOf(participant)
      const answer = { thread, typingMillis: settings.typingMillis }
      if (kind === 'agent') return { ...answer, typing: false }
      const now = yield* Clock.currentTimeMillis
      const changed = input.typing
        ? yield* store.startTyping({ thread, participant: presenceIdOf(participant), kind, now, until: now + settings.typingMillis })
        : yield* store.stopTyping({ thread, participant: presenceIdOf(participant), now })
      if (changed) yield* announce(thread)

      return { ...answer, typing: input.typing }
    })

  /** The caller's status, "hide where I am", idle and "Agents" choices, server-side so they hold across tabs and devices. */
  const visibility = () => Effect.flatMap(CurrentInvocation, invocation => store.prefsOf(presenceIdOf(invocation.participant)))

  /**
   * Announces every thread the caller is on, and the ones it stopped presenting on: a choice about who sees it changes
   * the rows, headers and "Here now" that show it, so they re-read now.
   */
  const announceAll = (participant: string, stopped: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      const moves = yield* store.moves({ participant, runId: null, now, limit: settings.maxWatchers })
      yield* Effect.forEach(new Set([...moves.map(move => move.thread), ...stopped]), announce, { discard: true })
    })

  /**
   * Sets the status or the idle choice (M75); a field left out keeps its value. Going Invisible or hiding where ends
   * presenting, so showing again never brings a presentation back. Others see the switch to Invisible as a leave.
   */
  const setStatus = (input: { readonly status?: PresenceStatus | undefined; readonly showIdle?: boolean | undefined }) =>
    Effect.gen(function* () {
      const participant = (yield* CurrentInvocation).participant
      // Invisible is a person's choice (D176): an agent or a service working in a thread is always shown working there.
      if (input.status === 'invisible' && !peopleKinds.has(kindOf(participant)))
        return yield* new PresenceInputInvalid({
          message: 'only a person can go Invisible',
          hint: 'An agent or a service stays shown where it works; `hide-where` hides where it is, never that it works.',
        })
      const id = presenceIdOf(participant)
      yield* store.setStatus({ participant: id, status: input.status, showIdle: input.showIdle })
      const stopped = input.status === 'invisible' || input.status === 'hide-where' ? yield* store.stopPresenting(id) : []
      yield* announceAll(id, stopped)

      return yield* visibility()
    })

  /** Sets either preference or both; a field left out keeps its stored value. */
  const setVisibility = (input: { readonly where?: boolean | undefined; readonly agents?: AgentsChoice | undefined }) =>
    Effect.gen(function* () {
      const id = presenceIdOf((yield* CurrentInvocation).participant)
      const where = input.where
      if (where !== undefined) yield* store.setSharesWhere({ participant: id, where })
      if (input.agents !== undefined) yield* store.setAgents({ participant: id, agents: input.agents })
      // Hiding where ends presenting (M12), so showing where again does not bring a presentation back.
      const stopped = where === false ? yield* store.stopPresenting(id) : []
      // Either choice changes every thread one is on: the rows, headers and "Here now" that show it re-read now.
      yield* announceAll(id, stopped)

      return yield* visibility()
    })

  /**
   * Subscribe first, then the snapshot: a change committed in between is in the snapshot or triggers a re-read. The
   * snapshot is produced when its element is pulled, not when the stream is unwrapped: the caller's first pull is what
   * opened the subscription, so a join right after it is still seen.
   */
  const changed = (thread: string) =>
    Stream.unwrap(
      Effect.gen(function* () {
        yield* guard(thread)
        const notices = yield* bus.subscribe(presenceTopic)

        const first = Stream.fromEffect(list(thread))
        const updates = notices.pipe(
          Stream.filter(delivery => delivery._tag === 'Lagged' || delivery.value.thread === thread),
          Stream.mapEffect(() => list(thread)),
        )
        // Run steps are followed from the start, beside the snapshot: a turn that ends while it is read is still seen.
        return Stream.merge(Stream.concat(first, updates), runSteps(thread).pipe(Stream.mapEffect(() => list(thread))))
      }),
    )

  /** Whether the caller may read a thread: a refusal skips it, anything else (no threads plugin, a peer's thread) keeps it. */
  const readable = (thread: string) =>
    guard(thread).pipe(
      Effect.as(true),
      Effect.catchTag('PresenceDenied', () => Effect.succeed(false)),
    )

  /**
   * Where one participant is for the caller: its latest move in a thread the caller can read. Hiding where is honoured
   * whole: the follower learns nothing, not even the thread. An agent run is followed through the leases it announced
   * (`runId`), else through the thread `runs.get` names, with no focus: its tool calls have no presence seam yet.
   */
  const whereIs = (participant: string) =>
    Effect.gen(function* () {
      const nowhere: Whereabouts = { participant, thread: null, focus: null }
      const now = yield* Clock.currentTimeMillis
      if (!(yield* store.sharesWhere(participant))) return nowhere
      const runId = participant.startsWith('run:') ? participant.slice('run:'.length) : null
      const moves = yield* store.moves({ participant, runId, now, limit: settings.maxWatchers, shown: true })
      for (const move of moves) {
        if (!(yield* readable(move.thread))) continue
        return { participant, thread: move.thread, focus: Here.focusOf(move.focus_panel, move.focus_anchor) }
      }
      if (runId === null) return nowhere
      // A run that heartbeats nothing is still in its thread, read as the caller so `runs.get` applies its own guard.
      const kernel = yield* Effect.service(Kernel)
      const thread = yield* kernel.invokeEncoded('runs.get', { runId }).pipe(
        Effect.map(answer => Option.flatMap(decodeRunThread(answer), run => Option.fromNullishOr(run.threadId))),
        Effect.catch(() => Effect.succeed(Option.none<string>())),
      )
      if (Option.isNone(thread) || !(yield* readable(thread.value))) return nowhere

      return { participant, thread: thread.value, focus: null }
    })

  const sameWhere = (left: Whereabouts, right: Whereabouts) =>
    left.thread === right.thread && left.focus?.panel === right.focus?.panel && left.focus?.anchor === right.focus?.anchor

  /**
   * Where an agent run works now (owner round 40 council, Zed's "follow an agent"): each tool call it makes, read as the
   * caller from `agent.events` so the agent loop's own read guard applies, as a `tool` focus on that call in its thread.
   * No agent loop, or a stream the caller may not read, adds nothing: the run is still followed to its thread.
   */
  const toolCalls = (participant: string) =>
    participant.startsWith('run:')
      ? Stream.unwrap(
          Effect.map(Effect.service(Kernel), kernel =>
            kernel.streamEncoded('agent.events', { runId: participant.slice('run:'.length) }).pipe(
              Stream.map(element => decodeToolCalled(element)),
              Stream.filter(Option.isSome),
              Stream.map(called => called.value.event),
              Stream.filterEffect(called => readable(called.threadId)),
              Stream.map((called): Whereabouts => ({ participant, thread: called.threadId, focus: { panel: 'tool', anchor: called.callId } })),
              Stream.catch(() => Stream.empty),
            ),
          ),
        )
      : Stream.empty

  /**
   * Whether an agent identity names an agent of this installation: the identity `participants.resolve` gives its handle
   * here must be the one asked for. Another installation's agent works on that installation, never in a run this one
   * holds, so it is nowhere here; a bare handle, or a server with no participants plugin to ask, is this installation's.
   */
  const isLocalAgent = (participant: string, handle: string, did: string | null) =>
    did === null
      ? Effect.succeed(true)
      : Effect.flatMap(Effect.service(Kernel), kernel =>
          kernel.invokeEncoded('participants.resolve', { ids: [`${agentPrefix}${handle}`] }).pipe(
            Effect.map(answer =>
              Option.match(decodeAgentIdentity(answer), {
                onNone: () => true,
                onSome: found => {
                  const identity = found.profiles[0]?.agent?.identity
                  return identity === undefined || identity === participant
                },
              }),
            ),
            Effect.catch(() => Effect.succeed(true)),
          ),
        )

  /** An agent's live runs, newest first, in `thread` when it is given, each with the thread it works in. */
  const liveRunsOf = (handle: string, thread: string | undefined) =>
    Effect.flatMap(Effect.service(Kernel), kernel =>
      kernel.invokeEncoded('runs.list', { ...(thread === undefined ? {} : { threadId: thread }), states: activeStates, limit: agentRunsPage }).pipe(
        Effect.map(answer =>
          Option.match(decodeAgentRuns(answer), {
            onNone: () => [],
            onSome: rows =>
              rows
                .flatMap(row =>
                  row.agent?.id === handle && row.threadId !== null ? [{ runId: row.runId, thread: row.threadId, createdAt: row.createdAt }] : [],
                )
                .toSorted((left, right) => right.createdAt - left.createdAt),
          }),
        ),
        // No runs plugin, or a list this caller may not read: the agent is followed to no run, never a broken follow.
        Effect.catch(() => Effect.succeed([])),
      ),
    )

  /**
   * Where an agent is for the caller (M38, D102), followed by identity rather than one run: the run it follows (`held`)
   * while that run lives, else its newest live run in a thread the caller can read (in `scope` when one is given), and
   * within that run its latest announced move. With no live run it stays where it last worked, else in the thread it was
   * followed from, so the follower waits there for its next turn.
   */
  const whereIsAgent = (input: {
    readonly participant: string
    readonly handle: string
    readonly scope: string | undefined
    readonly held: string | null
    readonly last: string | null
  }) =>
    Effect.gen(function* () {
      const resting = input.last ?? input.scope ?? null
      const at = (thread: string | null, run: string | null, focus: Whereabouts['focus'] = null) => {
        const where: Whereabouts = { participant: input.participant, thread, focus }

        return { where, run }
      }
      if (!(yield* store.sharesWhere(`${agentPrefix}${input.handle}`))) return at(null, null)
      const runs = yield* liveRunsOf(input.handle, input.scope)
      const ordered = [...runs.filter(run => run.runId === input.held), ...runs.filter(run => run.runId !== input.held)]
      for (const run of ordered) {
        if (!(yield* readable(run.thread))) continue
        const now = yield* Clock.currentTimeMillis
        // Only this run's own leases: the participant `run:<id>` never heartbeats, so the run id alone selects them.
        const moves = yield* store.moves({ participant: `run:${run.runId}`, runId: run.runId, now, limit: settings.maxWatchers })
        for (const move of moves) {
          if (!(yield* readable(move.thread))) continue
          const focus = Here.focusOf(move.focus_panel, move.focus_anchor)
          return { where: { participant: input.participant, thread: move.thread, focus }, run: run.runId }
        }
        return at(run.thread, run.runId)
      }
      // No live run: an agent that announces where it is itself (`presence.watch` as `agent:<handle>`, an agent outside
      // any run of this installation) is followed through those leases, as following it by its id did before M38.
      const now = yield* Clock.currentTimeMillis
      const announced = yield* store.moves({ participant: `${agentPrefix}${input.handle}`, runId: null, now, limit: settings.maxWatchers })
      for (const move of announced) {
        if (!(yield* readable(move.thread))) continue
        return at(move.thread, null, Here.focusOf(move.focus_panel, move.focus_anchor))
      }

      return at(resting !== null && (yield* readable(resting)) ? resting : null, null)
    })

  /**
   * Each lifecycle step of a run the caller may watch that concerns the agent followed: a step of the run it holds, or
   * of any run that agent runs as, is where a follow moves on. Another agent's steps are dropped here (M43), so a busy
   * server does not re-read the runs list for every turn of every agent; a run never changes agent, so each run is asked
   * once (`runs.get`), and a run that cannot be asked counts as concerned, a re-read rather than a missed move.
   */
  const agentRunSteps = (handle: string, held: () => string | null) =>
    Stream.unwrap(
      Effect.map(Effect.service(Kernel), kernel => {
        const agents = new Map<string, string | null>()
        const concerns = (runId: string) => {
          if (runId === held()) return Effect.succeed(true)
          const known = agents.get(runId)
          if (known !== undefined) return Effect.succeed(known === handle)
          return kernel.invokeEncoded('runs.get', { runId }).pipe(
            Effect.map(answer => Option.getOrNull(Option.flatMap(decodeRunAgent(answer), run => Option.fromNullishOr(run.agent?.id)))),
            Effect.tap(agent =>
              Effect.sync(() => {
                if (agents.size >= rememberedRuns) agents.clear()
                agents.set(runId, agent)
              }),
            ),
            Effect.map(agent => agent === handle),
            Effect.catch(() => Effect.succeed(true)),
          )
        }
        return kernel.streamEncoded('runs.watch', { fromNow: true }).pipe(
          Stream.filterEffect(element => Option.match(decodeLifecycle(element), { onNone: () => Effect.succeed(false), onSome: step => concerns(step.runId) })),
          Stream.catch(() => Stream.empty),
        )
      }),
    )

  /**
   * Follow an agent by its identity (M38, D102): re-located on every presence notice and every step of its runs, its tool calls
   * read from whichever run it is in now. The run is held while it lives, so a newer run of the agent elsewhere never
   * pulls a follower out of the work they are watching; another installation's agent is nowhere.
   */
  const agentWhereabouts = (participant: string, agent: { readonly handle: string; readonly did: string | null }, scope: string | undefined) =>
    Stream.unwrap(
      Effect.gen(function* () {
        if (!(yield* isLocalAgent(participant, agent.handle, agent.did))) return Stream.succeed<Whereabouts>({ participant, thread: null, focus: null })
        const notices = yield* bus.subscribe(presenceTopic)

        let held: string | null = null
        let last: string | null = null
        const step = Effect.suspend(() => whereIsAgent({ participant, handle: agent.handle, scope, held, last })).pipe(
          Effect.tap(found =>
            Effect.sync(() => {
              held = found.run
              if (found.where.thread !== null) last = found.where.thread
            }),
          ),
        )
        const triggers = Stream.merge(
          notices,
          agentRunSteps(agent.handle, () => held),
        )
        return Stream.concat(Stream.fromEffect(step), triggers.pipe(Stream.mapEffect(() => step))).pipe(
          Stream.changesWith((left, right) => left.run === right.run && sameWhere(left.where, right.where)),
          Stream.switchMap(found =>
            Stream.concat(
              Stream.succeed(found.where),
              found.run === null ? Stream.empty : toolCalls(`run:${found.run}`).pipe(Stream.map(called => ({ ...called, participant }))),
            ),
          ),
          Stream.changesWith(sameWhere),
        )
      }),
    )

  /**
   * The threads plugin's `presence.get` (who has the thread open) as another installation reads it (M75): a peer asks it
   * through `peers.thread.read` and merges it into its own header, where this server's Invisible people would show, so
   * they are left out, as is anyone holding a lease shown to its holder only. Only a peer's read is filtered: this
   * server's own in-process readers (the inbox's "is she watching", a mention's candidates) need the truth, and no
   * transport audience reaches `presence.get`. A store that cannot say hides everyone but the caller: hiding someone by
   * mistake costs less than showing someone who asked not to be seen.
   */
  const subscribersForPeer = <
    A extends {
      readonly state: string
      readonly watchers: ReadonlyArray<{ readonly id: string; readonly kind: string; readonly installation?: string | null | undefined }>
    },
  >(
    thread: string,
    answer: A,
  ) =>
    Effect.gen(function* () {
      const invocation = yield* Effect.serviceOption(CurrentInvocation)
      if (Option.isNone(invocation) || invocation.value.participant.installation === undefined) return answer
      const caller = presenceIdOf(invocation.value.participant)
      const others = [...new Set(answer.watchers.map(watcher => presenceIdOf(watcher)))].filter(id => id !== caller)
      if (others.length === 0) return answer
      const now = yield* Clock.currentTimeMillis
      const hidden = yield* Effect.all([store.invisibleAmong(others), store.live({ thread, now, limit: settings.maxWatchers })]).pipe(
        Effect.map(
          ([invisible, leases]) =>
            (id: string) =>
              invisible.has(id) || leases.some(row => row.participant === id && row.invisible === 1),
        ),
        Effect.orElseSucceed(() => (id: string) => id !== caller),
      )
      const watchers = answer.watchers.filter(watcher => presenceIdOf(watcher) === caller || !hidden(presenceIdOf(watcher)))
      if (watchers.length === answer.watchers.length) return answer

      return { ...answer, watchers, state: watchers.some(watcher => watcher.kind === 'human') ? 'attended' : 'unattended' }
    })

  /**
   * Re-read on every presence notice (any thread: a move elsewhere is still a move), and yield only what changed; an
   * agent run's tool calls are moves too. An agent's identity is followed across its runs instead (M38).
   */
  const whereabouts = (participant: string, scope?: string) => {
    const agent = agentIdentityOf(participant)
    if (agent !== null) return agentWhereabouts(participant, agent, scope)
    return Stream.unwrap(
      Effect.gen(function* () {
        const notices = yield* bus.subscribe(presenceTopic)

        const moves = Stream.concat(Stream.fromEffect(whereIs(participant)), notices.pipe(Stream.mapEffect(() => whereIs(participant))))
        return Stream.merge(moves, toolCalls(participant)).pipe(Stream.changesWith(sameWhere))
      }),
    )
  }

  /**
   * Whether a thread may stand on the caller's rows: only one `threads.get` answers for the caller. Stricter than
   * `readable`, which keeps a thread this installation does not hold (a peer's, a purged one) open because its caller
   * named it; the overview names threads itself, so such a lease would tell anyone, a guest too, of a thread and who is
   * on it (D1). No threads plugin keeps presence open, as everywhere else: there is no thread list to fill either.
   */
  const onRows = (thread: string) =>
    Effect.flatMap(Effect.service(Kernel), kernel =>
      kernel.invokeEncoded('threads.get', { thread }).pipe(
        Effect.map((answer): RowsAnswer => ({ allowed: true, title: Option.getOrUndefined(Option.map(decodeTitle(answer), found => found.title)) })),
        Effect.catch(error => Effect.succeed<RowsAnswer>({ allowed: error._tag === 'ResolutionError' && error.kind === 'UnknownOperation', title: undefined })),
      ),
    )

  /**
   * What each agent run on the rows is doing, in one `runs.list` of the active runs, asked only when a face names a run.
   * No runs plugin, or runs the caller may not read, leave every activity unknown: presence never guesses.
   */
  const activities = (runIds: ReadonlyArray<string>) =>
    runIds.length === 0 || !settings.includeRuns
      ? Effect.succeed(new Map<string, Watcher['activity']>())
      : Effect.flatMap(Effect.service(Kernel), kernel =>
          kernel.invokeEncoded('runs.list', { states: activeStates, limit: overviewLeases }).pipe(
            Effect.map(output => {
              const wanted = new Set(runIds)
              const runs = Option.getOrElse(decodeRuns(output), () => [])
              return new Map(runs.filter(run => wanted.has(run.runId)).map(run => [run.runId, activityOf(run.state)] as const))
            }),
            Effect.catch(() => Effect.succeed(new Map<string, Watcher['activity']>())),
          ),
        )

  /** What one reader's faces were named as: the watcher each participant on its rows resolves to. */
  type Named = ReadonlyMap<string, Watcher>
  /** The faces a naming depends on: the same set read again is named the same, so it is not asked again. */
  const namingKey = (faces: ReadonlyArray<Watcher>) =>
    faces
      .map(face => JSON.stringify([face.participant, face.kind, face.runId, face.name, face.source]))
      .sort()
      .join('\n')

  /**
   * Who else is on each thread, for the thread list's rows (M11): the fresh leases of every thread the caller can read,
   * one face per participant, the most recently seen first. Hiding where one is hides one from every row (the thread is
   * the place); the caller is left out, as the header leaves it out. Agents that heartbeat are named by their agent (D47).
   * Whoever types in a thread's composer is on its row too, first among its faces and marked `typing`, lease or not;
   * `lapse` is how long until the first of those flags runs out, so a follower re-reads then.
   *
   * The leases come from the shared `board`; the read rights and names from the caller's own `reader`, asked as the caller
   * only when it does not hold them yet (PR #82 review, should-fix 3). `live` says the answer also depends on what agent
   * runs are doing, which changes without a presence notice; `refreshAt` is when the oldest right or name it used goes old.
   */
  const overviewOf = (faceCap: number, reader: Reader<Named>, board: Board) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      const caller = presenceIdOf((yield* CurrentInvocation).participant)
      const choice = yield* store.agentsOf(caller)
      const rows = board.rows
      const typed = board.typed.filter(row => row.until > now)
      // Hiding agents (M21) needs every agent's activity before the faces are picked: one waiting for approval stays.
      const early = choice === 'hidden' ? yield* activities(Agents.runsOf(rows, caller)) : null
      const byThread = new Map<string, Map<string, LeaseRow>>()
      for (const row of rows) {
        if (row.participant === caller) continue
        if (early !== null && !Agents.keepsRow(row, early)) continue
        const people = byThread.get(row.thread) ?? new Map<string, LeaseRow>()
        if (!people.has(row.participant)) people.set(row.participant, row)
        byThread.set(row.thread, people)
      }
      const typistsOf = new Map<string, Map<string, TypingRow>>()
      for (const row of typed) {
        if (row.participant === caller || row.kind === 'agent') continue
        const typists = typistsOf.get(row.thread) ?? new Map<string, TypingRow>()
        typists.set(row.participant, row)
        typistsOf.set(row.thread, typists)
        const people = byThread.get(row.thread) ?? new Map<string, LeaseRow>()
        if (!people.has(row.participant)) people.set(row.participant, typingLease(row))
        byThread.set(row.thread, people)
      }
      const candidates = [...byThread.entries()].slice(0, overviewThreads)
      const rights = yield* Effect.forEach(candidates, ([thread]) => reader.rightOf(thread, now, onRows(thread)), { concurrency: 8 })
      const shown = candidates.flatMap(([thread, people], index) => {
        const read = rights[index]?.answer
        if (read?.allowed !== true) return []
        const typists = typistsOf.get(thread) ?? new Map<string, TypingRow>()
        const everyone = [...people.values()]
        const first = [...everyone.filter(row => typists.has(row.participant)), ...everyone.filter(row => !typists.has(row.participant))]
        return [{ thread, title: read.title, watching: people.size, typists, rows: first.slice(0, faceCap) }]
      })
      const faces = shown.flatMap(entry => entry.rows.map(row => leaseWatcher(row, { now, staleAfterMillis: settings.staleAfterMillis })))
      const naming = yield* reader.namedFor(
        namingKey(faces),
        now,
        Effect.map(
          Effect.flatMap(withAgents(faces), agents => withNames(agents, [])),
          answer => new Map(answer.watchers.map(watcher => [watcher.participant, watcher] as const)),
        ),
      )
      const named = naming.named
      const states = early ?? (yield* activities([...new Set(faces.flatMap(face => (face.kind === 'agent' && face.runId !== null ? [face.runId] : [])))]))
      const faceOfRow = (row: LeaseRow, typing: boolean): RowWatcher => {
        const watcher = named.get(row.participant)
        const focus = Here.focusOf(row.focus_panel, row.focus_anchor)
        const activity = row.kind === 'agent' && row.run_id !== null ? (states.get(row.run_id) ?? null) : null
        const face = {
          participant: row.participant,
          kind: row.kind,
          name: watcher?.name ?? row.name,
          agent: watcher?.agent ?? null,
          focus,
          runId: row.run_id,
          activity,
        }
        return typing ? { ...face, typing } : face
      }
      const untils = shown.flatMap(entry => [...entry.typists.values()].map(row => row.until))
      const asked = [naming.at, ...rights.map(right => right.at)]

      return {
        overview: {
          threads: shown.map(entry => ({
            thread: entry.thread,
            ...(entry.title === undefined ? {} : { title: entry.title }),
            watching: entry.watching,
            watchers: entry.rows.map(row => faceOfRow(row, entry.typists.has(row.participant))),
            ...(entry.typists.size === 0 ? {} : { typing: entry.typists.size }),
          })),
          agents: choice,
        } satisfies PresenceOverview,
        lapse: untils.length === 0 ? null : Math.max(0, Math.min(...untils) - now),
        live: rows.some(row => row.kind === 'agent' && row.participant !== caller),
        refreshAt: Math.min(...asked) + readerTrustMillis,
        choice,
      }
    })
  type OverviewRead = Effect.Success<ReturnType<typeof overviewOf>>

  /**
   * "Here now" for a terminal (M17): the overview's faces, every one of them rather than a row's three, as entries people
   * first. A unary read of the same rules, so `notre presence here` and the sidebar section agree; its rights are asked
   * afresh on every call, as the caller, and its leases are the shared board as of now.
   */
  const here = () =>
    Effect.gen(function* () {
      const board = yield* boards.at(yield* bus.head)
      const read = yield* overviewOf(overviewLeases, new Reader<Named>(), board)

      return { here: Here.hereOf(read.overview) }
    })

  /**
   * One follower of the rows (M11). It re-reads on a presence notice about a thread it may read (any thread: a move
   * elsewhere is still a move), when membership or sharing changed (its rights are asked again), and on the heartbeat
   * tick only when the tick can change its answer: the shared board moved (a lease went stale, a flag lapsed, a notice it
   * skipped), an agent's run state may have moved, a right or name it holds went old, or its agents choice changed. Only
   * a changed overview is sent. While someone types, one more read waits for the first flag to lapse, so the dot goes a
   * few seconds after the last keystroke; a trigger that changes nothing does not cancel that wait.
   *
   * Before PR #82's review every follower re-read every lease and asked `threads.get` of every thread on the board on
   * every notice and tick; now a notice costs the board one read for everyone and each follower nothing it already knows.
   */
  const overview = () =>
    Stream.unwrap(
      Effect.gen(function* () {
        const notices = yield* bus.subscribe(presenceTopic)
        const access = yield* bus.subscribe(accessChanges)
        const caller = presenceIdOf((yield* CurrentInvocation).participant)
        const reader = new Reader<Named>()
        /** The newest presence notice this follower was told of, read or skipped: a re-read covers at least it. */
        let seen = yield* bus.head
        let last: { readonly board: Board; readonly read: OverviewRead } | undefined
        const read = (need: number) =>
          Effect.gen(function* () {
            const board = yield* boards.at(need)
            const answer = yield* overviewOf(rowFaces, reader, board)
            last = { board, read: answer }

            return answer
          })
        const untilLapse = (
          answer: OverviewRead,
        ): Stream.Stream<PresenceOverview, Effect.Error<ReturnType<typeof read>>, Effect.Services<ReturnType<typeof read>>> =>
          Stream.concat(
            Stream.succeed(answer.overview),
            answer.lapse === null
              ? Stream.empty
              : Stream.unwrap(
                  Effect.map(
                    Effect.andThen(
                      Effect.sleep(Duration.millis(answer.lapse)),
                      Effect.suspend(() => read(seen)),
                    ),
                    untilLapse,
                  ),
                ),
          )
        /** Whether the tick can change this follower's answer; when it cannot, it is dropped before it cancels anything. */
        const tickMatters = Effect.gen(function* () {
          if (last === undefined) return true
          const now = yield* Clock.currentTimeMillis
          if (last.read.live || now >= last.read.refreshAt) return true
          if ((yield* boards.at(seen)) !== last.board) return true

          return (yield* store.agentsOf(caller)) !== last.read.choice
        })
        const moves = notices.pipe(
          Stream.map(delivery => {
            if (delivery._tag !== 'Event') return Number.POSITIVE_INFINITY
            seen = Math.max(seen, delivery.offset)
            return reader.denies(delivery.value.thread) ? null : delivery.offset
          }),
          Stream.filter((need): need is number => need !== null),
        )
        const rights = access.pipe(
          Stream.map(() => {
            reader.forget()
            return seen
          }),
        )
        const ticks = Stream.tick(Duration.millis(settings.heartbeatMillis)).pipe(
          Stream.filterEffect(() => tickMatters),
          Stream.map(() => seen),
        )

        return Stream.concat(Stream.succeed(seen), Stream.mergeAll([moves, rights, ticks], { concurrency: 'unbounded' })).pipe(
          Stream.switchMap(need => Stream.unwrap(Effect.map(read(need), untilLapse))),
          Stream.changesWith((left, right) => JSON.stringify(left) === JSON.stringify(right)),
        )
      }),
    )

  return { list, watch, leave, changed, threadOf, visibility, setVisibility, setStatus, whereabouts, overview, here, typing, subscribersForPeer }
}

/**
 * Presence leases, the avatars in the thread header, on the thread list's rows and in the timeline's margin, and the bus
 * notices for live followers.
 */
export const makePresencePlugin = (options: PresenceOptions = {}) =>
  definePlugin({
    id: 'presence',
    version: '0.1.0',
    operations,
    setup: Effect.gen(function* () {
      const settings = settingsOf(yield* Schema.decodeUnknownEffect(PresenceOptions)(options))
      const sql = yield* SqlClient.SqlClient
      const store = yield* makeLeaseStore(sql)
      const bus = yield* EventBus
      const boards = yield* makeBoards({ store, bus, staleAfterMillis: settings.staleAfterMillis, ttlMillis: settings.ttlMillis, limit: overviewLeases })
      const presence = makePresence({ settings, store, bus, boards, lastSweep: yield* Ref.make(Number.NEGATIVE_INFINITY) })

      const ui = settings.panel
        ? [
            contributeUi({
              plugin: 'presence',
              entries: [
                watchingChip,
                rowAvatars,
                hereNow,
                typingLine,
                typingBeat,
                readingMarks,
                toolReadingMarks,
                presentCommand,
                statusCommand,
                hereNowChip,
                presentBar,
                presenceSettings,
                backChip,
              ],
            }),
          ]
        : []

      return [
        contribute(presenceWatch).impl({ name: 'sqlite', strength: 'default', run: presence.watch }),
        contribute(presenceList).impl({ name: 'sqlite', strength: 'default', run: input => Effect.flatMap(presence.threadOf(input.thread), presence.list) }),
        contribute(presenceLeave).impl({ name: 'sqlite', strength: 'default', run: presence.leave }),
        contribute(presenceChanged).impl({ name: 'sqlite', strength: 'default', run: input => presence.changed(input.thread) }),
        contribute(presenceVisibility).impl({ name: 'sqlite', strength: 'default', run: presence.visibility }),
        contribute(presenceSetVisibility).impl({ name: 'sqlite', strength: 'default', run: presence.setVisibility }),
        contribute(presenceSetStatus).impl({ name: 'sqlite', strength: 'default', run: presence.setStatus }),
        contribute(presenceWhereabouts).impl({ name: 'sqlite', strength: 'default', run: input => presence.whereabouts(input.participant, input.thread) }),
        contribute(presenceOverview).impl({ name: 'sqlite', strength: 'default', run: () => presence.overview() }),
        contribute(presenceHere).impl({ name: 'sqlite', strength: 'default', run: () => presence.here() }),
        contribute(presenceTyping).impl({ name: 'sqlite', strength: 'default', run: presence.typing }),
        // The threads plugin's `presence.get`, by id: this plugin takes no dependency on threads (M75).
        contributeEach({
          select: operation => operation.id === 'presence.get',
          build: () => ({ phase: 'finalize', name: 'invisible-for-peers', map: (output, input) => presence.subscribersForPeer(input.thread, output) }),
        }),
        whenLoaded(exposures),
        ...ui,
      ]
    }),
  })

export const presencePlugin = makePresencePlugin()
