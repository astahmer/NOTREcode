import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Console, Effect, FileSystem, Path, Schema, Stdio } from 'effect'
import { Visitor } from 'oxc-parser'
import { parseOnce } from '../tree-rules/parse.ts'

/**
 * `node tooling/composition/god-plugins.ts [--root <dir>] [--markdown]` ranks the plugins that carry more than one
 * separately swappable concern, and fails when one grows past the threshold without a reviewed row.
 *
 * The question this answers is the owner's: is everything stuffed into a few plugins, so nobody can provide a different
 * implementation for one part? Size is the proxy: a plugin past `maxSourceLines` or `maxOperations` is big enough that
 * its parts may deserve separate interfaces, and `god-plugins.allow.json` holds the audit's verdict for each one
 * (`tooling/composition/README.md`): `split` means a concern in it has a seam worth cutting, `keep` means the parts
 * share one lifecycle — and the second adapter column says whether a seam already has two implementations today.
 *
 * A row that no longer applies fails too: a plugin split below the threshold, or removed, must lose its row, so the list
 * never claims a god plugin the tree does not have.
 */

/** Source lines a plugin may hold before the audit ranks it. Above this, the plugin's parts may want separate interfaces. */
const maxSourceLines = 1500

/** Operations a plugin may declare before the audit ranks it: one interface per concern leaks into the registry. */
const maxOperations = 8

/** One plugin's weight: what the two thresholds measure, from `plugins/<name>/src`. */
interface PluginWeight {
  /** `plugins/<directory>`. */
  readonly directory: string
  readonly lines: number
  /** `defineOperation({…})` declarations, as the parser counts them, tests excluded. */
  readonly operations: number
}

/** One reviewed row: the plugin, the audit's verdict, and the concerns the row claims it holds. */
const Allowance = Schema.Struct({
  plugin: Schema.String,
  /** `split`: a concern in this plugin reads as a seam; `keep`: the size is one concern, and the reason says which. */
  verdict: Schema.Literals(['split', 'keep']),
  /** The separately swappable concerns the audit found; one entry is a plugin that holds one concern. */
  concerns: Schema.Array(Schema.NonEmptyString),
  reason: Schema.NonEmptyString,
})
type Allowance = typeof Allowance.Type

/** `tooling/composition/god-plugins.allow.json`: every plugin over a threshold, and the audit's verdict for it. */
const Allowlist = Schema.Struct({ plugins: Schema.Array(Allowance) })
type Allowlist = typeof Allowlist.Type

/** A ranked plugin: its measured weight, and the row that reviews it. */
interface Ranked extends PluginWeight {
  readonly verdict: Allowance['verdict']
  readonly concerns: ReadonlyArray<string>
  readonly reason: string
}

/** What the ranking and the allowlist say about each other. */
interface Judgement {
  /** Over a threshold, with no row: the plugin nothing audited. */
  readonly unlisted: ReadonlyArray<PluginWeight>
  /** A row whose plugin is under both thresholds, or gone: a decision the tree no longer needs. */
  readonly stale: ReadonlyArray<Allowance>
  /** Every over-threshold plugin with its row, most concerns first. */
  readonly ranked: ReadonlyArray<Ranked>
}

/** One source file, with the repository-relative path a finding is reported under. */
interface SourceFile {
  readonly path: string
  readonly text: string
}

/** A file's line count, as `wc -l` counts it: newline-terminated lines, and a trailing partial line. */
const linesOf = (text: string): number => {
  if (text === '') return 0
  const newlines = text.split('\n').length - 1
  return text.endsWith('\n') ? newlines : newlines + 1
}

/** The operations one file declares. The prefilter keeps the scan to files that name the call at all. */
const operationsIn = (file: SourceFile): number => {
  if (!file.text.includes('defineOperation')) return 0
  let count = 0
  new Visitor({
    CallExpression: node => {
      const callee = node.callee
      if (callee.type === 'Identifier' && callee.name === 'defineOperation') count += 1
    },
  }).visit(parseOnce(file.path, file.text).program)
  return count
}

/** What one source file adds to its plugin's weight. */
type FileWeight = Omit<PluginWeight, 'directory'>

const weighFile = (file: SourceFile): FileWeight => ({ lines: linesOf(file.text), operations: operationsIn(file) })

const sum = (directory: string, files: ReadonlyArray<FileWeight>): PluginWeight => ({
  directory,
  lines: files.reduce((total, file) => total + file.lines, 0),
  operations: files.reduce((total, file) => total + file.operations, 0),
})

