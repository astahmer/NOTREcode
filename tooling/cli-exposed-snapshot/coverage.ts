import { Effect, Schema } from 'effect'
import type { ExposedOperation } from '../../apps/cli/src/exposed/manifest.ts'
import type { BuiltinPlacement } from '../../apps/cli/src/exposed/plugin-state.ts'

/**
 * The exposed snapshot is one boot's own word: every enabled built-in that declares operations must appear in it. A boot
 * that contributes none for one of them writes a table where that plugin's commands vanish, and every later regen copies
 * the table it finds (`web-tools` once lost every row that way while it was enabled), so the generator refuses to write
 * one instead of shipping it.
 */

/** An enabled built-in declared operations, and not one of them reached the boot's exposure table. */
export class BuiltinOperationsMissing extends Schema.TaggedError<BuiltinOperationsMissing>()('BuiltinOperationsMissing', {
  /** The plugins whose declared operations the boot exposed none of, in catalogue order. */
  plugins: Schema.Array(Schema.String),
  message: Schema.String,
  hint: Schema.String,
}) {}

/** Whether an operation falls under a declared prefix: `traces.*` covers `traces.list`, and `codemode.run` covers itself. */
const covers = (prefix: string, operation: string): boolean =>
  prefix.endsWith('.*') ? operation.startsWith(`${prefix.slice(0, -2)}.`) : operation === prefix || operation.startsWith(`${prefix}.`)

/**
 * Whether a plugin serves an operation: its recorded origin when that origin is one of these placements, else the declared
 * prefix the operation sits under. A capability entry and the plugin it loads carry two ids (`tools` loads `tools-core`),
 * so an origin naming no placement at all attributes nothing and the prefix decides. An origin that is a placement keeps
 * its own entry's operations to itself, so `web.signIn` (web-auth's) is never web-tools' evidence.
 */
const servedBy = (operation: ExposedOperation, placement: BuiltinPlacement, placedIds: ReadonlySet<string>): boolean => {
  if (operation.origin !== undefined && placedIds.has(operation.origin.plugin)) return operation.origin.plugin === placement.id
  return placement.operations.some(prefix => covers(prefix, operation.operation))
}

/** An operation the boot registered, with the audiences its definition names and whether the boot classified it as no tool. */
export interface RegisteredOperation {
  readonly id: string
  readonly exposure?: ReadonlyArray<string> | undefined
  /** The boot's exposure table classifies it `Internal` or `View`: no channel lists it, so it is no command of its own. */
  readonly noTool?: boolean | undefined
}

/**
 * Whether every operation the boot registered for a placement is for the owner's own page (`exposure: ['ui']`) or no
 * tool of any channel (`Internal`, `View`): such a plugin has no command to lose. One it registered for anybody else,
 * or none registered at all, is no such proof.
 */
const reachesNoChannel = (placement: BuiltinPlacement, registered: ReadonlyArray<RegisteredOperation>): boolean => {
  const own = registered.filter(operation => placement.operations.some(prefix => covers(prefix, operation.id)))
  return own.length > 0 && own.every(({ exposure = [], noTool }) => noTool === true || (exposure.length > 0 && exposure.every(audience => audience === 'ui')))
}

/** The enabled built-ins that declare operations and contributed none of them, in catalogue order. */
export const missingBuiltinOperations = (options: {
  readonly placements: ReadonlyArray<BuiltinPlacement>
  readonly operations: ReadonlyArray<ExposedOperation>
  readonly registered: ReadonlyArray<RegisteredOperation>
}): ReadonlyArray<BuiltinPlacement> => {
  const placedIds = new Set(options.placements.map(placement => placement.id))
  return options.placements.filter(
    placement =>
      placement.enabled &&
      placement.operations.length > 0 &&
      !options.operations.some(operation => servedBy(operation, placement, placedIds)) &&
      !reachesNoChannel(placement, options.registered),
  )
}

/** Refuses a snapshot that lost an enabled built-in's operations, naming every plugin it lost. */
export const requireBuiltinOperations = (options: {
  readonly placements: ReadonlyArray<BuiltinPlacement>
  readonly operations: ReadonlyArray<ExposedOperation>
  readonly registered: ReadonlyArray<RegisteredOperation>
}): Effect.Effect<void, BuiltinOperationsMissing> => {
  const missing = missingBuiltinOperations(options)
  if (missing.length === 0) return Effect.void
  return Effect.fail(
    new BuiltinOperationsMissing({
      plugins: missing.map(placement => placement.id),
      message: `${missing.map(placement => `${placement.id} (${placement.operations.join(', ')})`).join(', ')} enabled and declares operations, but this boot exposed none of them: writing the snapshot would lose those commands.`,
      hint: 'Find what kept the plugin from contributing (its setup, its manifest, an enabledWhen the boot read wrong), then run node --run regen -- --only cli-exposed.',
    }),
  )
}
