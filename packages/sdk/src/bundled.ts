/**
 * `@notrecode/sdk/bundled`: the Promise API in one self-contained Node bundle (`node packages/sdk/build.ts`), Effect
 * included and tree-shaken. Its options take no Effect values (`platform`, `plugins`, `builtins`): the bundle carries its
 * own copy of Effect, so Layers and plugins built against yours would not match it. Effect programs import `@notrecode/sdk`.
 *
 * Every export here is annotated with a type that reads only this file and the generated registry, so oxc's isolated
 * declarations emit `dist/index.d.mts` without the workspace (`build-types.ts`). Each annotation is checked against the
 * implementation it wraps: a drift fails the typecheck here, not in a consumer.
 */
import * as Errors from './errors.ts'
import { connectLocal as connectLocalFromSources } from './local.ts'
import type { OperationRegistry } from './registry.ts'
import { connect as connectFromSources } from './remote.ts'

/** A JSON value, as an operation without a registry entry answers it. */
export type Json = null | boolean | number | string | ReadonlyArray<Json> | { readonly [key: string]: Json }

type InputArgs<I> = {} extends I ? [input?: I] : [input: I]

type RegisteredId = Extract<keyof OperationRegistry, string>

/**
 * The client the bundle returns, by operation id with the generated registry's JSON types. The namespaced surfaces
 * (`client.threads.create`), `chat` and `effect` exist at runtime too; their types need Effect, so they are not declared.
 */
export interface BundledClient {
  readonly channel: 'local' | 'remote'
  readonly call: {
    <K extends RegisteredId>(operationId: K, ...input: InputArgs<OperationRegistry[K]['input']>): Promise<OperationRegistry[K]['output']>
    <K extends string>(operationId: K extends RegisteredId ? never : K, input?: Json): Promise<Json>
  }
  /** A stream or subscription by id; `break` (or `return()`) cancels it on the server. */
  readonly stream: (operationId: string, input?: Json) => AsyncIterable<Json>
  /** Disconnects (remote) or closes the runtime (local: storage, plugins, servers). */
  readonly close: () => Promise<void>
  readonly [Symbol.asyncDispose]: () => Promise<void>
}

/** `connectLocal`'s options without the ones that carry Effect values. */
export interface BundledLocalOptions {
  /** The installation directory (`NOTRECODE_HOME`). Default: `NOTRECODE_HOME`, else `~/.notrecode`. */
  readonly home?: string
  /** The project whose `.notrecode/` is read (once trusted). Default: the current directory; `null` for none. */
  readonly project?: string | null
  /** Configuration variables (`NOTRECODE_SECRET_<ALIAS>`, …) layered over the process environment. */
  readonly env?: Readonly<Record<string, string>>
  /** `server` also binds the transport from `server.*` in the installation config. */
  readonly profile?: 'local' | 'server'
  /** Overrides `server.host` / `server.port` for this process. */
  readonly server?: { readonly host?: string; readonly port?: number }
  /** Hot plugin loading. Default `off`. */
  readonly pluginLoad?: 'watch' | 'once' | 'off'
  /** Built-ins turned on unless the config says otherwise. Default: all four. */
  readonly capabilities?: ReadonlyArray<'models' | 'agent-loop' | 'instructions' | 'memory'>
  /** The `config` built-in as well (`config.*`, `profiles.*`). Default false. */
  readonly config?: boolean
}

/** `connect`'s options: a token from the server's `server.tokens`, and how long to wait for the socket to open. */
export interface BundledConnectOptions {
  readonly token: string
  /** Milliseconds. */
  readonly openTimeout?: number
}

/** Boots notrecode in this process, lazily, and returns the same client `connect` returns for a remote server. */
export const connectLocal = (options: BundledLocalOptions = {}): BundledClient => connectLocalFromSources(options)

/** Connects to a NOTREcode server (`notre serve`); rejects with `Unauthenticated` or `Disconnected`. */
export const connect = (url: string, options: BundledConnectOptions): Promise<BundledClient> => connectFromSources(url, options)

/** What to do about an SDK error, in the user's words. */
export const errorHint: (input: { readonly error: unknown; readonly channel: 'cli' | 'mcp' | 'sdk' }) => string = Errors.errorHint

/** An error an SDK call rejects with: match it with `instanceof` or its `_tag`. */
export interface BundledError<Tag extends string> extends Error {
  readonly _tag: Tag
}

type ErrorClass<Tag extends string> = abstract new (...args: never) => BundledError<Tag>

export const ApprovalRequired: ErrorClass<'ApprovalRequired'> = Errors.ApprovalRequired
export const Disconnected: ErrorClass<'Disconnected'> = Errors.Disconnected
export const InvalidInput: ErrorClass<'InvalidInput'> = Errors.InvalidInput
export const OperationDenied: ErrorClass<'OperationDenied'> = Errors.OperationDenied
export const OperationFailed: ErrorClass<'OperationFailed'> = Errors.OperationFailed
export const PlanDrift: ErrorClass<'PlanDrift'> = Errors.PlanDrift
export const ProtocolError: ErrorClass<'ProtocolError'> = Errors.ProtocolError
export const ResolutionError: ErrorClass<'ResolutionError'> = Errors.ResolutionError
export const Unauthenticated: ErrorClass<'Unauthenticated'> = Errors.Unauthenticated
