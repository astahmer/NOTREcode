import { Argument, Command, CommandSpec, Flag } from 'effect/cli'
import { Effect, Option, Schema } from 'effect'
import { commandGroupAlias, commandGroups } from '../command-table.ts'
import { cliErrors, type CliFailure } from '../errors.ts'
import { remoteFlags, targetOf } from '../remote-flags.ts'
import type { CliRequirements } from '../runtime.ts'
import type { SharedRuntimeShape } from '../shared-runtime.ts'
import { jsonShape, summaryOf } from './description.ts'
import type { GeneratedCommand } from './plan.ts'
import type { FieldSpec } from '@notrecode/runtime-contracts/schema-fields'

/** The generated commands one `notre` invocation parses with (empty: only the hand-written tree). */
export interface Generated {
  readonly commands: ReadonlyArray<GeneratedCommand>
  /**
   * The runtime a boot left open to write a stale manifest, when this invocation booted one: `runCli` provides it as
   * `SharedRuntime`, so the command it was read for runs on that kernel instead of booting a second one. Absent for a
   * read that booted nothing (help, completion) and for `generatedFor.current`, whose callers close the boot at once.
   */
  readonly runtime?: SharedRuntimeShape | undefined
}

const noGenerated: Generated = { commands: [] }

/** Help lists generated commands under their own heading, so a reader sees which commands came from exposure. */
const generatedHeading = 'GENERATED (exposed operations)'

/**
 * What a generated flag carries when it is present: a JSON value (a scalar or a choice's literal), or the whole list a
 * repeated field collects. `undefined` is the flag the caller left out.
 */
type FlagValue = Schema.Json | ReadonlyArray<Schema.Json>

const scalarFlag = (field: FieldSpec): Flag.Flag<Schema.Json> => {
  switch (field.type) {
    case 'integer':
      return Flag.map(Flag.Int(field.flag), (value): number => value)
    case 'number':
      return Flag.map(Flag.Finite(field.flag), (value): number => value)
    case 'boolean':
      return Flag.map(Flag.Boolean(field.flag), (value): boolean => value)
    case 'choice': {
      const [first, ...rest] = field.choices
      return first === undefined ? Flag.String(field.flag) : Flag.map(Flag.Literals(field.flag, [first, ...rest]), (value): string => value)
    }
    case 'string':
    case 'json':
      return Flag.String(field.flag)
  }
}

/** Every flag is optional on the command line: `--input` may carry the value; the handler checks what is required. */
export const flagOf = (field: FieldSpec, aliases: ReadonlyArray<string>, allowMissing = true): Flag.Flag<FlagValue | undefined> => {
  const described = (flag: Flag.Flag<FlagValue | undefined>) =>
    aliases.reduce(
      (named, alias) => Flag.withAlias(named, alias),
      Flag.withDescription(flag, `${field.required ? '(required) ' : ''}${field.description}`.trim()),
    )
  if (field.repeated)
    return described(
      Flag.map(Flag.atLeast(scalarFlag(field), field.required && !allowMissing ? 1 : 0), (values): ReadonlyArray<Schema.Json> | undefined =>
        values.length === 0 ? undefined : values,
      ),
    )
  if (field.required && !allowMissing) return described(scalarFlag(field))
  return described(Flag.map(Flag.optional(scalarFlag(field)), (value): FlagValue | undefined => Option.getOrUndefined(value)))
}

const fieldKey = (index: number) => `field${index}`

const argumentKey = (index: number) => `argument${index}`

interface LeafValues {
  readonly fields: Readonly<Record<string, FlagValue | undefined>>
  /** Positional values by `argumentKey`: a string, an array (variadic) or nothing. */
  readonly arguments: Readonly<Record<string, Option.Option<string> | ReadonlyArray<string>>>
  readonly input: Option.Option<string>
  readonly yes: boolean
  /** Absent on a command whose exposure declares no `brief` render. */
  readonly brief?: boolean
  readonly remote: boolean
  readonly remoteUrl: Option.Option<string>
  readonly server: Option.Option<string>
}

const argumentValue = (value: Option.Option<string> | ReadonlyArray<string> | undefined): string | ReadonlyArray<string> | undefined => {
  if (value === undefined) return undefined
  if (Option.isOption(value)) return Option.getOrUndefined(value)
  return value.length === 0 ? undefined : value
}

/** The call itself loads on demand: building the command tree for `--help` never imports the runtime. */
const handle =
  (command: GeneratedCommand) =>
  (values: LeafValues): Effect.Effect<void, CliFailure, CliRequirements> =>
    Effect.flatMap(
      Effect.promise(() => import('./call.ts')),
      module =>
        module.callGenerated({
          command,
          values: command.fields.map((_, index) => values.fields[fieldKey(index)]),
          positionals: command.positionals.map((_, index) => argumentValue(values.arguments[argumentKey(index)])),
          input: Option.getOrUndefined(values.input),
          yes: values.yes,
          brief: values.brief === true,
          target: targetOf(values),
        }),
    ).pipe(Effect.mapError(cliErrors.renderError))

