import { Context, Effect, type Option, Redacted } from 'effect'
import type { Invocation, Participant } from '@notrecode/kernel/invocation'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { type CliFailure, failure } from './errors.ts'
import type { Output } from './output.ts'
import type { PlatformServices } from './platform.ts'

/**
 * The running CLI's own capabilities a contributed command cannot reach through an operation: booting this
 * installation's runtime, reading its shared-server settings and slots, opening the setup page or asking for the token of
 * one server. The CLI provides it to every contributed command, in `prepare` and in `run`, including `boot: 'none'`
 * commands; a command run outside `notre` reads {@link cliHost} and gets a failure naming the next step.
 *
 * Credentials stay scoped to one server: no member returns the installation's token list or a general secret resolver,
 * because a third-party plugin's command reads this same API.
 */
export interface CliHostRuntime {
  readonly kernel: KernelShape
  readonly participant: Participant
  readonly project: string
  readonly invocation: () => Invocation
}

/** One shared server a terminal can attach to, with only that server's token. */
export interface CliHostServer {
  /** The daemon's own address, without a query: the client appends the project it wants (`?project=<path>`). */
  readonly url: string
  readonly token: Redacted.Redacted<string>
  /** For the transport client, which asks it before each reconnect: the token, once the address proved again that it holds it. */
  readonly provenToken: Effect.Effect<Option.Option<string>>
  readonly build: string
}

/**
 * One server a command may send a credential to: this machine's own, or a server `notre servers add` paired. It is read
 * through {@link CliHostShape.serverAddress}, so nothing imports it by name.
 */
interface CliHostAddress {
  /** The address as this installation knows it: the pairing's stored URL, or the one the command named for its own server. */
  readonly url: string
  /** The name `--server` answers to when a pairing holds this address; `undefined` for this machine's own server. */
  readonly paired: string | undefined
}

/** One shared-server slot this home's daemons left on disk: the newest start is the one `notre logs` reads. */
export interface CliHostSlot {
  readonly directory: string
  readonly log: string
  readonly build: string
  readonly pid: number
  readonly startedAt: number
}

/** `off`: this terminal stays in-process; `attach`: only join a daemon that runs; `auto`: start one when none does. */
export type CliHostSharedServerMode = 'off' | 'attach' | 'auto'

export interface CliHostShape {
  /** The installation home, resolved without booting: `NOTRECODE_HOME`, else `$HOME/.notrecode`; absent when neither is set. */
  readonly home: Effect.Effect<string | undefined>
  /**
   * Runs `use` inside this installation's full CLI runtime, with the installation's own plugin loading, and holds that
   * runtime until the effect ends: every command that boots a runtime through this seam is long-lived (the TUI and the
   * in-process boot it keeps behind its first frame). Only the kernel, the caller identity, the project and the
   * invocation factory cross the seam; credentials and configuration stay in the CLI.
   */
  readonly withRuntime: <A, E>(use: (runtime: CliHostRuntime) => Effect.Effect<A, E, PlatformServices | Output>) => Effect.Effect<A, E | CliFailure>
  /**
   * The server one address names, when this installation may send it a credential: this machine's own (a loopback host on
   * the port its `notre serve` serves) or one `notre servers add` paired, compared through the pairing store's own address
   * rule. Any other address — a look-alike host, another port, another scheme, a value that is no URL — fails with the
   * one message that pairs it, which is what lets `notre tui --url` refuse before it opens a connection. No credential is
   * sent to, or printed for, an address this does not answer for.
   */
  readonly serverAddress: (options: { readonly url: string }) => Effect.Effect<CliHostAddress, CliFailure>
  /**
   * The token one server authenticates with, for an address {@link serverAddress} answers for: the `--token-env`
   * variable's value when set, else the pairing's own token, else this installation's own first token for its own server.
   * Secret references are resolved on this machine; only that server's token comes back, and it is redacted.
   */
  readonly serverToken: (options: {
    readonly url: string
    readonly tokenEnv: string
    readonly envToken: string | undefined
  }) => Effect.Effect<Redacted.Redacted<string>, CliFailure>
  /**
   * The shared server that may serve a project: a live daemon of this build, one started on demand under `auto`, or
   * `None` when this terminal stays in-process. Only the attached server's token comes back, and it is redacted; the
   * address is the daemon's, so a client adds the project it wants rather than a second `?project=`. A busy daemon is
   * waited for (`server.busyWaitMs`) and fails with code `timeout` when it stays silent.
   */
  readonly sharedServer: (options: {
    readonly project: string
    readonly mode: CliHostSharedServerMode
    readonly env?: Readonly<Record<string, string | undefined>> | undefined
  }) => Effect.Effect<Option.Option<CliHostServer>, CliFailure>
  /** The build id of the shared server answering `server.info` at this address, when one does. */
  readonly daemonBuild: (options: { readonly url: string; readonly token: Redacted.Redacted<string> }) => Effect.Effect<Option.Option<string>, never>
  /** The build key of this build or checkout, which names the shared-server slot it uses. */
  readonly buildKey: Effect.Effect<string, CliFailure>
  /**
   * This installation's shared-server mode: `NOTRECODE_SHARED_SERVER`, else `cli.sharedServer` in config.json, else
   * `auto`. An unreadable value means `auto`.
   */
  readonly sharedServerMode: (options: { readonly env: Readonly<Record<string, string | undefined>> }) => Effect.Effect<CliHostSharedServerMode>
  /** Whether this terminal asks for another boot than the shared daemon runs (`--safe`, a profile, an LKG rollback). */
  readonly asksOtherBoot: Effect.Effect<boolean>
  /** Every shared-server slot this home's daemons left on disk, for a command that reads their logs (`notre logs`). */
  readonly serverSlots: Effect.Effect<ReadonlyArray<CliHostSlot>, CliFailure>
  /**
   * The web UI's own setup page (`<server>/?setup`) in the person's browser, for `notre setup --web`: the one-use login
   * link of this home's running `notre serve`, or that server started here first when none runs. Opening it is the CLI
   * serving itself — the browser, the serve it may start and the page's link are the app's — so a command declares
   * `boot: 'none'` and calls this instead of booting a profile to mint a link.
   */
  readonly openSetupPage: (options: { readonly port: number | undefined }) => Effect.Effect<void, CliFailure>
}

/**
 * The CLI's host, provided by `runContribution` and `runWhileOff`. A test or another host may provide another one;
 * commands read {@link cliHost}, which names the next step when none is provided.
 */
export const CliHost = Context.Reference<CliHostShape | undefined>('notrecode/cli/CliHost', { defaultValue: () => undefined })

/** The CLI host, or the failure a command run outside `notre` gets instead of a crash. */
export const cliHost: Effect.Effect<CliHostShape, CliFailure> = Effect.flatMap(CliHost, found =>
  found === undefined
    ? Effect.fail(
        failure(
          'this command needs the `notre` CLI to run it',
          'Run this command through `notre` (for example `notre <command>`): it reads this installation and its shared server, which only the CLI provides.',
          'operation_failed',
        ),
      )
    : Effect.succeed(found),
)
