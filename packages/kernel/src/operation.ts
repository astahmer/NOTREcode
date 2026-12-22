import { type Effect, Schema, type Stream } from 'effect'

export type UnaryKind = 'query' | 'mutation'
export type StreamKind = 'stream' | 'subscription'
export type Kind = UnaryKind | StreamKind
export type Audience = 'default' | 'ui' | 'admin' | 'guest'

export interface OperationDef<I, O, E, K extends Kind> {
  readonly id: string
  readonly kind: K
  /** Bump when the contract or its default behavior changes; part of the plan identity durable runs pin. */
  readonly version?: string
  readonly description?: string
  /**
   * An operation one plugin provides for another plugin, never for a person: `secrets.backend.get`, `runs.body`,
   * `activity.scan`. With no provider enabled nothing is broken — the seam has no implementation yet, and a caller
   * reaches its plugin-facing operation instead — so `operations.list` reports the seam and the Operations panel reads
   * it as `seam · no provider enabled`, never as unresolved.
   */
  readonly seam?: boolean
  /**
   * A read that fans out over the seam implementations other plugins register (`leftovers.list` over `leftovers.scan`,
   * `activity.list` over `activity.scan`). A narrowed boot loads the entry that serves this operation but not every entry
   * that fills the seam, so such a read would report a contributor left out as unavailable instead of failing: it never
   * narrows, and a caller's narrowing decision reads this flag instead of listing operation ids.
   */
  readonly readsSeams?: boolean
  /**
   * An implementation that calls other plugins' operations by id, outside any plan `explain` can name, and reports a
   * missing one itself instead of failing (`multiplayer.exposure` lists share-links, invites and members; `inbox.email.test`
   * asks the notification router). A narrowed boot would load this plugin alone and answer with less, never knowing it:
   * such an operation never narrows. The plugin declares it on its own contract, so the CLI's boot reads this flag instead
   * of keeping a list of other plugins' operation ids.
   */
  readonly callsOthersById?: boolean
  /**
   * Decides a parked gate: approving a run, accepting a review, an external hook, a composition, a plan or a capability.
   * A paired device needs the owner's approval grant (`devices.pair { approve: true }`) to call one, because deciding
   * would answer its own request. Declared here so a security check names the family, never one operation id.
   */
  readonly approval?: boolean
  /**
   * Reached by the installation's owner alone: revealing a secret's value, setting the approval mode every agent runs
   * under, saving a profile. A transport refuses it to any other credential even where the server's exposure lists it,
   * and the page guard reads the flag instead of a list of ids, so a plugin marks its own operation owner-only.
   */
  readonly ownerOnly?: boolean
  /**
   * The client audiences a server serves this operation to when `server.expose` names their group: `default` (any
   * client token, `@default`), `ui` (a full interactive client, `@ui`), `admin` (changes which code runs or reveals the
   * installation, `@admin`) and `guest` (a guest invited into one thread, `@guest`). Absent: no group serves it, so it
   * stays in-process unless `server.expose` names its id.
   */
  readonly exposure?: ReadonlyArray<Audience>
  readonly input: Schema.Codec<I, unknown>
  readonly output: Schema.Codec<O, unknown>
  readonly error?: Schema.Codec<E, unknown>
  /** Static dispatch key (e.g. a tool name). Contributions can match on it without evaluating predicates. */
  readonly matchKey?: (input: I) => string
  readonly onGenerationChange?: 'keep' | 'restart'
  /**
   * A live stream the transport may run and encode once for every subscriber that asks for the same thing, fanning
   * the elements out to all of them. A subscriber that attaches while it runs starts on the next element, so only a
   * stream whose late subscriber sees the same thing with or without the part it missed opts in: a feed of live
   * deltas, never a stream whose first element is a snapshot of what the subscriber must show.
   */
  readonly fanout?: boolean
  /**
   * A write whose second run leaves what the first left (it sets a whole value). A transport sends it again when a
   * dropped connection cut it in flight, as it does a query, instead of failing it with `Disconnected`.
   */
  readonly idempotent?: boolean
  /**
   * A write that, called again under the same correlation, finds what its first call left and goes on from it (a question
   * still waiting for its answer). A durable caller that resumes after a crash runs its unfinished call again instead of
   * reporting that nobody knows how it ended. A transport cannot use it: its repeat is a new correlation.
   */
  readonly reattaches?: boolean
  /**
   * A call that lasts as long as what it carries out (a whole run's drive, a run body), not as long as a request: like a
   * stream or a subscription, latency statistics list it apart from the calls someone waits on.
   */
  readonly openEnded?: boolean
  /** Error tags that end a call as planned (a run body that pauses until a signal), so its span is not a failure. */
  readonly outcomes?: ReadonlyArray<string>
  /**
   * The reads this write can change, as operation ids or `prefix.*` patterns. A client that shares reads in flight
   * keeps every other one; absent, a write ends them all.
   */
  readonly invalidates?: ReadonlyArray<string>
  /**
   * Opt-in protection of a confirmed write against a repeated submit (a double click, a retry after a lost answer): the
   * input's key for this intent (`idempotencyKeyField`), made once by the caller. The same caller repeating the same key
   * within ten minutes gets the first call's result instead of a second effect, even while the first still runs; a call
   * that failed is forgotten, so its retry runs. Absent, or undefined for an input: every call runs.
   */
  readonly idempotencyKey?: (input: I) => string | undefined
  /**
   * Resume contract for streams: `cursor` reads the position an element represents, `from` returns the input that
   * continues after a position. With it, a restart on a new generation (and a transport reconnect) resumes from the
   * last delivered element instead of replaying from the original input.
   */
  // Method syntax keeps the definition assignable to the erased registry type (methods are bivariant).
  readonly resume?: { cursor(output: O): string | undefined; from(input: I, cursor: string): I }
}

