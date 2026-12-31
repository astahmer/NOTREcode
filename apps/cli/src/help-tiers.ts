import { type AliasTable, commandAliases } from './command-aliases.ts'
import type { AliasClash } from '@notrecode/runtime-contracts/cli-aliases'
import type { CommandEntry } from './command-table.ts'
import { commandGroups, commandTable, everydayGroups } from './command-table.ts'
import { summaryOf } from './exposed/description.ts'
import { leadingSettings } from './exposed/load.ts'
import type { Generated } from './exposed/commands.ts'
import { byCodeUnit } from './code-unit-order.ts'

/**
 * Tiered help (QA 2026-11-28: `notre --help` listed 136 lines of commands and overwhelmed the person reading it).
 * `notre --help` prints the everyday commands, one copied example per way in, and then names every group; `notre help
 * <group>` and `notre <group> --help` list one group; `notre --help --all` prints the whole tree, which is what an agent or
 * a script wants: the parser's own root document (its flags and its `--json` shape) plus `renderAll`, the paths below a
 * group that the root document cannot show.
 *
 * Which commands are everyday is data, never a list here: a hand-written command says `featured: true` in the command
 * table (or `everydayGroups` for a group), a plugin says it on its manifest row (`PluginCliCommand.featured`) or on the
 * exposure's `cli` block (`CliNaming.featured`). A featured command below a group makes the group everyday
 * (`notre accounts list` → `accounts`), so a plugin marks one entry point rather than a menu.
 */

/** One everyday command: the words a person types, and the one line the help prints beside it. */
interface EverydayCommand {
  readonly name: string
  readonly summary: string
}

export interface HelpTiers {
  readonly everyday: ReadonlyArray<EverydayCommand>
  readonly groups: ReadonlyArray<string>
  /**
   * The one-letter alias of a word (`threads` → `t`), read from the declaration beside that word: printed beside the name
   * (`threads (t)`), so the screen shows the shorthand without a line per alias.
   */
  readonly aliasOf?: ((name: string) => string | undefined) | undefined
  /**
   * Letters two plugins claimed that nobody settled: neither runs them until `cli.aliases` names one operation. Help says
   * which operation and the key that decides it, so the clash is resolved where it was found instead of silently lost.
   */
  readonly clashes?: ReadonlyArray<AliasClash> | undefined
}

/** The root word of a command path: `threads list` → `threads`, `approve` → `approve`. */
const rootOf = (path: string) => path.split(' ')[0] ?? ''

/** Every root word a command answers to, from the declarations alone: the static entries and the generated plan. */
const servedRoots = (options: { readonly entries: ReadonlyArray<CommandEntry>; readonly generated: Generated }): ReadonlySet<string> => {
  const served = new Set<string>()
  for (const entry of options.entries) if (entry.hidden !== true) served.add(rootOf(entry.path))
  for (const command of options.generated.commands) served.add(rootOf(command.path.join(' ')))
  served.delete('')
  return served
}

/**
 * The group words the command table declares that no command answers to: a plugin that is off contributes none of its
 * commands, so its group is a summary with nothing behind it (`traces` while the tracing plugin is disabled, `layout`
 * with no operation behind its summary at all). A summary describes a command; it is no evidence that one exists, so
 * `notre --help` names only the served ones and `runCli` answers these words with the plugin that declares them.
 */
const unservedGroupsOf = (options: {
  readonly entries: ReadonlyArray<CommandEntry>
  readonly groups: Readonly<Record<string, string>>
  readonly generated: Generated
}): ReadonlySet<string> => {
  const served = servedRoots(options)
  return new Set(
    Object.keys(options.groups)
      .map(rootOf)
      .filter(root => root !== '' && !served.has(root)),
  )
}

/** The terminal width the tiered screens read at: help is piped as often as it is read, so this is fixed, not measured. */
const width = 80

/**
 * The first sentence of a summary on one line, cut at `width - indent`: the everyday list is a menu, and `setup`'s
 * summary alone is three sentences of flags.
 */
const brief = (summary: string, indent: number): string => {
  const first = summary.replace(/\s+/gu, ' ').trim()
  const end = first.search(/\.(?:\s|$)/u)
  const sentence = end === -1 ? first : first.slice(0, end + 1)
  const room = Math.max(24, width - indent)
  if (sentence.length <= room) return sentence
  // A whole word rather than half of one: the reader scans the left column, not the cut.
  return `${sentence.slice(0, room - 1).replace(/\s+\S*$/u, '')}…`
}

/** Names laid out in the width, comma-free: a wrapped block a reader scans for a word, not one line per group. */
const wrapNames = (names: ReadonlyArray<string>, indent: number): ReadonlyArray<string> => {
  const lines: Array<string> = []
  let line = ''
  for (const name of names) {
    const next = line === '' ? name : `${line} ${name}`
    if (next.length + indent > width && line !== '') {
      lines.push(`${' '.repeat(indent)}${line}`)
      line = name
      continue
    }
    line = next
  }
  if (line !== '') lines.push(`${' '.repeat(indent)}${line}`)
  return lines
}