/** Every `src/` source of one plugin: its tests ask different questions, so they are not part of its weight. */
const sourcesOf = Effect.fn('sources of')(function* (
  root: string,
  directory: string,
): Effect.fn.Return<ReadonlyArray<SourceFile>, unknown, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const absolute = path.join(root, directory, 'src')
  if (!(yield* fs.exists(absolute))) return []
  const names = (yield* fs.glob('**/*.ts', { root: absolute })).filter(name => !name.endsWith('.test.ts') && !name.startsWith('test/')).toSorted()
  return yield* Effect.forEach(names, name =>
    Effect.map(fs.readFileString(path.join(absolute, name)), text => ({ path: `${directory}/src/${name}`, text }) satisfies SourceFile),
  )
})

/** Every plugin directory of the workspace: `plugins/*`, sorted, whether or not its manifest names it. */
const directories = Effect.fn('composition directories')(function* (
  root: string,
): Effect.fn.Return<ReadonlyArray<string>, unknown, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const names = (yield* fs.readDirectory(path.join(root, 'plugins'))).toSorted()
  return yield* Effect.filter(names, name => fs.exists(path.join(root, 'plugins', name, 'package.json')))
})

/** One plugin's weight: the two numbers a threshold reads, from its sources. `directory` is a bare `plugins/` name. */
const weigh = (root: string, directory: string): Effect.Effect<PluginWeight, unknown, FileSystem.FileSystem | Path.Path> =>
  Effect.map(sourcesOf(root, `plugins/${directory}`), files => sum(`plugins/${directory}`, files.map(weighFile)))

/** Whether a plugin is past either threshold: the two questions the audit ranks on. */
const measurable = (weight: PluginWeight): boolean => weight.lines >= maxSourceLines || weight.operations >= maxOperations

/**
 * The ranking, and what it says against the allowlist. Pure: the caller reads the tree and the allowlist.
 *
 * Ranking is by concerns held, most first, then by size: the most-swappable plugin is the one whose single package would
 * give the most parts their own interface, not the longest one.
 */
const judge = (input: { readonly weights: ReadonlyArray<PluginWeight>; readonly allow: Allowlist }): Judgement => {
  const over = input.weights.filter(measurable)
  const rows = new Map(input.allow.plugins.map(row => [row.plugin, row]))
  const ranked = over
    .flatMap((weight): ReadonlyArray<Ranked> => {
      const row = rows.get(weight.directory)
      return row === undefined ? [] : [{ ...weight, verdict: row.verdict, concerns: row.concerns, reason: row.reason }]
    })
    .toSorted((left, right) => right.concerns.length - left.concerns.length || right.lines - left.lines || left.directory.localeCompare(right.directory))
  const present = new Set(input.weights.map(weight => weight.directory))
  return {
    unlisted: over.filter(weight => !rows.has(weight.directory)).toSorted((left, right) => right.lines - left.lines),
    stale: input.allow.plugins
      .filter(row => !present.has(row.plugin) || !over.some(weight => weight.directory === row.plugin))
      .toSorted((left, right) => left.plugin.localeCompare(right.plugin)),
    ranked,
  }
}

/** `plugins/ai-accounts (7,862 lines, 42 operations)`. */
const describe = (weight: PluginWeight): string =>
  `${weight.directory} (${weight.lines.toLocaleString('en-US')} lines, ${weight.operations} operation${weight.operations === 1 ? '' : 's'})`

/** The ranking as a markdown table, for `tooling/composition/README.md`. */
const table = (ranked: ReadonlyArray<Ranked>): string =>
  [
    '| # | plugin | source lines | operations | concerns | verdict |',
    '| --- | --- | --- | --- | --- | --- |',
    ...ranked.map((row, index) => `| ${index + 1} | \`${row.directory}\` | ${row.lines} | ${row.operations} | ${row.concerns.length} | ${row.verdict} |`),
  ].join('\n')

/**
 * The ranking rows of a markdown table as the audit pins them: plugin, concern count and verdict. Line and operation
 * counts move with every landing (a batch grows its neighbours), so the table prints them as the snapshot the audit was
 * written from and nothing compares them.
 */
const rankingRow = /\| \d+\s+\| `(plugins\/[a-z0-9-]+)`\s+\| \d+\s+\| \d+\s+\| (\d+)\s+\| (split|keep)\s+\|/gu
const rowsOf = (text: string): ReadonlyArray<string> =>
  [...text.matchAll(rankingRow)].map(match => `${match[1]} ${match[2]} ${match[3]}`).toSorted((left, right) => left.localeCompare(right))

