import { Schema } from 'effect'
import { defaultMaxLogUpdates } from './contracts.ts'

/**
 * The plugin configuration (`plugins.builtin.drafts.config`), schema-only so a boot that never enables drafts pays
 * nothing for Yjs. Every field has a default, so enabling the built-in needs nothing else; the bounds are on
 * how many drafts, cached documents and log rows there are. The size of one draft has none (owner, 2026-12-24).
 */

/** Drafts one installation keeps by default. */
export const defaultMaxDrafts = 500
/** Materialized documents the process keeps in memory by default (one per co-edited draft, most recently used last). */
export const defaultMaxCachedDocuments = 32
/** The thread composer binds to the thread's shared draft by default; `off` keeps it local to each person. */
const defaultComposer = 'auto'

/** `auto` binds the composer to the thread's shared draft once two people watch the thread; `off` never does. */
const ComposerMode = Schema.Literals(['auto', 'off'])

export const DraftsOptions = Schema.Struct({
  /** CRDT updates the log keeps before folding into a snapshot. Default 64: the log is a resume window, not a history. */
  maxLogUpdates: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10_000 }))).annotate({
    description: 'CRDT updates the log keeps before folding into a snapshot. Default 64: the log is a resume window, not a history.',
  }),
  /** Drafts one installation keeps; creating past it is refused with a hint to remove one. Default 500. */
  maxDrafts: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10_000 }))).annotate({
    description: 'Drafts one installation keeps; creating past it is refused with a hint to remove one. Default 500.',
  }),
  /** Materialized documents kept in memory for the co-edited drafts. Default 32. */
  maxCachedDocuments: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1_000 }))).annotate({
    description: 'Materialized documents kept in memory for the co-edited drafts. Default 32.',
  }),
  /** Whether a thread's composer becomes the thread's shared draft: `auto` (default) once two people watch it, `off` never. */
  composer: Schema.optionalKey(ComposerMode).annotate({
    description: "Whether a thread's composer becomes the thread's shared draft: `auto` (default) once two people watch it, `off` never.",
  }),
})
export type DraftsOptions = typeof DraftsOptions.Type

export const defaultsOf = {
  maxLogUpdates: defaultMaxLogUpdates,
  maxDrafts: defaultMaxDrafts,
  maxCachedDocuments: defaultMaxCachedDocuments,
  composer: defaultComposer,
} as const
