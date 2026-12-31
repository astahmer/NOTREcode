import { defineOperation } from '@notrecode/kernel/operation'
import { Effect, Schema } from 'effect'
import { HistoryEntry } from './history.ts'

export { HistoryEntry }

/** The kernel's `GenerationInfo.changes`: plugin ids added, removed or changed relative to the previous generation. */
const Changes = Schema.Struct({
  added: Schema.Array(Schema.String),
  removed: Schema.Array(Schema.String),
  changed: Schema.Array(Schema.String),
})

export const Reloaded = Schema.TaggedStruct('Reloaded', {
  entry: Schema.Number,
  generation: Schema.Number,
  millis: Schema.Number,
  changes: Changes,
  /** File keys imported by this load; every other file reused its module. */
  imported: Schema.Array(Schema.String),
})

export const Unchanged = Schema.TaggedStruct('Unchanged', { entry: Schema.optional(Schema.Number) })

/** The new version did not load (import, `check`, setup or generation failure, or refused content); the previous one keeps serving. */
export const Kept = Schema.TaggedStruct('Kept', {
  entry: Schema.optional(Schema.Number),
  generation: Schema.Number,
  reason: Schema.String,
})

export const Reverted = Schema.TaggedStruct('Reverted', {
  /** The entry that was serving before the revert. */
  from: Schema.optional(Schema.Number),
  /** The requested entry of a `plugins.revert` call; absent for an automatic revert. */
  target: Schema.optional(Schema.Number),
  /** The new history entry now serving. */
  entry: Schema.Number,
  generation: Schema.Number,
  reason: Schema.String,
  /** Plugin ids whose version the revert changed. */
  plugins: Schema.Array(Schema.String),
})

export const ReloadOutcome = Schema.Union([Reloaded, Unchanged, Kept, Reverted])
export type ReloadOutcome = typeof ReloadOutcome.Type

/** An outcome with its position, so a subscriber that restarts can drop the outcomes it already saw. */
export const PluginEvent = Schema.Struct({ seq: Schema.Number, outcome: ReloadOutcome })
export type PluginEvent = typeof PluginEvent.Type

export class RevertUnavailable extends Schema.TaggedError<RevertUnavailable>()('RevertUnavailable', {
  id: Schema.Number,
  reason: Schema.String,
  hint: Schema.String.pipe(
    Schema.withConstructorDefault(Effect.succeed('List the versions this host can restore with plugins.history, then revert to one of them.')),
  ),
}) {}

export const pluginsHistory = defineOperation({
  id: 'plugins.history',
  kind: 'query',
  exposure: ['default'],
  description: 'List every plugin version this installation tried to load, with its status (active, good, rejected, reverted) and reason.',
  input: Schema.Struct({}),
  output: Schema.Array(HistoryEntry),
})

/** How many entries `plugins.forget` dropped, and how many versions the history still holds. */
export const ForgottenVersions = Schema.Struct({ forgotten: Schema.Number, kept: Schema.Number })
export type ForgottenVersions = typeof ForgottenVersions.Type

export const pluginsForget = defineOperation({
  id: 'plugins.forget',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    'Remove the plugin versions that were rejected: content that never served, so nothing can revert to it. Runs only when the person asked. The versions that served stay, and so does any content a revert refuses.',
  input: Schema.Struct({}),
  output: ForgottenVersions,
})

export const pluginsRevert = defineOperation({
  id: 'plugins.revert',
  kind: 'mutation',
  asksAs: 'serves another version of the plugins',
  exposure: ['admin'],
  description:
    'Serve a previous plugin version again. Runs only when the person asked. restoreFiles: true overwrites the plugin files on disk with that version, and under plugins.imports closure the helper files they import, which changes every plugin of the version that shares one; if the restored files fail to load, the previous files are written back. restoreFiles: false leaves the disk alone, and needs plugins.imports closure after a restart.',
  input: Schema.Struct({ to: Schema.Number, restoreFiles: Schema.Boolean }),
  output: Schema.Union([Reverted, Kept]),
  error: RevertUnavailable,
})

export const pluginsOutcomes = defineOperation({
  id: 'plugins.outcomes',
  kind: 'subscription',
  exposure: ['default'],
  description: 'Follow plugin reload outcomes (Reloaded, Unchanged, Kept, Reverted). Starts with the recent ones; deduplicate by seq.',
  input: Schema.Struct({}),
  output: PluginEvent,
  onGenerationChange: 'restart',
})