const argumentOf = (positional: GeneratedCommand['positionals'][number]) => {
  const fallback = positional.env === undefined ? '' : ` (default: $${positional.env})`
  const described = `${positional.field.description} Same as --${positional.field.flag}${fallback}.`.trim()
  return positional.variadic
    ? Argument.variadic(Argument.String(positional.field.flag)).pipe(Argument.withDescription(described))
    : Argument.optional(Argument.String(positional.field.flag)).pipe(Argument.withDescription(described))
}

const leaf = (command: GeneratedCommand, name: string = command.path.at(-1) ?? command.exposed.operation) => {
  const operationId = command.exposed.operation
  // An explicitly named field may claim --input (`tools call` takes the called tool's input there).
  const wholeInput = command.fields.some(field => field.flag === 'input') ? 'input-object' : 'input'
  const config = {
    input: Flag.optional(Flag.String(wholeInput)).pipe(Flag.withDescription('The whole input as one JSON object, or - for stdin; flags set on top of it win.')),
    // Accepted everywhere so scripts can pass it uniformly; listed only where it confirms something.
    yes: command.destructive
      ? Flag.Boolean('yes').pipe(Flag.withDefault(false), Flag.withDescription('Confirm without asking (required when nobody can be asked: a pipe, --json).'))
      : Flag.Boolean('yes').pipe(Flag.withDefault(false), Flag.withHidden),
    ...(command.exposed.brief === undefined
      ? {}
      : {
          brief: Flag.Boolean('brief').pipe(
            Flag.withDefault(false),
            Flag.withDescription('One line per row instead of the full rendering; --json still prints the output.'),
          ),
        }),
    ...remoteFlags,
    // Records, not arrays: effect/cli collects flags and arguments from a config's object fields.
    fields: Object.fromEntries(command.fields.map((field, index) => [fieldKey(index), flagOf(field, command.flagAliases[field.flag] ?? [])])),
    arguments: Object.fromEntries(command.positionals.map((positional, index) => [argumentKey(index), argumentOf(positional)])),
  }
  const kindLine = command.exposed.readOnly ? 'read-only' : command.destructive ? 'destructive: asks first, or pass --yes' : 'changes state'
  const description = `${command.exposed.description}\n\nCalls ${operationId} (${kindLine}).\n\n--json: ${jsonShape(operationId)}`
  const made = Command.make(name, config, handle(command)).pipe(Command.withDescription(description), Command.withShortDescription(summaryOf(command)))
  // Only the node spelled with the command's own word takes the alias: a second placement of the same command (a legacy
  // `cli.aliases` path, unlisted) is a different word at that level, and two nodes claiming `l` is a parser error.
  const own = name === (command.path.at(-1) ?? '')
  return command.alias === undefined || !own ? made : Command.withAlias(made, command.alias)
}

/** Any generated command: its own input is private to it, so the tree only needs its errors and requirements. */
type GeneratedCli = Command.Command<string, never, unknown, CliFailure, CliRequirements>

const startsWith = (path: ReadonlyArray<string>, prefix: ReadonlyArray<string>) => prefix.every((segment, index) => path[index] === segment)

/** Where a command is reachable: its path, and each alias path (unlisted in help and completion). */
interface Placement {
  readonly path: ReadonlyArray<string>
  readonly command: GeneratedCommand
  readonly alias: boolean
}

const placements = (generated: Generated): ReadonlyArray<Placement> =>
  generated.commands.flatMap(command => [{ path: command.path, command, alias: false }, ...command.aliases.map(path => ({ path, command, alias: true }))])

/**
 * The generated commands directly under `path`, except names in `taken` (hand-written ones win). A name that is both
 * an operation and a prefix of longer ones (`mcp.servers` and `mcp.servers.list`) is one command with subcommands.
 */
const childrenAt = (generated: Generated, path: ReadonlyArray<string>, taken: ReadonlySet<string>): ReadonlyArray<GeneratedCli> =>
  placedAt(placements(generated), path, taken)

