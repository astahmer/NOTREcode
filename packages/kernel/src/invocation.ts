import { Context, Effect } from 'effect'
import type { WireError } from './errors.ts'

/**
 * Type-level registries a vocabulary module fills by declaration merging (`declare module`), so the names type-check
 * at call sites while the kernel's logic never mentions one. Empty, a level or kind is any string. `@public`: knip
 * cannot see a `declare module` augmentation as a use of the export.
 *
 * @public
 */
// oxlint-disable-next-line typescript/no-empty-object-type -- filled by declaration merging
export interface ScopeLevelRegistry {}
/** @public */
// oxlint-disable-next-line typescript/no-empty-object-type -- filled by declaration merging
export interface ParticipantKindRegistry {}
/** @public */
// oxlint-disable-next-line typescript/no-empty-object-type -- filled by declaration merging
export interface ChannelRegistry {}

type Registered<Registry> = [keyof Registry] extends [never] ? string : Extract<keyof Registry, string>

/** A scope level name. The kernel ranks levels by the `ScopeModel` its composition root registers; it knows no names. */
export type ScopeLevel = Registered<ScopeLevelRegistry>

export type ScopeChain = { readonly [Level in ScopeLevel]?: string }

export interface ScopeRef {
  readonly level: ScopeLevel
  readonly id: string
}

/** Opaque to the kernel: guards and `match.participant` compare it, nothing else reads it. */
export type ParticipantKind = Registered<ParticipantKindRegistry>

/**
 * The surface a call came in through (`cli`, `web`, `tui`, …), opaque to the kernel like a participant kind: a record a
 * call writes reads it to say where it came from (`runs`' `stoppedBy`), and the kernel never branches on a name.
 */
export type Channel = Registered<ChannelRegistry>

export interface Participant {
  readonly id: string
  readonly kind: ParticipantKind
  readonly installation?: string
  readonly onBehalfOf?: Participant
}

export interface Invocation {
  /** Device limits on work done for the caller. Never grants authority to the service itself. */
  readonly answeringGrant?: ReadonlySet<string> | undefined
  readonly participant: Participant
  readonly scope: ScopeChain
  readonly correlationId: string
  /**
   * The surface the call arrived on, when its entry point knows it: the CLI's own boot, or the client kind of the
   * connection a server dispatches for. Absent for work a process does on its own (a timer, a recovery).
   */
  readonly channel?: Channel
}

/** The caller when nobody set one: the person at the keyboard of this process. */
export const localParticipant: Participant = { id: 'local', kind: 'human' }

export const CurrentInvocation = Context.Reference<Invocation>('notrecode/CurrentInvocation', {
  defaultValue: () => ({ participant: localParticipant, scope: {}, correlationId: 'local' }),
})

/**
 * The operation ids the caller that reached this kernel may use, when it came in through a server: a transport token, a
 * paired device, an MCP session. Absent for a local process (the person at the keyboard), where nothing is restricted.
 *
 * A server passes what its exposure serves for that caller. An operation acting on the owner's resources checks it
 * against its own start operation before acting: `runs.start` only starts a kind whose start operation is granted, so a
 * device granted `runs.start` cannot start an agent turn it was never given.
 */
export const CallerGrant = Context.Reference<ReadonlySet<string> | undefined>('notrecode/CallerGrant', { defaultValue: () => undefined })

/**
 * Whether the caller is the installation's owner, as the server knows it: the credential `notre serve` minted, or a
 * browser session speaking for the owner participant. The owner's own session is the person at this machine reached
 * over a transport, so a read that refuses "other participants' rows" to a restricted caller (Activity's decisions and
 * traces) still shows them. False for every other credential: a paired device, a guest or another token stays
 * restricted whatever its exposure covers.
 */
export const CallerOwner = Context.Reference<boolean>('notrecode/CallerOwner', { defaultValue: () => false })

/** Live, in-process proof supplied by an authenticated transport, never by an operation's input. */
export interface CallerSessionShape {
  readonly source: object
  readonly connection: object | undefined
  /**
   * Whether the page that made this call runs on the machine this server runs on: the transport answers it on a WebSocket
   * upgrade and on `POST /invoke` alike, by one rule (`onThisMachine`: a peer the machine answers to, with no proxy in
   * front of it), and leaves it undefined where there is no peer to judge (a relay channel, an in-memory pipe). What an
   * operation that opens a window on the server's own screen reads, and refuses without.
   */
  readonly local?: boolean | undefined
  readonly check: (operation: string) => Effect.Effect<
    {
      readonly participant: Participant
      readonly scope: ScopeChain
      readonly owner: boolean
      readonly grant: ReadonlySet<string> | undefined
      /** The browser login (its `web.sessions` id) the credential is, when a browser session presented it. */
      readonly login?: string
    },
    WireError
  >
}