/**
 * The tiered view of one command table and one generated plan. `entries`, `groups` and the everyday groups are
 * parameters so a test can pin a small table: the CLI passes its own.
 */
export const tiersOf = (options: {
  readonly entries: ReadonlyArray<CommandEntry>
  readonly groups: Readonly<Record<string, string>>
  readonly everydayGroups: ReadonlyArray<string>
  readonly generated: Generated
  /** The aliases this build declares; a test pins a small table, and `helpTiers.render` passes the declared one. */
  readonly aliases?: AliasTable | undefined
  /** The letters two plugins claimed with no one to settle them (`exposedPlan.aliasClashes`). */
  readonly clashes?: ReadonlyArray<AliasClash> | undefined
}): HelpTiers => {
  const aliases = options.aliases ?? commandAliases.declaredOnly
  /** Root word → the summary its own declaration gave it; the first declaration wins. */
  const declared = new Map<string, string>()
  const declare = (name: string, summary: string) => {
    if (name !== '' && !declared.has(name)) declared.set(name, summary)
  }
  for (const entry of options.entries) if (entry.featured === true) declare(rootOf(entry.path), entry.summary)
  for (const group of options.everydayGroups) declare(group, options.groups[group] ?? '')
  for (const command of options.generated.commands) if (command.exposed.cli?.featured === true) declare(rootOf(command.path.join(' ')), summaryOf(command))

  const everyday = [...declared.entries()]
    // A group's own summary speaks for the group; a featured command's speaks for itself.
    .map(([name, summary]): EverydayCommand => ({ name, summary: options.groups[name] ?? summary }))
    .sort((left, right) => byCodeUnit(left.name, right.name))

  const known = new Set<string>()
  for (const entry of options.entries) if (entry.hidden !== true) known.add(rootOf(entry.path))
  // A group summary names commands: without one, the word is not a group a reader can reach.
  const unserved = unservedGroupsOf(options)
  for (const path of Object.keys(options.groups)) if (!unserved.has(rootOf(path))) known.add(rootOf(path))
  for (const command of options.generated.commands) known.add(rootOf(command.path.join(' ')))
  for (const name of declared.keys()) known.delete(name)
  known.delete('')

  return { everyday, groups: [...known].sort(byCodeUnit), aliasOf: name => aliases.of(name), clashes: options.clashes }
}

/** The two ways out of the tiered screen and how to read one command's own page. */
const tail = [
  '',
  '  notre <path> --help has its flags, an example and its --json shape.',
  '  notre help <group> lists one group; notre --help --all lists every path.',
  '  notre ops list --json is the registry agents and scripts read.',
]

/** One example per way in, spelled out and copied as typed: the tiered screen's proof that `notre` runs at all. */
const tryOut: ReadonlyArray<readonly [string, string]> = [
  ['notre setup', 'trust, a model, a first thread'],
  ['notre repl', 'the REPL, on a terminal: a session you keep'],
  ['notre chat "what is this repo?"', 'one turn on a new thread, streamed here'],
  ['notre -p "summarise the diff"', 'one headless turn: the answer, then exit'],
  ['notre serve', 'the web UI at its address, with a sign-in link'],
  ['notre ops describe threads.list', 'one operation, input to output'],
]

/** The `--help` screen: what most people need, then how to reach everything else in one step. */
export const renderEveryday = (tiers: HelpTiers): string => {
  /** A word with its shorthand: `threads (t)`, the one compact way to show an alias beside a name. */
  const spelled = (name: string) => {
    const alias = tiers.aliasOf?.(name)
    return alias === undefined ? name : `${name} (${alias})`
  }
  const lines: Array<string> = [
    'notre: NOTREcode, one harness for people and agents',
    '',
    'USAGE',
    '  notre <command> [flags]',
    '  notre                  the REPL (or the TUI) on a terminal',
    '  notre repl             the REPL; -c and --resume continue a thread',
    '  notre chat "<prompt>"  one turn on a new thread, streamed here',
    '  notre -p "<prompt>"    one headless turn: prints the answer and exits',
    '  notre t l              shorthand: (parentheses) mark a one-letter alias',
    '',
    'EVERYDAY',
  ]
  const column = Math.max(0, ...tiers.everyday.map(each => spelled(each.name).length)) + 2
  for (const command of tiers.everyday) lines.push(`  ${spelled(command.name).padEnd(column)}${brief(command.summary, column + 2)}`)
  lines.push('', 'TRY')
  const tryColumn = Math.max(...tryOut.map(([typed]) => typed.length)) + 2
  for (const [typed, what] of tryOut) lines.push(`  ${typed.padEnd(tryColumn)}${what}`)
  lines.push('', 'GROUPS  (notre help <group> explains one)', ...wrapNames(tiers.groups.map(spelled), 2))
  // A letter two plugins claimed: the class the table kept by neither, the operations that wanted it, and the one setting
  // that hands it to one of them. Help is where someone looks up why a letter does nothing, so it says so here.
  if ((tiers.clashes?.length ?? 0) > 0) {
    lines.push('', 'ALIASES  (claimed by more than one plugin)')
    for (const clash of tiers.clashes ?? [])
      lines.push(
        `  "${clash.letter}" is claimed by ${clash.claims.map(claim => claim.operation).join(' and ')}: neither runs it.`,
        `  Choose one: notre config set cli.aliases '{"${clash.letter}":"${clash.claims[0]?.operation ?? ''}"}'`,
      )
  }
  lines.push(...tail)
  return lines.join('\n')
}

