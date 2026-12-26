import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { ReadError, ThreadParent } from './contracts.ts'

/**
 * The threads one was made from, nearest first, by the parent edges `threads.tree` draws. For a rule that must hold on
 * every level (the approval mode, only reads), so it hides no thread from its caller: it is internal, and names ids, projects and edges only.
 * `kind` is the edge down to the thread before it in the list: `fork` means that thread was copied from this one.
 * A deleted thread still counts, and so do those above it: deleting one must not free the threads below from a rule.
 */
export const threadsAncestry = defineOperation({
  id: 'threads.ancestry',
  kind: 'query',
  description:
    'Internal to the approval mode and to threads that only read: the threads a thread was made from, nearest first, with their projects and how each led to the next one down. Not exposed. Read-only.',
  input: Schema.Struct({ threadId: Schema.String }),
  output: Schema.Struct({
    ancestors: Schema.Array(Schema.Struct({ threadId: Schema.String, project: Schema.NullOr(Schema.String), kind: ThreadParent.fields.kind })),
    complete: Schema.Boolean.annotate({
      description: 'False when the way up breaks off at a thread nothing is known of: a rule then takes its strictest answer.',
    }),
  }),
  error: ReadError,
})

/** What the lock on threads that only read (`OnlyReads`) asks about a thread: those above it, and whether it is planning. */
export const lockedThreads = {
  above: threadsAncestry,
  mode: 'agent.mode',
  // Asking the person, and its own plan.
  planning: ['questions.ask', 'todos.write'],
}
