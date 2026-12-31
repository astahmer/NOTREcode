import { Schema, SchemaGetter } from 'effect'

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

/** A file tree as path → content: what a task's workspace starts from. */
const Files = Schema.Record(Schema.String, Schema.String)

/** Lines joined with newlines: a long prompt or rubric reads well in a JSON file. */
const Lines = Schema.Array(Schema.String).pipe(
  Schema.decodeTo(Schema.String, { decode: SchemaGetter.transform(lines => lines.join('\n')), encode: SchemaGetter.transform(text => text.split('\n')) }),
)
/** Text written as one string or as lines; decoded, it is one string. */
const Text = Schema.Union([Schema.String, Lines])

/** A path inside the run's workspace: relative, never climbing out with `..`. */
const WorkspacePath = Schema.NonEmptyString.check(Schema.isPattern(/^(?!\/)(?!(?:.*\/)?\.\.(?:\/|$))/)).annotate({
  description: 'A path relative to the run’s workspace.',
})

const weight = Schema.optionalKey(
  Schema.Number.check(Schema.isGreaterThanOrEqualTo(0)).annotate({ description: 'How much this scorer counts in the task’s score. Default 1.' }),
)

/**
 * One check of what a run left, scored 0 to 1 (promptfoo's weighted assertions, Inspect's scorers): deterministic file,
 * command and JSON Schema checks, or a judge model grading against a rubric.
 */
export const Scorer = Schema.Union([
  Schema.Struct({ type: Schema.Literal('file-equals'), path: WorkspacePath, content: Text, weight }).annotate({
    description: 'The file has exactly this content (lines are joined with newlines; end the last one with an empty line for a final newline).',
  }),
  Schema.Struct({
    type: Schema.Literal('file-contains'),
    path: WorkspacePath,
    text: Schema.NonEmptyString,
    not: Schema.optionalKey(Schema.Boolean.annotate({ description: 'Pass when the text is absent instead.' })),
    weight,
  }).annotate({ description: 'The file contains this text.' }),
  Schema.Struct({
    type: Schema.Literal('file-matches'),
    path: WorkspacePath,
    pattern: Schema.NonEmptyString,
    flags: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[imsu]*$/))),
    weight,
  }).annotate({ description: 'The file matches this regular expression.' }),
  Schema.Struct({
    type: Schema.Literal('command'),
    run: Schema.NonEmptyString,
    exitCode: Schema.optionalKey(Schema.Int),
    timeoutSeconds: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 600 }))),
    weight,
  }).annotate({ description: 'A shell command run in the workspace exits with `exitCode` (default 0): a test suite, a type check, a grep.' }),
  Schema.Struct({ type: Schema.Literal('json-schema'), path: WorkspacePath, schema: Schema.Record(Schema.String, Schema.Json), weight }).annotate({
    description: 'The file is JSON valid against this JSON Schema (draft 2020-12).',
  }),
  Schema.Struct({
    type: Schema.Literal('skill-loaded'),
    name: Schema.NonEmptyString.annotate({ description: 'The skill the turn must load with `skills.get`.' }),
    not: Schema.optionalKey(Schema.Boolean.annotate({ description: 'Pass when the turn did not load it instead: a case the skill must stay out of.' })),
    weight,
  }).annotate({
    description:
      'The turn loaded this skill (`skills.get`), or did not with `not: true`: a trigger case for a skill its configuration installs rather than inlines.',
  }),
  Schema.Struct({
    type: Schema.Literal('judge'),
    rubric: Text,
    files: Schema.optionalKey(Schema.Array(WorkspacePath).annotate({ description: 'Files the judge reads beside the agent’s final reply.' })),
    reply: Schema.optionalKey(Schema.Boolean.annotate({ description: 'Show the judge the agent’s final reply. Default true.' })),
    weight,
  }).annotate({ description: 'A judge model grades the run against the rubric: a score from 0 to 1 and its reason. Spends the judge budget.' }),
])
export type Scorer = typeof Scorer.Type

