import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'

/**
 * Named outside directories and git repositories attached to a thread as read-only reference material, ported from
 * `@dshfiles/references` 0.1.0 (MIT): `src/reference-schema.ts` (wire shapes), `src/api.ts` (the five methods) and
 * `src/references.ts` (kinds, clone, prompt text). The DSH tools `references_list`, `reference_save`, … are the
 * operations `references.list`, `references.save`, …; the `/reference` slash command is the generated
 * `notre references …` command.
 */

const ReferenceName = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9._-]{0,47}$/u)).annotate({
  description: 'Lower-case name: letters, digits, `.`, `_` and `-`, up to 48 characters.',
})

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

export const Reference = Schema.Struct({
  name: ReferenceName,
  kind: Schema.Literals(['directory', 'git']),
  /** The directory or the git URL the user gave. */
  source: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2048)),
  /** Branch or tag a git reference was cloned at; null for the remote's default branch or a directory. */
  ref: Schema.NullOr(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256))),
  /** Where the agent reads it: the directory itself, or the clone under the installation's references folder. */
  path: Schema.String.check(Schema.isMinLength(1)),
  description: Schema.NullOr(Schema.String.check(Schema.isMaxLength(500))),
  createdAt: Count,
})
export type Reference = typeof Reference.Type

const ThreadId = Schema.optionalKey(
  Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)).annotate({ description: 'Thread to change; defaults to the calling agent’s thread.' }),
)

/** The reference names attached to one thread, after the change. */
const Attached = Schema.Struct({ threadId: Schema.String, attached: Schema.Array(ReferenceName) })

export class InvalidReferenceSource extends Schema.TaggedError<InvalidReferenceSource>()('InvalidReferenceSource', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export class NotADirectory extends Schema.TaggedError<NotADirectory>()('NotADirectory', { message: Schema.String, hint: Schema.String }) {}

export class CloneFailed extends Schema.TaggedError<CloneFailed>()('CloneFailed', { message: Schema.String, hint: Schema.String }) {}

export class UnknownReference extends Schema.TaggedError<UnknownReference>()('UnknownReference', { message: Schema.String, hint: Schema.String }) {}

export class NoThread extends Schema.TaggedError<NoThread>()('NoThread', { message: Schema.String, hint: Schema.String }) {}

export class ReferencesStorageFailure extends Schema.TaggedError<ReferencesStorageFailure>()('ReferencesStorageFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export const referencesList = defineOperation({
  id: 'references.list',
  kind: 'query',
  description: 'List saved references (named outside folders and git clones) and which are attached to a thread (the caller’s own by default). Read-only.',
  input: Schema.Struct({ threadId: ThreadId }),
  output: Schema.Struct({ references: Schema.Array(Reference), attached: Schema.Array(ReferenceName) }),
  error: ReferencesStorageFailure,
})

export const referencesSave = defineOperation({
  id: 'references.save',
  kind: 'mutation',
  description:
    'Save a named reference: an absolute folder (or ~/…) read in place, or a git URL shallow-cloned under the installation’s references folder. Saving an existing name replaces it (a git reference is cloned again). Runs only when the person asked to add a reference.',
  input: Schema.Struct({
    name: ReferenceName,
    source: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2048)).annotate({ description: 'Absolute folder path (or ~/…) or git URL.' }),
    ref: Schema.optionalKey(
      Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)).annotate({ description: 'Branch or tag to clone a git reference at.' }),
    ),
    description: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(500))),
  }),
  output: Reference,
  error: Schema.Union([InvalidReferenceSource, NotADirectory, CloneFailed, ReferencesStorageFailure]),
})

export const referencesRemove = defineOperation({
  id: 'references.remove',
  kind: 'mutation',
  description:
    'Remove a saved reference and detach it from every thread; a git clone is deleted, a folder is left untouched. Requires confirm: true. Runs only when the person asked to remove it.',
  input: Schema.Struct({ name: ReferenceName, confirm: Schema.Literal(true) }),
  output: Schema.Struct({ removed: Schema.Boolean }),
  error: ReferencesStorageFailure,
})

export const referencesAttach = defineOperation({
  id: 'references.attach',
  kind: 'mutation',
  description:
    'Attach a saved reference to a thread, so its path and origin are part of that thread’s instructions from the next model call. Runs only when the person asked to attach it.',
  input: Schema.Struct({ name: ReferenceName, threadId: ThreadId }),
  output: Attached,
  error: Schema.Union([UnknownReference, NoThread, ReferencesStorageFailure]),
})

export const referencesDetach = defineOperation({
  id: 'references.detach',
  kind: 'mutation',
  description: 'Detach a reference from a thread; the saved reference stays. Runs only when the person asked to detach it.',
  input: Schema.Struct({ name: ReferenceName, threadId: ThreadId }),
  output: Attached,
  error: Schema.Union([NoThread, ReferencesStorageFailure]),
})

export const operations = [referencesList, referencesSave, referencesRemove, referencesAttach, referencesDetach] as const

/** `plugins.builtin.references.config`. */
export const ReferencesOptions = Schema.Struct({
  /** Where git references are cloned. The runtime passes `<home>/references`; standalone default `~/.notrecode/references`. */
  clonesDirectory: Schema.optionalKey(Schema.NonEmptyString).annotate({
    description: 'Where git references are cloned. The runtime passes `<home>/references`; standalone default `~/.notrecode/references`.',
  }),
  /** The directory `~/` expands to. Default `$HOME`. */
  home: Schema.optionalKey(Schema.NonEmptyString).annotate({ description: 'The folder `~/` expands to. Default `$HOME`.' }),
  /** The git executable. Default `git` (looked up on `PATH`); an absolute path avoids the lookup. */
  git: Schema.optionalKey(Schema.NonEmptyString).annotate({
    description: 'The git executable. Default `git` (looked up on `PATH`); an absolute path avoids the lookup.',
  }),
  /** How long a clone may take. Default 5 minutes, as upstream. */
  cloneTimeoutMs: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1_000, maximum: 3_600_000 }))).annotate({
    description: 'How long a clone may take. Default 5 minutes, as upstream.',
  }),
  /** Add the attached references to the thread's instructions (`instructions.resolve`). Default on. */
  instructions: Schema.optionalKey(Schema.Boolean).annotate({
    description: "Add the attached references to the thread's instructions (`instructions.resolve`). Default on.",
  }),
})
export type ReferencesOptions = typeof ReferencesOptions.Type
