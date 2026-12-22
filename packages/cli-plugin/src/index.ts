import { Effect, type FileSystem, type Path, Schema, type Scope, type Stdio, type Terminal } from 'effect'
import type { ChildProcessSpawner } from 'effect/process'
import type { Plugin } from '@notrecode/kernel/plugin'
import type { Caller } from './caller.ts'
import type { Confirm } from './confirm.ts'
import { failure } from './errors.ts'
import type { Output } from './output.ts'
import type { LiveServe, Server } from './server.ts'

export { Caller, type CallerShape } from './caller.ts'
export { CliHost, type CliHostRuntime, type CliHostServer, type CliHostShape, type CliHostSharedServerMode, type CliHostSlot, cliHost } from './cli-host.ts'
/**
 * The cell primitives a command lays a row out with, measured in the cells a terminal draws rather than in
 * `string.length`: a wide (CJK, emoji) grapheme takes two columns and a combining mark none. A command pads and cuts by
 * these, so a column cannot drift; `./presentation` keeps its own copy for the package that may not import an app.
 */
export { cellWidth, padToWidth, truncateToWidth } from './cell-width.ts'
export { Confirm, type ConfirmOptions } from './confirm.ts'
export { CliFailure, type ErrorCode, errorCodes, failure } from './errors.ts'
export { isoTime } from './format.ts'
export { readInput } from './input.ts'
export { CliInstallation, type CliInstallationShape, installationOf } from './installation.ts'
export { CliKernel, type CliKernelShape, cliKernel } from './kernel.ts'
export { Output, type OutputShape, render, renderElement } from './output.ts'
export { projectPath } from './project.ts'
export { LiveServe, Server, type ServeConnection, type ServerShape, type ServerTarget } from './server.ts'
export { CliSettings, type CliSettingsShape } from './settings.ts'
export { readTerminalLine } from './terminal.ts'
export { CliVersion } from './version.ts'

/**
 * What the CLI entry point provides once (`NodeServices.layer`), beside the command's own services: a command that reads
 * stdin, writes the file it is asked for, opens the user's editor on one or asks a question on the terminal takes these
 * from the context.
 */
type PlatformServices = FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner | Stdio.Stdio | Terminal.Terminal

/**
 * `Scope.Scope` is the command's own lifetime: `prepare` can acquire a directory for a session and have it released when
 * the command returns. Everything else a command reads about the installation comes from an operation (`config.resolve`).
 */
export type CommandServices = Caller | Confirm | Output | Server | PlatformServices | Scope.Scope

/**
 * What a command may use before the profile boots: the platform, the output, its own scope and whether this home's
 * `notre serve` answers. No caller, no kernel — the consent screen, the audit path and the directory a session keeps are
 * all decided here, and the module says what to boot.
 */
export type PrepareServices = LiveServe | Output | PlatformServices | Scope.Scope

/** A command module's flag and argument syntax as JSON Schema, generated into the surface table so `--help` reads it without loading the module. */
export interface CliSyntax {
  readonly args: Schema.Json
  readonly flags: Schema.Json
  /**
   * Argument name (as its Schema field is spelled) → the environment variable that fills it when the caller omits it, so an
   * agent turn's shell reaches its own thread without a flag (`thread` ← `NOTRE_THREAD_ID`). The CLI reads it while parsing,
   * which keeps `notre threads show` refusing a missing thread exactly like a hand-written argument did.
   */
  readonly env?: Readonly<Record<string, string>>
  /**
   * A flag's Schema field name → the short spellings it also answers to (`{ follow: ['f'] }`, so `-f` is `--follow`).
   * The help lists them beside the flag, exactly as a hand-written `Flag.withAlias` does, and the parser accepts them
   * before the module that declares them loads.
   */
  readonly flagAliases?: Readonly<Record<string, ReadonlyArray<string>>>
}

/**
 * A kernel plugin a command boots with it: the CLI provides the profile's services to it, so what its `setup` needs is not
 * part of the contribution's own signature.
 */
export type CliPlugin = Plugin<never>

/** What the CLI parsed for one command, before the module decodes its own Schema from it. */
export interface CliInput {
  readonly args: unknown
  readonly flags: unknown
  readonly usage: string
}

/**
 * What a command needs booted around it, and what its `run` reads back from there. A profile boots once, so everything
 * that must happen while no kernel exists yet — asking for consent, creating the object a contributed plugin guards,
 * pointing the boot at a throwaway home — happens in `prepare`; `run` then drives what it returned inside that runtime.
 */