const helpFlags = new Set(['--help', '-h'])

/** What a root help request asks for: the screen most people need, or every path this build has. */
type HelpRequest = { readonly kind: 'everyday' } | { readonly kind: 'all' }

/** Word-wise order, the way the tree nests: a group sits before its verbs (`threads list` before `threads side ask`). */
const byPath = (left: ReadonlyArray<string>, right: ReadonlyArray<string>): number => {
  for (let index = 0; index < Math.min(left.length, right.length); index += 1) {
    const order = byCodeUnit(left[index] ?? '', right[index] ?? '')
    if (order !== 0) return order
  }
  return left.length - right.length
}

/** A word the tables declare and no command in this installation answers, with the plugin that serves it if one is named. */
interface GatedWord {
  readonly word: string
  /** The plugin to turn on; absent when no declaration names one (a summary nobody's plugin backs). */
  readonly plugin: string | undefined
}

/**
 * The tier `--help --all` adds to the parser's root document: every command below a group, one line each. The root
 * document names each top-level word with its summary but stops there, so a verb three words down (`threads side
 * promote`, `docklayout presets list`) was on no screen; a group whose plugin this installation has off is named as
 * gated, with the one command that turns it on, instead of being advertised as callable.
 */
const renderAll = (options: {
  readonly entries: ReadonlyArray<CommandEntry>
  readonly generated: Generated
  readonly gated: ReadonlyArray<GatedWord>
}): string => {
  /** Every path below a group, once: a command's own table row and the plan that generates it are one command. */
  const below = new Map<string, ReadonlyArray<string>>()
  const add = (words: ReadonlyArray<string>) => {
    if (words.length < 2 || below.has(words.join(' '))) return
    below.set(words.join(' '), words)
  }
  for (const entry of options.entries) if (entry.hidden !== true) add(entry.path.split(' '))
  for (const command of options.generated.commands) add(command.path)
  const paths = [...below.values()].sort(byPath).map(words => words.join(' '))
  // A path is copied as printed and read on a phone: one per line, never clipped, and the summary lives one command away.
  const lines: Array<string> = ['', 'EVERY PATH  (a command below a group; notre <path> --help details one)']
  for (const path of paths) lines.push(`  ${path}`)
  if (options.gated.length > 0) {
    lines.push('', 'GATED  (a plugin this installation has off: its commands appear once it is on)')
    for (const gated of options.gated)
      lines.push(
        `  ${gated.word.padEnd(12)}${gated.plugin === undefined ? 'notre plugins list names the plugin, notre plugins enable <id> enables it' : `enable it: notre plugins enable ${gated.plugin}`}`,
      )
  }
  lines.push(...tail)
  return lines.join('\n')
}

export const helpTiers = {
  /**
   * The root help requests this screen owns: `notre --help` / `-h` with nothing else (the everyday screen), and the same
   * flags with `--all` (the whole tree, the root document plus `renderAll`). A group's help (`threads --help`) and
   * anything else stays with the parser, which has the real command tree.
   */
  request: (args: ReadonlyArray<string>): HelpRequest | undefined => {
    const words = args.filter(arg => !leadingSettings.has(arg))
    if (!words.some(word => helpFlags.has(word))) return undefined
    if (!words.every(word => helpFlags.has(word) || word === '--all')) return undefined
    if (words.includes('--all')) return { kind: 'all' }
    return words.length === 1 ? { kind: 'everyday' } : undefined
  },
  /**
   * The group words the command table declares that no command answers to: a plugin that is off contributes none of its
   * commands, so its group is a summary with nothing behind it (`traces` while the tracing plugin is disabled, `layout`
   * with no operation behind its summary at all).
   */
  unservedGroups: unservedGroupsOf,
  /** The tier `--help --all` adds to the parser's root document: every path below a group, and the gated words. */
  all: renderAll,
  /** The tiered `notre --help`, from the tables the CLI ships plus the generated plan help already loaded. */
  render: (options: {
    readonly generated: Generated
    readonly entries?: ReadonlyArray<CommandEntry>
    readonly groups?: Readonly<Record<string, string>>
    readonly everydayGroups?: ReadonlyArray<string>
    /** The table this invocation reads, so a letter `cli.aliases` repointed prints where it now applies. */
    readonly aliases?: AliasTable | undefined
    /** The letters two plugins claimed that nobody settled (`notre --help` names each with the key that fixes it). */
    readonly clashes?: ReadonlyArray<AliasClash> | undefined
  }): string =>
    renderEveryday(
      tiersOf({
        entries: options.entries ?? commandTable,
        groups: options.groups ?? commandGroups,
        everydayGroups: options.everydayGroups ?? everydayGroups,
        generated: options.generated,
        aliases: options.aliases,
        clashes: options.clashes,
      }),
    ),
}