// oxlint-disable-next-line typescript/no-explicit-any -- heterogeneous registry of operation contracts
export type AnyOperation = OperationDef<any, any, any, Kind>

/** Whether a call whose outcome was lost can simply run again: it reads, sets a whole value, or finds its first call. */
export const repeatable = (operation: AnyOperation): boolean => operation.kind === 'query' || operation.idempotent === true || operation.reattaches === true

export const defineOperation = <I, O, E = never, K extends Kind = Kind>(def: OperationDef<I, O, E, K>): OperationDef<I, O, E, K> => def

/** What an implementation, decorator or caller produces: an Effect for unary kinds, a Stream for streaming kinds. */
export type RunOf<K extends Kind, O, E, R> = K extends UnaryKind ? Effect.Effect<O, E, R> : Stream.Stream<O, E, R>

/**
 * A `true`-only input field (`Schema.Literal(true)`) reads two ways. It is the confirm opt-in: the one `--yes` (or a
 * terminal's "yes") sets, with no flag of its own, after the call without it previewed what it would do. Or it is a plain
 * opt-in a person asks for by its own flag (`--unredacted`, `--replace`). A generated command used to take the first such
 * field as the confirm, so the order of the fields decided what `--yes` meant (multiplayer M72, D170). The role is now
 * declared: the JSON Schema `format` of the field says which it is, since `format` is the annotation every JSON Schema
 * document of a contract keeps, through `tools.list`, `notre ops describe` and the generated manifest alike. They live
 * here, beside `defineOperation`, since every contract already loads this module.
 */
export const confirmFormat = 'confirm'
/** The JSON Schema `format` of a plain opt-in: its own flag, never set by `--yes`. */
export const optInFormat = 'opt-in'
/** A `true`-only field with one of these names is the confirm without a declaration: the name says what it is. */
export const confirmNames: ReadonlyArray<string> = ['confirm', 'yes']

/** The confirm opt-in under another name (`apply`, `asNew`, `revoke`): `--yes` sets it. */
export const ConfirmOptIn = Schema.Literal(true).annotate({ format: confirmFormat })
/**
 * A `true`-only field that is not a confirmation (`unredacted`, `replace`): a flag of its own. It stays `true`-only, not a
 * Boolean, where `false` would mean nothing, and an MCP caller is still asked before a call that sets it.
 */
export const PlainOptIn = Schema.Literal(true).annotate({ format: optInFormat })
