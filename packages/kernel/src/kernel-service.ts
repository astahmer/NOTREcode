import { Context, type Duration, Effect, Schema, type Stream } from 'effect'
import type { GenerationRejected, InvokeError, ResolutionError, WireError } from './errors.ts'
import type { ErasedEncoded, ErasedValue } from './erase.ts'
import type { PlanExplanation } from './explain.ts'
import type { ApprovalIssuerShape } from './approval.ts'
import type { ArrangementSpec } from './arrangement.ts'
import type { Invocation, ScopeModel } from './invocation.ts'
import type { AnyOperation, OperationDef, StreamKind, UnaryKind } from './operation.ts'
import type { PlanCachePolicy, PlanCacheStats } from './plan-cache.ts'
import type { ObserverFailureHandler } from './plan.ts'
import type { Plugin } from './plugin.ts'

/**
 * Names the behavior a durable run started with. `identity` is a content address of the loaded plugins and
 * operation versions, so it survives restarts: the same plugins give the same identity in any process.
 */
export interface PinRef {
  readonly identity: string
  /** `id@version` of every plugin, so a drift can say what changed. */
  readonly plugins: ReadonlyArray<string>
}

export interface InvokeOptions {
  /** Run on pinned behavior. Guards still come from the current generation. Nested calls inherit the pin. */
  readonly pin?: PinRef
  /** Fail if a security-sensitive lookup no longer describes the current generation. Never runs pinned behavior. */
  readonly currentGeneration?: number
}

export interface GenerationInfo {
  readonly id: number
  readonly identity: string
  /**
   * `hash` fingerprints what the plugin defines and contributes (operation ids, versions and kinds; contribution
   * operations, phases and names), so a run record can tell two loads of one `id@version` apart when their surface
   * differs. Function bodies are not hashed. Absent from a generation another process described.
   */
  readonly plugins: ReadonlyArray<{ readonly id: string; readonly version: string; readonly hash?: string }>
  /** Plugin ids added, removed or changed (version) relative to the previous generation. */
  readonly changes: { readonly added: ReadonlyArray<string>; readonly removed: ReadonlyArray<string>; readonly changed: ReadonlyArray<string> }
  readonly diagnostics: ReadonlyArray<string>
}

export interface KernelOptions {
  /**
   * Keyed plans (scoped or matched contributions) each generation keeps, one per scope chain × participant × match key;
   * the least recently used is dropped beyond it. Default 1024. Invariant plans are one per operation and not counted.
   */
  readonly planCacheCapacity?: number
  /**
   * Replaces the keyed plan cache's eviction policy. It is called once per generation with the capacity and must stay
   * within it. The kernel keys entries by generation, pinned guard generation, scope chain, participant and match key,
   * so a policy cannot mix plans across those; it only decides what to drop. Default: least recently used.
   */
  readonly planCachePolicy?: PlanCachePolicy
  /** Ranked scope levels. Default: the core vocabulary (`installation > org > user > project > thread`, force at org). */
  readonly scopes?: ScopeModel
  /**
   * Ids of the plugins whose setup may claim the approval issuer (`claimApprovalIssuer`). Default: none, so no grant is
   * honored and every `Ask` stays a refusal. An id loaded twice in one generation is refused for both copies.
   */
  readonly approvalIssuers?: ReadonlyArray<string>
  /**
   * The issuer the kernel recognizes grants from. Default: a private one. A composition root passes its own when a
   * transport it runs (not a plugin) must also issue grants; it must not hand it to plugins.
   */
  readonly approvalIssuer?: ApprovalIssuerShape
  /**
   * Ids of the plugins whose setup may rearrange other plugins' contributions (`arrangeContributions`): disable,
   * reorder, re-scope or change strength. Default: none. An id loaded twice in one generation is refused for both copies.
   */
  readonly arrangers?: ReadonlyArray<string>
  /**
   * Called when a detached `observe` contribution fails or dies, off the result path (the composition root sends it to
   * `health.report`). Default: a warning in the log. Plans without observers never call it.
   */
  readonly onObserverFailure?: ObserverFailureHandler
  /**
   * How long the kernel waits for one plugin's scope of a replaced generation to close before it logs a warning naming
   * the plugin and stops waiting (the close keeps running detached). Bounds the wait of the next reload, of
   * `awaitRetired` and of the kernel's own shutdown on a finalizer that never finishes. Default 10 seconds.
   */
  readonly generationCloseTimeout?: Duration.Input
}

export interface ReloadOptions {
  /** Reject the whole generation when any plugin's setup fails, instead of committing without it. */
  readonly strict?: boolean
  /**
   * Answer only once the generation this reload replaced has closed (each plugin scope bounded by
   * `generationCloseTimeout`), or still serves in-flight calls or pins. Default: answer once the new generation is live
   * and close the old one in the background.
   */
  readonly awaitRetired?: boolean
}

export interface Pin extends PinRef {
  readonly generation: number
  /** Lets the pinned generation close once nothing else uses it. The identity stays valid for resuming later. */
  readonly release: Effect.Effect<void>
}

/** One streamed element as a transport sends it: the encoded output, and the resume cursor the operation declares. */
export interface EncodedElement {
  readonly output: Schema.Json
  readonly cursor: string | undefined
}

/** A streamed element per operation, encoded with the operation's own codecs: what a transport sends. */
export type EncodedStream = (operationId: string, input: ErasedEncoded, options?: InvokeOptions) => Stream.Stream<EncodedElement, WireError>

