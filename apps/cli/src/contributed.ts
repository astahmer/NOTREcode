import { Effect, Option, Schema } from 'effect'
import { Command } from 'effect/cli'
import { missingPackageOf } from '@notrecode/runtime-contracts/not-installed'
import { contributedRoots } from './contributed-index.ts'
import { contributedIndex } from './contributed.gen.ts'
import type { parserFor } from './contributed-parser.ts'
import { commandGroupAlias, describeCommand } from './command-table.ts'
import { cliErrors, type CliFailure } from './errors.ts'
import { type Generated, generatedCommands } from './exposed/commands.ts'
import type { OffPlugin } from './off-plugin.ts'
import { type RemoteTarget, remoteFlags, targetOf } from './remote-flags.ts'
import type { CliRequirements } from './runtime.ts'

type Declaration = (typeof contributedIndex)[number]
type Parser = ReturnType<typeof parserFor>
type CliCommand = Command.Command<string, never, unknown, CliFailure, CliRequirements>

/** What effect/cli parsed for one command: the module decodes its own Schema from these, so the CLI carries no unknown. */
export interface ContributedValues {
  readonly args: Readonly<Record<string, Schema.Json | undefined>>
  readonly flags: Readonly<Record<string, Schema.Json | undefined>>
}

/**
 * A plugin one of whose own commands switches it on (`notre budgets set` enables budgets before it writes) answers for
 * itself while it is off: its commands say what is missing in its own words and name that command.
 */
const answersWhileOff = (plugin: string) => contributedIndex.some(each => each.plugin === plugin && each.operations.includes('plugins.enable'))

/**
 * Whether this installation has the command's plugin off, read from the config files and this build's declarations
 * before anything boots: the runtime would boot only to find that no operation of the plugin is served, so the command's
 * own module answers with nothing booted (`runWhileOff`). A command another server answers (`--remote`, a server-bound
 * row) is that server's.
 */
const offPlugin = Effect.fn('cli plugin off check')(function* (entry: Declaration, route: string) {
  if (answersWhileOff(entry.plugin)) return undefined
  const { pluginState } = yield* Effect.promise(() => import('./exposed/plugin-state.ts'))
  const state = yield* pluginState(entry.plugin)

  if (state !== 'disabled' && state !== 'builtin-off' && state !== 'solo-off') return undefined
  const off = { id: entry.plugin, command: `notre ${route.split(' ')[0] ?? route}`, state } satisfies OffPlugin
  if (entry.whenOff === undefined) return off
  // A command that declares its own refusal while off answers with the plugin's words, not the guard's generic line.
  const { locate } = yield* Effect.promise(() => import('./exposed/plugin-state.ts'))
  const where = yield* Effect.option(locate)
  if (Option.isNone(where)) return off

  return {
    ...off,
    whenOff: {
      message: entry.whenOff.message.replaceAll('{home}', where.value.home),
      hint: entry.whenOff.hint.replaceAll('{home}', where.value.home),
    },
  } satisfies OffPlugin
})

const invoke = Effect.fn('cli invoke')(function* (options: {
  readonly entry: Declaration
  readonly parser: Parser
  readonly values: Parameters<Parser['input']>[0]
  readonly target: RemoteTarget
  /** Its work is the named server's alone, so the command boots here and every call it makes goes through `Server`. */
  readonly serverBound?: boolean
}) {
  const route = options.entry.path.join(' ')
  const usage = `notre ${route}`
  const off = options.target._tag === 'Local' && options.serverBound !== true ? yield* offPlugin(options.entry, route) : undefined
  const input = yield* options.parser.input(options.values, usage)
  const loaders = yield* Effect.promise(() => import('./contributed-loaders.gen.ts'))
  const load = loaders.contributedLoaders.get(route)
  if (load === undefined) return yield* cliErrors.failure(`no plugin module for ${usage}`, 'Rebuild the CLI with `node --run regen`.', 'not_found')
  const command = yield* Effect.tryPromise({
    try: load,
    catch: error =>
      Option.match(missingPackageOf(error), {
        // A build that does not ship the plugin (a core-only binary, plans/work/cli-core-split.md C1) names it.
        onSome: packageName =>
          cliErrors.failure(
            `the ${options.entry.plugin} plugin is not installed in this build of notre (${packageName} is missing), so ${usage} cannot run`,
            'Install a build that ships it (the release binary with its standard pack, or `node apps/cli/build.ts` in a checkout); `notre plugins list` shows what this one serves.',
            'not_found',
          ),
        onNone: () =>
          cliErrors.failure(
            `could not load the ${options.entry.plugin} command ${usage}: ${error instanceof Error ? error.message : String(error)}`,
            'Reinstall this build of `notre`, then try again.',
          ),
      }),
  })
  const { runContribution, runWhileOff } = yield* Effect.promise(() => import('./contributed-runtime.ts'))
  if (off !== undefined) return yield* runWhileOff({ command, input: { ...input, usage }, off })
  return yield* runContribution({
    command,
    input: { ...input, usage },
    target: options.target,
    serverBound: options.serverBound === true,
    entry: options.entry,
  })
})

const describe = (entry: Declaration) => `${entry.summary}\n\n--json: ${entry.json}`

