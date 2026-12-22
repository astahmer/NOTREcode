import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Console, Effect, FileSystem, Path, Schema, Stdio } from 'effect'
import { PluginImports, type SourceFile } from './imports.ts'
import { PluginWorkspace } from './workspace.ts'

/**
 * A CLI module that imports a plugin's operations belongs in that plugin (A1).
 */
export interface OffendingCommand {
  /** The module, relative to `apps/cli/src`: `commands/runs.ts`, `repl-loop.ts`. */
  readonly command: string
  /** A plugin it imports, through any subpath: `@notrecode/runs`. */
  readonly plugin: string
  readonly split: boolean
}

/** A module of the CLI that is its own wiring, and why a command module may import it without being a plugin's. */
interface CoreModule {
  /** The module, relative to `apps/cli/src`: `runtime.ts`, `commands/lkg.ts`. */
  readonly module: string
  readonly reason: string
}

/**
 * The CLI-core modules: what a command imports when it runs the installation rather than one plugin's operations. This is
 * the whole allowlist, each entry argued. A command that boots the kernel, supervises the served server, provisions the
 * home directory, moves the installation between builds or upgrades it is the CLI's business; a command that only calls
 * one plugin's operations is that plugin's.
 */
const coreModules: ReadonlyArray<CoreModule> = [
  {
    module: 'runtime.ts',
    reason: "the CLI's requirement and layer wiring: a command that boots a plugin's runtime builds the CLI's own context",
  },
  {
    module: 'served.ts',
    reason: 'attaches to the shared served server: the process and its protocol belong to the CLI, not to the plugin it serves',
  },
  { module: 'commands/serve.ts', reason: 'runs the served server for this installation, which is the CLI starting itself' },
  { module: 'commands/serve-install.ts', reason: 'installs the served server as a user service: installation lifecycle, not a plugin capability' },
  { module: 'commands/serve-restart.ts', reason: 'restarts the served server: installation lifecycle, not a plugin capability' },
  { module: 'commands/setup-web.ts', reason: 'opens the setup page of this installation’s own server, starting it when none runs' },
  { module: 'commands/lkg.ts', reason: 'moves the installation between build generations, which no single plugin owns' },
  { module: 'commands/upgrade.ts', reason: 'upgrades the installation itself, which no single plugin owns' },
]

/**
 * The plugin package a specifier names, `@notrecode/runs` for `@notrecode/runs/contracts` or `@notrecode/runs/cli/runs`, or
 * `undefined` for anything else: a package library (`@notrecode/runtime-contracts`) is not a plugin. Any subpath counts,
 * contract or not: a module reaching into a plugin's implementation is the plugin's code even more than one calling its
 * operations.
 */
const pluginOf = (specifier: string, plugins: ReadonlySet<string>): string | undefined => {
  const name = specifier.split('/').slice(0, 2).join('/')
  return plugins.has(name) ? name : undefined
}

/** The plugins one file imports, in first-import order, once each. */
const pluginsOf = (options: { readonly file: SourceFile; readonly plugins: ReadonlySet<string> }): ReadonlyArray<string> => {
  const names: Array<string> = []
  for (const { specifier } of PluginImports.of(options.file)) {
    const plugin = pluginOf(specifier, options.plugins)
    if (plugin !== undefined && !names.includes(plugin)) names.push(plugin)
  }
  return names
}

const offendersIn = (options: { readonly files: ReadonlyArray<SourceFile>; readonly plugins: ReadonlySet<string> }): ReadonlyArray<OffendingCommand> =>
  options.files.flatMap((file): ReadonlyArray<OffendingCommand> => {
    // A core command may import one plugin: moving it would move the installation's own wiring into a plugin.
    if (coreModules.some(core => core.module === file.path)) return []
    const plugins = pluginsOf({ file, plugins: options.plugins })
    return plugins.map(plugin => ({ command: file.path, plugin, split: plugins.length > 1 }))
  })

const describe = (offender: OffendingCommand): string =>
  offender.split
    ? `${offender.command} imports ${offender.plugin} beside another plugin’s: split it so each part moves into its plugin (A1)`
    : `${offender.command} imports ${offender.plugin}: a module outside the CLI core belongs in the plugin (A1)`