const placedAt = (all: ReadonlyArray<Placement>, path: ReadonlyArray<string>, taken: ReadonlySet<string>, only?: string): ReadonlyArray<GeneratedCli> => {
  const below = all.filter(each => each.path.length > path.length && startsWith(each.path, path))
  const names = [...new Set(below.map(each => each.path[path.length] ?? ''))].filter(name => !taken.has(name) && (only === undefined || name === only)).sort()
  return names.map((name): GeneratedCli => {
    const here = [...path, name]
    const exact = below.find(each => each.path.length === here.length && startsWith(each.path, here))
    const deeper = placedAt(below, here, new Set())
    if (exact !== undefined) {
      const made = leaf(exact.command, name)
      const command = deeper.length === 0 ? made : Command.withSubcommands(made, deeper)
      return exact.alias ? Command.unlisted(command) : command
    }
    // A verb that declares itself its group's default IS the bare word, with its own flags and arguments
    // (`notre inbox --status all`); the verbs below the word stay its subcommands, so `notre inbox --help` lists them.
    const declared = below.find(each => !each.alias && each.path.length === here.length + 1 && startsWith(each.path, here) && each.command.default)?.command
    // Without one, a group with a `list` verb runs it when called bare: `notre backlog` is `notre backlog list` with no flags.
    const list =
      declared === undefined
        ? below.find(each => !each.alias && each.path.length === here.length + 1 && startsWith(each.path, [...here, 'list']))?.command
        : undefined
    const group =
      declared !== undefined
        ? leaf(declared, name)
        : list === undefined
          ? Command.make(name).pipe(Command.withDescription(groupDescription(here)))
          : Command.make(name, {}, () =>
              handle(list)({ fields: {}, arguments: {}, input: Option.none(), yes: false, remote: false, remoteUrl: Option.none(), server: Option.none() }),
            ).pipe(Command.withDescription(groupDescription(here)))
    const built = deeper.length === 0 ? group : Command.withSubcommands(group, deeper)
    // The letter the group answers to: declared beside its summary (`threads` → `t`), or claimed by the exposure of its
    // default command (`inbox.list` declares `i`, so `notre i` is `notre inbox` — the read the bare word already runs).
    const claimed = below.flatMap(each => each.command.declared).find(claim => claim.at.join(' ') === here.join(' '))?.letter
    const letter = claimed ?? commandGroupAlias(here.join(' '))
    const made = letter === undefined ? built : Command.withAlias(built, letter)
    // A group only aliases lead to (`notre ps`-style shorthands under a new word) stays out of help too.
    return below.every(each => each.alias) ? Command.unlisted(made) : made
  })
}

const groupDescription = (path: ReadonlyArray<string>) =>
  commandGroups[path.join(' ')] ?? `Exposed operations under ${path.join('.')}.* (each one a command generated from its input schema).`

/**
 * `Command.withSubcommands` for a hand-written group: its own subcommands, then the ones a plugin contributes under the
 * same path (`more`: `notre plugins discover`), then the generated ones that no other subcommand already names. effect/cli
 * keeps only the last subcommand list, so this is the one call a group makes.
 */
const withGenerated =
  <const Subcommands extends ReadonlyArray<Command.Command.Any>>(
    generated: Generated,
    path: string,
    subcommands: Subcommands,
    more: ReadonlyArray<GeneratedCli> = [],
  ) =>
  <Name extends string, Input, ContextInput, E, R>(self: Command.Command<Name, Input, ContextInput, E, R>) => {
    const declared = more.filter(other => !subcommands.some(sub => sub.name === other.name))
    const extra = childrenAt(generated, path.split(' '), new Set([...subcommands, ...declared].map(sub => sub.name)))
    const groups = [...declared, ...(extra.length === 0 ? [] : [{ group: generatedHeading, commands: extra }])]
    return Command.withSubcommands(self, [...subcommands, ...groups])
  }

/**
 * A hand-written leaf with generated commands under its name gets them as subcommands, unless it takes a
 * positional argument: `notre wake <thread> …` cannot also be `notre wake <verb>`, so those stay reachable as `notre tool <id>`.
 */
const attachGenerated = <Name extends string, Input, ContextInput, E, R>(generated: Generated, command: Command.Command<Name, Input, ContextInput, E, R>) => {
  const spec = Option.getOrUndefined(CommandSpec.resolve(command, [command.name]))
  const extra = spec === undefined || spec.arguments.length > 0 || spec.subcommands.length > 0 ? [] : childrenAt(generated, [command.name], new Set())
  // effect/cli keeps only the last subcommand list: a command that has one, or no generated verbs, stays as it is.
  if (extra.length === 0) return command
  return Command.withSubcommands(command, [{ group: generatedHeading, commands: extra }])
}

/** Top-level groups only generated commands live in (`notre agent delegate`, `notre events recent`); `only`: just that one. */
const topLevelGenerated = (generated: Generated, taken: ReadonlySet<string>, only?: string) => placedAt(placements(generated), [], taken, only)

/** Builds the effect/cli commands for the generated table and merges them into the hand-written tree. */
export const generatedCommands = {
  none: noGenerated,
  heading: generatedHeading,
  withGenerated,
  attach: attachGenerated,
  topLevel: topLevelGenerated,
}