/**
 * A group a plugin contributes keeps the summary the command table already gives it (`commandGroups`), so `notre --help`
 * reads the same after the hand-written group moved into its plugin; a third-party root falls back to naming the plugin.
 */
const describeGroup = (route: string, plugin: string | undefined) => describeCommand(route) || `Commands contributed by ${plugin ?? 'plugins'}.`

/** One command: a group, a generated leaf, or a contributed leaf (which declares whether it can reach a server). */
const commandAt = (options: { readonly name: string; readonly exact: Declaration | undefined; readonly parser: Parser | undefined }): CliCommand => {
  const { name, exact, parser } = options
  if (exact === undefined || parser === undefined) return Command.make(name)
  const input = { entry: exact, parser }
  const declared = exact.remote
  /** A command that declared itself local keeps its recorded help: no `--remote`, `--remote-url` or `--server`. */
  if (declared !== undefined && 'localOnly' in declared)
    return Command.make(name, { args: parser.args, flags: parser.flags }, values => invoke({ ...input, values, target: { _tag: 'Local' } }))
  /**
   * A server-bound command (`remote.url`) does its work on the running server, so it takes the two flags that name one
   * (`--remote-url`, `--server`) and no `--remote`: that flag places the work a call starts, it never decides where the
   * call runs, and this command has nowhere else to run it. Its target is always remote.
   */
  if (declared !== undefined)
    return Command.make(name, { args: parser.args, flags: parser.flags, remoteUrl: remoteFlags.remoteUrl, server: remoteFlags.server }, values =>
      invoke({
        ...input,
        values,
        serverBound: true,
        target: { _tag: 'Remote', url: Option.getOrUndefined(values.remoteUrl), server: Option.getOrUndefined(values.server) },
      }),
    )
  return Command.make(name, { args: parser.args, flags: parser.flags, ...remoteFlags }, values => invoke({ ...input, values, target: targetOf(values) }))
}

const buildAt = (options: {
  readonly entries: ReadonlyArray<Declaration>
  readonly prefix: ReadonlyArray<string>
  readonly generated: Generated
  readonly parsers: ReadonlyMap<string, Parser>
}): ReadonlyArray<CliCommand> => {
  const children = new Map<string, Array<Declaration>>()
  for (const entry of options.entries) {
    const child = entry.path[options.prefix.length]
    if (child === undefined) continue
    const group = children.get(child) ?? []
    group.push(entry)
    children.set(child, group)
  }
  return [...children].map(([name, entries]): CliCommand => {
    const prefix = [...options.prefix, name]
    const route = prefix.join(' ')
    const exact = entries.find(entry => entry.path.length === prefix.length)
    const built = commandAt({ name, exact, parser: options.parsers.get(route) })
    // The letter this word answers to: the plugin declared it on the row, or the group declared it in the command table.
    const alias = exact?.alias ?? commandGroupAlias(route)
    const command = alias === undefined ? built : Command.withAlias(built, alias)
    const subcommands = buildAt({ ...options, entries, prefix })
    return command.pipe(
      Command.withDescription(exact === undefined ? describeGroup(route, entries[0]?.plugin) : describe(exact)),
      Command.withShortDescription(exact === undefined ? describeGroup(route, entries[0]?.plugin) : exact.summary),
      generatedCommands.withGenerated(options.generated, route, subcommands),
    )
  })
}

/**
 * The rows a plugin contributes under a hand-written group's own path (`notre plugins discover`), as subcommands that group
 * merges beside its own. A name the group already holds wins: the group's own command stands.
 */
const contributedChildren = (options: { readonly path: string; readonly generated: Generated; readonly parsers: ReadonlyMap<string, Parser> }) => {
  const prefix = options.path.split(' ')
  const under = contributedIndex.filter(entry => entry.path.length > prefix.length && prefix.every((word, index) => entry.path[index] === word))
  return buildAt({ entries: under, prefix, generated: options.generated, parsers: options.parsers })
}

/** What `contributedTree.build` and a group's merge read: the static argument/flag syntax of the rows they place. */
export type ContributedParsers = ReadonlyMap<string, Parser>

/** Skeletons drive root help and name completion. Only the selected group needs its static argument/flag syntax. */
export const contributedTree = {
  /**
   * The contributed roots as effect/cli commands. `owned` names the top-level words the hand-written tree builds itself:
   * their rows are not a root of their own (`children` merges them), or `notre plugins` would be declared twice.
   */
  build: (generated: Generated, root?: string, parsers: ContributedParsers = new Map(), owned: ReadonlySet<string> = new Set()) => {
    const entries = contributedIndex.filter(entry => !owned.has(entry.path[0] ?? '') && (root === undefined || entry.path[0] === root))
    return buildAt({ entries, prefix: [], generated, parsers })
  },
  children: contributedChildren,
  parsers: (word: string | undefined) => {
    if (word === undefined || !contributedRoots.includes(word)) return Effect.succeed(new Map<string, Parser>())
    return Effect.gen(function* () {
      const { contributedSyntax } = yield* Effect.promise(() => import('./contributed-syntax.gen.ts'))
      const { parserFor } = yield* Effect.promise(() => import('./contributed-parser.ts'))

      return new Map(
        [...contributedSyntax].filter(([route]) => route === word || route.startsWith(`${word} `)).map(([route, syntax]) => [route, parserFor(syntax)]),
      )
    })
  },
}