const same = (left: OffendingCommand, right: OffendingCommand): boolean => left.command === right.command && left.plugin === right.plugin

/** The offenders the ratchet file does not list: each one is a red until it moves into its plugin. */
const unlisted = (options: {
  readonly found: ReadonlyArray<OffendingCommand>
  readonly ratchet: ReadonlyArray<OffendingCommand>
}): ReadonlyArray<OffendingCommand> => options.found.filter(offender => !options.ratchet.some(row => same(row, offender)))

/** The rows that stopped offending: the file may only shrink, so a row is dropped once its command has moved. */
const stale = (options: {
  readonly found: ReadonlyArray<OffendingCommand>
  readonly ratchet: ReadonlyArray<OffendingCommand>
}): ReadonlyArray<OffendingCommand> => options.ratchet.filter(row => !options.found.some(offender => same(row, offender)))

/** The ratchet file: today's offenders, which may only shrink as A1 moves them into their plugins. */
const Ratchet = Schema.Struct({
  offenders: Schema.Array(
    Schema.Struct({
      command: Schema.String,
      plugin: Schema.String,
      split: Schema.Boolean,
    }),
  ),
})

/**
 * Every module of the CLI, named relative to `apps/cli/src` (`commands/runs.ts`, `repl-loop.ts`), but the generated tables
 * (`*.gen.ts`): a loader table names every plugin by design, and the integrator regenerates it.
 */
const commandSources = Effect.fn('command sources')(function* (
  root: string,
): Effect.fn.Return<ReadonlyArray<SourceFile>, unknown, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const directory = path.join(root, 'apps/cli/src')
  const names = (yield* fs.glob('**/*.ts', { root: directory })).filter(name => !name.endsWith('.gen.ts') && !name.endsWith('.d.ts')).toSorted()
  return yield* Effect.forEach(names, name => Effect.map(fs.readFileString(path.join(directory, name)), text => ({ path: name, text })), {
    concurrency: 'inherit',
  })
})

/** The package name of every plugin of the workspace: what a CLI module may not import outside the core. */
const pluginNames = (root: string) => Effect.map(PluginWorkspace.packages(root), packages => new Set(packages.map(entry => entry.name)))

/**
 * The CLI's command modules and the one-plugin commands among them. Pure where it judges a set of sources the test hands
 * it; `sources` reads the workspace. `node tooling/plugin-boundaries/cli-commands.ts --write` rewrites the ratchet file.
 */
export class CliCommands {
  static readonly core = coreModules
  static readonly sources = commandSources
  static readonly plugins = pluginNames
  static readonly offenders = offendersIn
  static readonly describe = describe
  static readonly unlisted = unlisted
  static readonly stale = stale
  static readonly ratchetFromJson = Schema.fromJsonString(Ratchet)
}

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const args = yield* (yield* Stdio.Stdio).args
  const root = path.resolve(import.meta.dirname, '../..')
  const found = CliCommands.offenders({ files: yield* CliCommands.sources(root), plugins: yield* pluginNames(root) })
  const ratchetPath = path.join(root, 'tooling/plugin-boundaries/cli-commands.json')
  const { offenders: ratchet } = yield* fs.readFileString(ratchetPath).pipe(Effect.flatMap(Schema.decodeUnknownEffect(CliCommands.ratchetFromJson)))
  if (!args.includes('--write')) {
    for (const offender of CliCommands.unlisted({ found, ratchet })) yield* Console.log(`not in the ratchet: ${CliCommands.describe(offender)}`)
    for (const offender of CliCommands.stale({ found, ratchet })) yield* Console.log(`fixed, drop the row: ${offender.command} (${offender.plugin})`)
    if (CliCommands.unlisted({ found, ratchet }).length === 0 && CliCommands.stale({ found, ratchet }).length === 0)
      return yield* Console.log(`cli commands: ${found.length} one-plugin command(s), all in the ratchet.`)
    return
  }
  const rows = [...found].sort((left, right) => left.command.localeCompare(right.command))
  yield* fs.writeFileString(ratchetPath, `${JSON.stringify({ offenders: rows }, null, 2)}\n`)
  yield* Console.log(`Wrote ${rows.length} row(s) to tooling/plugin-boundaries/cli-commands.json.`)
})

if (import.meta.main) program.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain)