/**
 * One task: a prompt, the files the workspace starts with, the scorers that grade what the run left and the threshold
 * its weighted score must reach, and the scripted transcript a dry run replays instead of a model (the
 * `NOTRECODE_SCRIPTED_MODEL` format), so the turns spend no tokens; a judge is still called.
 */
export const EvalTask = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,47}$/)),
  title: Schema.NonEmptyString,
  prompt: Text,
  files: Schema.optionalKey(Files),
  role: Schema.optionalKey(
    Schema.NonEmptyString.annotate({ description: 'The role template under test (`notre agents templates`) for a configuration that names none.' }),
  ),
  skill: Schema.optionalKey(Schema.NonEmptyString.annotate({ description: 'The skill under test (`notre skills list`): its instructions open the prompt.' })),
  scorers: Schema.Array(Scorer).check(Schema.isMinLength(1)),
  threshold: Schema.optionalKey(
    Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 })).annotate({ description: 'The weighted score a run must reach to pass. Default 1.' }),
  ),
  /** What one run is guessed to spend (a token count, never a credential), for the estimate shown before a run starts. */
  tokenGuess: Schema.Struct({ input: Count, output: Count }),
  script: Schema.optionalKey(Schema.Array(Schema.Json).annotate({ description: 'The scripted transcript a dry run replays instead of a model.' })),
})
export type EvalTask = typeof EvalTask.Type

/** A task as listed: where it came from and the content hash a stored row is compared by. */
export const EvalTaskEntry = Schema.Struct({ task: EvalTask, source: Schema.String, hash: Schema.String })
export type EvalTaskEntry = typeof EvalTaskEntry.Type

/** A task file that did not load, and why. */
export const SkippedFile = Schema.Struct({ file: Schema.String, reason: Schema.String })

/** One scorer's verdict on a run: what it checked, 0 to 1, its weight, and why (empty when it passed). */
export const ScoreLine = Schema.Struct({
  type: Schema.String,
  label: Schema.String,
  score: Schema.Number,
  weight: Schema.Number,
  reason: Schema.String,
})
export type ScoreLine = typeof ScoreLine.Type

/** An account id as `notre accounts list` prints it. */
const AccountId = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9_-]{0,63}$/))

/** An environment variable's name. */
const VariableName = Schema.String.check(Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]*$/))

/** The `evals.*` settings (`notre config search evals`). */
export const EvalsOptions = Schema.Struct({
  /** The only accounts an eval or a judge may spend, by id. Unset: none. */
  accounts: Schema.optionalKey(Schema.Array(AccountId)).annotate({
    description: 'The AI accounts evals may use, by id (`notre accounts list`): contestants, judges and drafted tasks run on these and no other. Unset: none.',
  }),
  /** Replaces the built-in task set whole. */
  tasks: Schema.optionalKey(Schema.Array(EvalTask)).annotate({
    description: 'The tasks every eval runs, replacing the built-in set whole. Unset: the built-in tasks.',
  }),
  /** How a run starts notrecode in its scratch home: `notre` on PATH by default. */
  cli: Schema.optionalKey(Schema.Struct({ command: Schema.NonEmptyString, args: Schema.Array(Schema.String) })).annotate({
    description: 'The command and arguments a run starts notrecode with in its scratch home. Default: `notre` on PATH.',
  }),
  /** Where runs make their scratch directories; default: the system temporary directory. */
  scratchRoot: Schema.optionalKey(Schema.NonEmptyString).annotate({
    description: 'The folder runs make their scratch homes and workspaces in. Default: the system temporary folder.',
  }),
  /** Names of more server variables a run and its command checks get. */
  environment: Schema.optionalKey(Schema.Array(VariableName)).annotate({
    description:
      'More environment variables of the server, by name, that a run in a scratch home and the command checks get, such as `HTTPS_PROXY`. The agent under test can read them, so never name a key. Unset: only what a program needs to start (`PATH`, the language, the temporary folder).',
  }),
})
export type EvalsOptions = typeof EvalsOptions.Type