export interface KernelShape {
  readonly invoke: <I, O, E>(operation: OperationDef<I, O, E, UnaryKind>, input: NoInfer<I>, options?: InvokeOptions) => Effect.Effect<O, E | InvokeError>
  readonly stream: <I, O, E>(operation: OperationDef<I, O, E, StreamKind>, input: NoInfer<I>, options?: InvokeOptions) => Stream.Stream<O, E | InvokeError>
  /** For transports (CLI, HTTP, MCP, peers): find by id, decode input, call by kind, encode output and errors. */
  readonly invokeEncoded: (operationId: string, input: ErasedEncoded, options?: InvokeOptions) => Effect.Effect<Schema.Json, WireError>
  readonly streamEncoded: (operationId: string, input: ErasedEncoded, options?: InvokeOptions) => Stream.Stream<Schema.Json, WireError>
  /**
   * `streamEncoded` with each element's resume cursor beside its output, taken from the typed value before encoding.
   * A transport spends no second decode per element to find it.
   */
  readonly streamEncodedElements: EncodedStream
  /** `input` resolves match keys, so the explanation matches what that input would run. */
  readonly explain: (
    operation: AnyOperation,
    invocation?: Invocation,
    input?: ErasedValue,
    /** `arrangement`: preview the plan with this arrangement instead of the current one (nothing swaps). */
    options?: { readonly arrangement?: ArrangementSpec },
  ) => Effect.Effect<PlanExplanation, ResolutionError>
  readonly operations: Effect.Effect<ReadonlyArray<AnyOperation>>
  readonly operation: (operationId: string) => Effect.Effect<AnyOperation, ResolutionError>
  readonly generation: Effect.Effect<GenerationInfo>
  readonly generations: Stream.Stream<GenerationInfo>
  /** Size, capacity and evictions of the current generation's keyed plan cache. */
  readonly planCache: Effect.Effect<PlanCacheStats>
  /**
   * Make-before-break: builds and validates the new generation, then swaps. The old one closes once drained, in the
   * background (see `awaitRetired`). Plugin setups get the services the kernel was created with; a plugin needing anything else fails its setup and
   * is excluded with a diagnostic.
   */
  readonly reload: (plugins: ReadonlyArray<Plugin<unknown>>, options?: ReloadOptions) => Effect.Effect<GenerationInfo, GenerationRejected>
  /**
   * Rebuilds the current generation from the same plugin objects, make-before-break like `reload`. A plugin whose
   * `operations` or `version` depend on state it learned at runtime (tools a remote server lists) calls it to publish
   * the change. Reloads and refreshes are serialized, so a refresh never drops plugins a concurrent reload adds.
   */
  readonly refresh: (options?: ReloadOptions) => Effect.Effect<GenerationInfo, GenerationRejected>
  readonly pin: Effect.Effect<Pin>
}

export class Kernel extends Context.Service<Kernel, KernelShape>()('notrecode/Kernel') {}

/**
 * Called with the plan of every call this fiber makes, nested calls included, before it runs. The runs engine sets it
 * while it drives a body, to learn which plugins the run depends on. Unset (the default), a call pays one context read.
 */
export const PlanObserver = Context.Reference<((plan: PlanExplanation) => void) | undefined>('notrecode/PlanObserver', {
  defaultValue: () => undefined,
})

/**
 * Called with the id of every operation this fiber looks up or calls that its generation does not hold, nested calls
 * included, before the call fails. A caller that booted only some plugins sets it: an implementation may handle the
 * failure itself and answer with less, and only this says something was missing. Unset (the default), only a failing
 * lookup pays one context read.
 */
export const AbsentOperation = Context.Reference<((operationId: string) => Effect.Effect<void>) | undefined>('notrecode/AbsentOperation', {
  defaultValue: () => undefined,
})

/**
 * Whether an operation is loaded, asked by its id. Prefer it to searching `kernel.operations`: a lookup by id that finds
 * nothing is reported to `AbsentOperation`, so a command that started only some plugins knows its answer lacks one.
 */
export const isLoaded = (kernel: Pick<KernelShape, 'operation'>, operationId: string): Effect.Effect<boolean> => Effect.isSuccess(kernel.operation(operationId))

export class KernelNotReady extends Schema.TaggedError<KernelNotReady>()('KernelNotReady', { message: Schema.String, hint: Schema.String }) {}

export interface KernelHandleShape {
  /** The kernel, or `KernelNotReady` while `makeKernel` still builds generation 1. */
  readonly current: Effect.Effect<KernelShape, KernelNotReady>
  /** Waits until the setup's generation is live. Use only from a fiber the setup forks, not the setup itself. */
  readonly ready: Effect.Effect<KernelShape>
}

/**
 * Provided to every plugin setup, so a plugin that reacts to outside events (a server notification, a file watcher) can
 * reach the kernel from the fibers it forks, e.g. to `refresh` after its operations changed. Contributions get `Kernel`
 * at call time instead.
 */
export const KernelHandle = Context.Reference<KernelHandleShape>('notrecode/KernelHandle', {
  defaultValue: () => ({
    current: Effect.fail(
      new KernelNotReady({
        message: 'no kernel: KernelHandle is provided to plugin setups by makeKernel',
        hint: 'Read KernelHandle inside a plugin setup (or a fiber it forks), not outside makeKernel.',
      }),
    ),
    ready: Effect.never,
  }),
})

export const invoke = <I, O, E>(
  operation: OperationDef<I, O, E, UnaryKind>,
  input: NoInfer<I>,
  options?: InvokeOptions,
): Effect.Effect<O, E | InvokeError, Kernel> => Effect.flatMap(Effect.service(Kernel), kernel => kernel.invoke(operation, input, options))
