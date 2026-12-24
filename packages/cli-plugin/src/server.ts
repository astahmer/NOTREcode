import type { OperationDef, UnaryKind } from '@notrecode/kernel/operation'
import { Context, type Effect, type Option, type Redacted } from 'effect'
import type { CliFailure } from './errors.ts'

/** Where a server call goes: this installation's own `notre serve`, or the address the CLI's server flags named. */
export interface ServerTarget {
  /** A `notre serve` address when it is not `server.host:server.port`: `--remote-url` (for example after `notre serve --port 0`). */
  readonly url?: string | undefined
  /** A server `notre servers add` paired, from `--server`: its address and its own token, never this installation's first one. */
  readonly server?: string | undefined
}

/**
 * The installation's running `notre serve`, for a command whose work is not this process's to do: `notre fleet enroll` issues
 * a token on the coordinator the server hosts, so it runs the call there, once, on the installation that holds it.
 *
 * A command reaches for it after declaring `remote.url` in its manifest. The CLI then gives that command the same
 * `--remote-url` and `--server` every other command that reaches a server takes, and offers it no `--remote`: the work is
 * the running server's, not something a local kernel could answer. The address those flags named is the default target,
 * so `invoke(operation, input)` is the call a command makes; it declares no address flag of its own.
 */
export interface ServerShape {
  readonly invoke: <I, O, E>(operation: OperationDef<I, O, E, UnaryKind>, input: I, target?: ServerTarget) => Effect.Effect<O, CliFailure>
}

export class Server extends Context.Service<Server, ServerShape>()('notrecode/cli/Server') {}

/** The address of this home's running `notre serve` and the owner token that reaches it. The token never reaches an output. */
export interface ServeConnection {
  readonly url: string
  readonly token: Redacted.Redacted<string>
  /**
   * `true`: the token speaks for the installation owner at a bind that grants the owner every operation, so work this
   * process would do itself (a turn) is served there too. Otherwise `server.expose` limits the token like any other
   * caller's, and a command that hands it work could be refused what it runs fine here.
   */
  readonly owner?: boolean
  /**
   * `true`: the serve runs the recovery boot (`notre serve --safe`), core plugins only with no profile, project config or
   * plugin files, so a turn this process would run with all of them has no business there.
   */
  readonly safe?: boolean
  /**
   * Why a turn handed there would run under other settings than this process boots with, or `undefined` when it would
   * not: the serve reads its own folder's `.notrecode/` and approval mode, never the folder a thread names. Lazy, so
   * only a command about to hand work over pays for the `runtime.info` call and the second config read.
   */
  readonly differs?: Effect.Effect<string | undefined>
}

/**
 * This home's running `notre serve`, as a command sees it before anything boots: a command whose work belongs to that
 * server (`notre mcp serve` forwarding to it) asks here and boots nothing of its own when one answers. `None` when no
 * serve recorded an address that still answers, or when its token sits in a store only a booted runtime reaches. A busy
 * serve is waited for (`server.busyWaitMs`) and fails with code `timeout` when it stays silent; what answers without the
 * proof that it is this home's serve fails with `server_unproven`. A command passes either on and never boots beside it.
 */
export class LiveServe extends Context.Service<
  LiveServe,
  {
    readonly connection: Effect.Effect<Option.Option<ServeConnection>, CliFailure>
    /**
     * Whether a live `notre serve` holds this home's lock, answering or not: a serve restarting hands its lock over
     * before the new one answers, and a command that would boot a kernel beside it must wait for it instead.
     */
    readonly held: Effect.Effect<boolean>
  }
>()('notrecode/cli/LiveServe') {}