export interface CliPreparation<P> {
  /** Kernel plugins this command contributes to the profile it boots (a session guard, a delivery queue). */
  readonly plugins?: ReadonlyArray<CliPlugin>
  /**
   * How the profile loads plugin files; omitted keeps the CLI's own one-shot rule. `'config'` keeps the installation's own
   * `plugins.load` (default `watch`), which a long-running command that serves a program on its stdin/stdout needs: its
   * turns must see the plugin files the rest of the installation runs.
   */
  readonly pluginLoad?: 'watch' | 'once' | 'off' | 'config'
  /**
   * `'none'`: this command boots no profile at all — a worker daemon that dials out and owns its own process needs no
   * kernel, storage or server of its own. `run` then works with the CLI's own services, and reaching the kernel through
   * `Caller` fails: a command that declares this never calls an operation.
   */
  readonly boot?: 'none'
  /** `false`: boot without run recovery, so a command that only watches a run (`notre chat --follow`) never takes it over. */
  readonly recoverRuns?: false
  /** Variables the boot reads ahead of the environment (`NOTRECODE_HOME` for a throwaway installation). */
  readonly environment?: Readonly<Record<string, string>>
  /** Handed back to `run`: the session the plugins guard, the queue they fill. */
  readonly value: P
  /**
   * This home's live `notre serve` (from `LiveServe`) to run the command's calls on, when the user named no server: work
   * a one-shot process would start and then take down with it (a turn) is the serve's to keep. The CLI boots no kernel
   * here, and `run` gets `value` from this entry instead. A command the user pointed at a server with `--remote`,
   * `--remote-url` or `--server` goes there as before and gets the outer `value`, so `run` can tell the two apart.
   */
  readonly handOff?: { readonly url: string; readonly value: P }
}

export interface CliCommand {
  readonly syntax: () => CliSyntax
  /**
   * Runs before the profile boots, in the CLI's own process, and lives as long as the command does: a resource it acquires
   * from the scope (a temporary installation) is released when `run` returns, whether it succeeded or not.
   */
  readonly prepare?: (input: CliInput) => Effect.Effect<CliPreparation<unknown>, unknown, PrepareServices>
  readonly run: (input: CliInput & { readonly prepared: unknown }) => Effect.Effect<void, unknown, CommandServices>
}

const documentOf = (schema: Schema.Top): Schema.Json => {
  const document = Schema.toJsonSchemaDocument(schema)
  return Schema.decodeUnknownSync(Schema.Json)({ ...document.schema, $defs: document.definitions })
}

/** Declare arguments, flags and a handler. The CLI supplies services and validates parsed values before the handler runs. */
export const defineCliCommand = <A extends Schema.Struct.Fields, F extends Schema.Struct.Fields, P = undefined>(options: {
  readonly args: Schema.Struct<A> & Schema.Decoder<Schema.Struct<A>['Type']>
  readonly flags: Schema.Struct<F> & Schema.Decoder<Schema.Struct<F>['Type']>
  /** An argument's Schema field name → the environment variable the CLI reads when the caller omits it. */
  readonly env?: Readonly<Record<string, string>>
  /** A flag's Schema field name → the letter or word it also answers to (`{ follow: ['f'] }` makes `-f` mean `--follow`). */
  readonly flagAliases?: Readonly<Record<string, ReadonlyArray<string>>>
  /** What the profile this command boots must hold, computed before it boots; `run` gets `value` back as `prepared`. */
  readonly prepare?: (input: {
    readonly args: Schema.Struct<A>['Type']
    readonly flags: Schema.Struct<F>['Type']
  }) => Effect.Effect<CliPreparation<P>, unknown, PrepareServices>
  readonly run: (input: {
    readonly args: Schema.Struct<A>['Type']
    readonly flags: Schema.Struct<F>['Type']
    readonly prepared: P
  }) => Effect.Effect<void, unknown, CommandServices>
}): CliCommand => {
  /** Parsed once per hook, so a value the CLI did not type reaches the module only after its Schema accepted it. */
  const decoded = (input: CliInput) =>
    Effect.gen(function* () {
      const args = yield* Schema.decodeUnknownEffect(options.args)(input.args)
      const flags = yield* Schema.decodeUnknownEffect(options.flags)(input.flags)

      return { args, flags }
    }).pipe(
      Effect.catchTag('SchemaError', error =>
        Effect.fail(failure(error.message, `Run \`${input.usage} --help\` for its arguments and flags.`, 'invalid_value')),
      ),
    )
  const prepare = options.prepare
  const syntax = () => ({
    args: documentOf(options.args),
    flags: documentOf(options.flags),
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.flagAliases === undefined ? {} : { flagAliases: options.flagAliases }),
  })
  const run: CliCommand['run'] = input => {
    // SAFETY: `prepared` is what this command's own `prepare` returned — the dispatcher hands it back untouched, and the
    // only way it reaches a contribution is through `defineCliCommand`, which fixes `P` when it declares the hook.
    const prepared = input.prepared as P
    return Effect.flatMap(decoded(input), ({ args, flags }) => options.run({ args, flags, prepared }))
  }
  if (prepare === undefined) return { syntax, run }
  return {
    syntax,
    run,
    prepare: (input: CliInput) => Effect.flatMap(decoded(input), ({ args, flags }) => prepare({ args, flags })),
  }
}