/** Reading the sources, and judging them against the allowlist. Pure apart from the reads the caller supplies. */
export class GodPlugins {
  static readonly maxSourceLines = maxSourceLines
  static readonly maxOperations = maxOperations
  static readonly weigh = weigh
  static readonly measure = measurable
  static readonly judge = judge
  static readonly describe = describe
  static readonly table = table
  static readonly weighFile = weighFile
  static readonly sum = sum
  static readonly directories = directories
  static readonly rowsOf = rowsOf

  /** Every plugin's weight, in directory order: what the thresholds are read from. */
  static readonly weights = (root: string): Effect.Effect<ReadonlyArray<PluginWeight>, unknown, FileSystem.FileSystem | Path.Path> =>
    Effect.flatMap(directories(root), names => Effect.forEach(names, name => weigh(root, name)))

  /** `tooling/composition/god-plugins.allow.json`, decoded. A missing file is an empty allowlist: nothing reviewed. */
  static readonly allowlist = (root: string): Effect.Effect<Allowlist, unknown, FileSystem.FileSystem | Path.Path> =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const file = path.join(root, 'tooling/composition/god-plugins.allow.json')
      if (!(yield* fs.exists(file))) return { plugins: [] }
      return yield* fs.readFileString(file).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Allowlist))))
    })
}

class GodPluginsUnreviewed extends Schema.TaggedError<GodPluginsUnreviewed>()('GodPluginsUnreviewed', {
  message: Schema.String,
  hint: Schema.String,
}) {}
class GodPluginsStale extends Schema.TaggedError<GodPluginsStale>()('GodPluginsStale', { message: Schema.String, hint: Schema.String }) {}

/** `--root <dir>`, `--markdown`: the tree to read, and whether to print the plan's table. */
const options = (args: ReadonlyArray<string>) => {
  const at = args.indexOf('--root')
  return {
    root: at === -1 ? undefined : args[at + 1],
    markdown: args.includes('--markdown'),
  }
}

const program = Effect.gen(function* () {
  const path = yield* Path.Path
  const parsed = options(yield* (yield* Stdio.Stdio).args)
  const root = parsed.root === undefined ? path.resolve(import.meta.dirname, '../..') : path.resolve(parsed.root)
  const weights = yield* GodPlugins.weights(root)
  const allow = yield* GodPlugins.allowlist(root)
  const judgement = GodPlugins.judge({ weights, allow })
  if (parsed.markdown) {
    if (judgement.unlisted.length > 0) {
      for (const weight of judgement.unlisted) yield* Console.error(`unlisted: ${GodPlugins.describe(weight)}`)
      return yield* new GodPluginsUnreviewed({
        message: `${judgement.unlisted.length} plugin(s) past ${maxSourceLines} source lines or ${maxOperations} operations have no reviewed row.`,
        hint: 'Add each to tooling/composition/god-plugins.allow.json with its concerns and a verdict, and its row to tooling/composition/README.md.',
      })
    }
    return yield* Console.log(GodPlugins.table(judgement.ranked))
  }
  yield* Console.log(
    `god plugins: ${judgement.ranked.length} over ${maxSourceLines} source lines or ${maxOperations} operations, ${judgement.ranked.filter(row => row.verdict === 'split').length} with a seam worth cutting.`,
  )
  for (const row of judgement.ranked) {
    yield* Console.log(
      `  ${row.verdict.padEnd(5)} ${row.concerns.length} concern${row.concerns.length === 1 ? ' ' : 's'}  ${GodPlugins.describe(row)}: ${row.concerns.join(', ')}`,
    )
  }
  if (judgement.unlisted.length > 0) {
    for (const weight of judgement.unlisted) yield* Console.error(`unlisted: ${GodPlugins.describe(weight)}`)
    return yield* new GodPluginsUnreviewed({
      message: `${judgement.unlisted.length} plugin(s) past ${maxSourceLines} source lines or ${maxOperations} operations have no reviewed row.`,
      hint: 'Audit each one: name its separately swappable concerns, its would-be interface and whether a second adapter exists today, then add its row to tooling/composition/god-plugins.allow.json and tooling/composition/README.md. If it is past the threshold for no audited reason, split it instead.',
    })
  }
  if (judgement.stale.length > 0) {
    for (const row of judgement.stale) yield* Console.error(`stale: ${row.plugin} is under both thresholds`)
    return yield* new GodPluginsStale({
      message: `${judgement.stale.length} allowlist row(s) name a plugin that is no longer past a threshold.`,
      hint: 'Drop each row from tooling/composition/god-plugins.allow.json and its line from tooling/composition/README.md: the split landed, or the plugin left.',
    })
  }
  return yield* Console.log(`No plugin past a threshold is unreviewed.`)
})

if (import.meta.main) program.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain)
