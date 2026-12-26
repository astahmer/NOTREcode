import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'

/**
 * Three starter tasks for an empty thread (VISION §2.14): the prompts a person can send as their first message, derived
 * from the project the installation runs for. The derivation reads the README, the package scripts, the test files and
 * the open TODOs; `derive.ts` holds the ranking, `facts.ts` the bounded reading.
 */

/** Where a task came from: what the row can say, and what a test can assert without matching prose. */
const StarterSource = Schema.Literals(['readme', 'scripts', 'tests', 'todos', 'project'])
type StarterSource = typeof StarterSource.Type

export const StarterTask = Schema.Struct({
  /** Stable for a source and its subject (`todo-src/queue.ts:41`), so a click and a test name the same task. */
  id: Schema.String,
  /** One short line the composer's list draws. */
  title: Schema.String.check(Schema.isMaxLength(80)),
  /** What picking it puts in the composer, ready to send and never sent by picking it. */
  prompt: Schema.String.check(Schema.isMaxLength(1_200)),
  source: StarterSource,
})
export type StarterTask = typeof StarterTask.Type

/** The project could not be read, or is none this server knows: not "no project", which answers an empty list. */
export class StartersProjectNotFound extends Schema.TaggedError<StartersProjectNotFound>()('StartersProjectNotFound', {
  project: Schema.String,
  hint: Schema.String,
}) {}

export const startersList = defineOperation({
  id: 'starters.list',
  kind: 'query',
  // The owner's own page and nobody else: no agent tool, no paired token, no guest. `screens: 'everywhere'` widens it.
  exposure: ['ui'],
  description:
    'Three starter tasks for an empty thread, derived from a project: its README, package scripts, test files and open TODOs. Each task is a title and the prompt that picking it writes to a composer; nothing is sent. Empty without a project. Read-only, and cheap: the files it reads are bounded and node_modules, .git, dist and the like are skipped.',
  input: Schema.Struct({
    project: Schema.optionalKey(Schema.String).annotate({
      description: 'The project to read, one that `projects.list` knows; any other folder is refused. Default: the project this installation runs for.',
    }),
  }),
  output: Schema.Struct({
    /** The project the tasks are about; null when the installation runs without one. */
    project: Schema.NullOr(Schema.String),
    tasks: Schema.Array(StarterTask).check(Schema.isMaxLength(3)),
    /** Directories and files the bounded scan could not read, so an empty list is never mistaken for a clean project. */
    unreadable: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  }),
  error: StartersProjectNotFound,
})
