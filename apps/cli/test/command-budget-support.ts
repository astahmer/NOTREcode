import { Schema } from 'effect'
import { commandTable, type CommandEntry } from '../src/command-table.ts'
import { builtinOperations, builtinPlacements } from '../src/exposed/builtin-operations.gen.ts'
import type { ExposedOperation } from '../src/exposed/manifest.ts'
import { exposedPlan } from '../src/exposed/plan.ts'

/**
 * What both halves of the command budget read: which commands the table calls read-only, and the shape of the rows
 * `command-budget.json` holds. One module, so the completeness check and the measured sweep cannot disagree about
 * which commands are budgeted.
 */

export const budgetFile = new URL('./command-budget.json', import.meta.url)

export interface BudgetRow {
  readonly spawns: number
  readonly bytes: number
}

const BudgetRowSchema = Schema.Struct({ spawns: Schema.Number, bytes: Schema.Number })
export const TargetsSchema = Schema.Record(Schema.String, BudgetRowSchema)
export const KnownSlowSchema = Schema.Record(Schema.String, Schema.Struct({ row: BudgetRowSchema, since: Schema.String, debt: Schema.String }))
export const TolerantSchema = Schema.Record(
  Schema.String,
  Schema.Struct({ dimensions: Schema.Array(Schema.Literals(['spawns', 'bytes'])), why: Schema.String }),
)

/** The file as it is checked in, decoded once: a hand edit that breaks the shape fails here, not in a cast. */
export const BudgetsSchema = Schema.Struct({
  note: Schema.String,
  commands: TargetsSchema,
  targets: TargetsSchema,
  knownSlow: KnownSlowSchema,
  skipped: Schema.Record(Schema.String, Schema.String),
  tolerant: TolerantSchema,
})
export type DecodedBudgets = typeof BudgetsSchema.Type

/**
 * Built-ins the shipped default profile turns off whose reads still get a budget: the fixture turns them on, as a person
 * would, so their commands keep a row instead of losing their guard to the neutral default. The people built-ins (comments,
 * invites, members) are off until the first Share, and WebMCP until a person switches it on, so they are among them.
 */
export const fixturePlugins = ['comments', 'invites', 'members', 'presence', 'tunnel', 'vision', 'webmcp'] as const

const fixturePrefixes = builtinPlacements.filter(placement => fixturePlugins.some(id => id === placement.id)).flatMap(placement => placement.operations)

/** Whether a fixture plugin declares this operation id (`tunnel.*` declares every `tunnel.` id). */
export const ownedByFixturePlugin = (operation: string): boolean =>
  fixturePrefixes.some(prefix => (prefix.endsWith('.*') ? operation.startsWith(prefix.slice(0, -1)) : operation === prefix))

/** The operation a generated `notre <group> <verb>` path spells: `presence set-visibility` is `presence.setVisibility`. */
export const operationOfPath = (path: string): string =>
  path
    .split(' ')
    .map(word => word.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase()))
    .join('.')

/** The operation ids of a command, empty for a local action. */
export const operationsOf = (entry: CommandEntry): ReadonlyArray<string> => (entry.target.kind === 'operations' ? entry.target.operations : [])

/**
 * The budget's view of one set of exposed operations: the command table they generate beside the hand-written rows, and
 * which of those commands read. The unit half reads the shipped snapshot; the sweep adds what its boot of the fixture
 * plugins exposes.
 */
export const budgetView = (options: { readonly operations: ReadonlyArray<ExposedOperation> }) => {
  const readOnlyOperations = new Map(options.operations.map(operation => [operation.operation, operation.readOnly]))
  const table: ReadonlyArray<CommandEntry> = [...commandTable, ...exposedPlan.entries(exposedPlan.commands({ operations: options.operations }))]
  /**
   * The operations the view does not describe (a plugin a default installation does not expose): the budget cannot tell
   * whether one reads or writes, so the file says so instead of guessing.
   */
  const unknownOperations = (entry: CommandEntry): ReadonlyArray<string> =>
    operationsOf(entry).filter(operation => readOnlyOperations.get(operation) === undefined)
  /**
   * A command whose every named operation is a read. A hand-written row may declare it when the snapshot cannot classify
   * its operations (`readOnly: true`, `tools.ids`): the row is the declaration, so the budget covers it like any other
   * read. A local command (a help screen, a store under the home) names no operation, so the budget file classifies it by
   * path in `skipped`.
   */
  const isReadOnlyCommand = (entry: CommandEntry): boolean =>
    entry.readOnly === true ||
    (entry.target.kind === 'operations' &&
      entry.target.operations.length > 0 &&
      entry.target.operations.every(operation => readOnlyOperations.get(operation) === true))
  return { table, unknownOperations, isReadOnlyCommand }
}

/** Every command this process lists without booting a runtime, as the shipped exposure snapshot generates them. */
export const snapshotView = budgetView({ operations: builtinOperations })