export const CallerSession = Context.Reference<CallerSessionShape | undefined>('notrecode/CallerSession', { defaultValue: () => undefined })

/**
 * Whether the caller's chain is rooted at the installation owner: the owner's own credential, or an in-process caller no
 * transport vouched for — the person at the keyboard or what they started (a trigger, an agent, a delegated subagent, a
 * scheduled task), however many `onBehalfOf` hops away. A caller rooted in a grant or a live session (a paired device, a
 * token, a guest) or in another installation (a peer, a delegation for one) is not. Marked pure so a bundle that never
 * reads it (the web shell) drops it.
 */
export const callerRootedAtOwner: Effect.Effect<boolean> = /* @__PURE__ */ Effect.gen(function* () {
  if (yield* CallerOwner) return true
  if ((yield* CallerGrant) !== undefined) return false
  if ((yield* CallerSession) !== undefined) return false
  let participant: Participant | undefined = (yield* CurrentInvocation).participant

  while (participant !== undefined) {
    if (participant.installation !== undefined) return false
    participant = participant.onBehalfOf
  }
  return true
})

export class Participants {
  /**
   * Whether this participant is a person acting for nobody but themselves. A plan, a trigger, a notice, an agent (its
   * shell included) acts for someone, or is no human.
   */
  static readonly actsAsPerson = (participant: Participant): boolean => participant.kind === 'human' && participant.onBehalfOf === undefined

  /**
   * Runs a call one plugin makes to do what its own operation was asked for, in that plugin's name and on behalf of the
   * caller: the operation they called is what asks and what a yes covers, so its parts do not ask again. The caller's
   * grant, session and scope stay, and every rule on what they may do follows `onBehalfOf`. A person's call stays theirs,
   * and so does a service's: nobody is asked about a server's own job, and it keeps acting for whom it acted for.
   */
  static readonly asPartOf =
    (plugin: string) =>
    <A, E, R>(call: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
      Effect.updateService(call, CurrentInvocation, (invocation): Invocation =>
        invocation.participant.kind === 'service' || Participants.actsAsPerson(invocation.participant)
          ? invocation
          : { ...invocation, participant: { id: plugin, kind: 'service', onBehalfOf: invocation.participant } },
      )
}

/** Whether a person makes this call themselves (`Participants.actsAsPerson`): what a guard reads when only a person may start something. */
export const callerIsPerson: Effect.Effect<boolean> = /* @__PURE__ */ Effect.map(CurrentInvocation, invocation =>
  Participants.actsAsPerson(invocation.participant),
)

export const withInvocation =
  (invocation: Invocation) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.provideService(effect, CurrentInvocation, invocation)

/**
 * Ranked scopes. `levels` lists level names in authority order, most authoritative first; specificity is the reverse,
 * so among `normal` implementations the deepest level wins. An unscoped contribution sits at the first level.
 * `forceFloor` is the least authoritative level an `impl` may use `strength: 'force'` at; it defaults to the first level.
 */
export interface ScopeModel {
  readonly levels: ReadonlyArray<ScopeLevel>
  readonly forceFloor?: ScopeLevel
}

/** What the plan compiler needs from a `ScopeModel`, precomputed once per kernel. */
export interface ScopeRanking {
  readonly levels: ReadonlyArray<ScopeLevel>
  /** Name of the unscoped (root) level, used in explanations. */
  readonly root: string
  readonly forceFloor: number
  /** Authority rank of a level, 0 = most authoritative; an unscoped contribution is 0, an unknown level is -1. */
  readonly rank: (level: ScopeLevel | undefined) => number
}

export const scopeRanking = (model: ScopeModel): ScopeRanking => {
  const index = new Map(model.levels.map((level, position) => [level, position]))
  return {
    levels: model.levels,
    root: model.levels[0] ?? 'unscoped',
    forceFloor: model.forceFloor === undefined ? 0 : (index.get(model.forceFloor) ?? 0),
    rank: level => (level === undefined ? 0 : (index.get(level) ?? -1)),
  }
}
