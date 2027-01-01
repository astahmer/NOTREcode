import { defineOperation } from '@notrecode/kernel/operation'
import { ReasoningEffort } from '@notrecode/runtime-contracts/reasoning-effort'
import { Schema } from 'effect'

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

export const InstructionScope = Schema.Literals(['global', 'project', 'directory'])
export type InstructionScope = typeof InstructionScope.Type

/** Why a document was considered. Imports inherit the scope of the document that imported them. */
export const InstructionReason = Schema.Union([
  /** Found in a configured global root: this installation's own config directory, or one a person added. */
  Schema.TaggedStruct('GlobalRoot', { root: Schema.String }),
  /** In a directory on the path from the workspace root down to `cwd`. */
  Schema.TaggedStruct('Ancestor', { directory: Schema.String, cwd: Schema.String }),
  /** In a directory between the workspace root and a touched path, below or beside `cwd`. */
  Schema.TaggedStruct('Nested', { directory: Schema.String, touched: Schema.String }),
  /** Referenced as `@path` by another document; `depth` counts hops from the first non-imported document. */
  Schema.TaggedStruct('Imported', { by: Schema.String, depth: Count }),
  /** The global rules file of the harness whose model a native turn runs on (Claude's `CLAUDE.md`, Codex's or opencode's `AGENTS.md`). */
  Schema.TaggedStruct('NativeGlobal', { harness: Schema.Literals(['claude', 'codex', 'opencode']), model: Schema.String }),
  /** Added by a plugin through `contribute(instructionsResolve).finalize`, not read from an instruction file. */
  Schema.TaggedStruct('Contributed', { plugin: Schema.String }),
])
export type InstructionReason = typeof InstructionReason.Type

/** The touched path and pattern that made an `applyTo` rule apply. */
export const InstructionMatch = Schema.Struct({ pattern: Schema.String, path: Schema.String })
export type InstructionMatch = typeof InstructionMatch.Type

export const InstructionDocument = Schema.Struct({
  path: Schema.String,
  scope: InstructionScope,
  /** The body, without frontmatter. `@path` references stay in the text; the imported files follow as documents. */
  content: Schema.String,
  reason: InstructionReason,
  /** Present when the document carries `applyTo` patterns; `matched` then names the path that selected it. */
  applyTo: Schema.optionalKey(Schema.Array(Schema.String)),
  matched: Schema.optionalKey(InstructionMatch),
  /** Content hash, for change detection by callers. Not a security digest. */
  hash: Schema.String,
  /** The operations the text tells its reader to call. Whoever runs the agent leaves the document out when it cannot call one of them. */
  tools: Schema.optionalKey(Schema.Array(Schema.String)),
})
export type InstructionDocument = typeof InstructionDocument.Type

/** The documents an agent can follow: those that ask for no tool, or only for tools it can call. */
export const followable = <Document extends Pick<InstructionDocument, 'tools'>>(
  documents: ReadonlyArray<Document>,
  callable: (operation: string) => boolean,
): ReadonlyArray<Document> => documents.filter(document => document.tools === undefined || document.tools.every(callable))

export const ResolveInput = Schema.Struct({
  cwd: Schema.String.annotate({ description: 'Absolute folder the work happens in.' }),
  /** Files read or written so far, absolute or relative to `cwd`. They select nested instructions and `applyTo` rules. */
  paths: Schema.optionalKey(Schema.Array(Schema.String)),
  workspaceRoot: Schema.optionalKey(
    Schema.String.annotate({
      description: 'Where the upward walk stops. Defaults to the nearest ancestor of `cwd` holding a workspace marker (`.jj`, `.git`), else `cwd`.',
    }),
  ),
  model: Schema.optionalKey(
    Schema.String.annotate({
      description: "The `<provider>/<name>` a native turn runs on: adds that agent CLI's own global rules file (CLAUDE.md, Codex or opencode AGENTS.md).",
    }),
  ),
  reasoningEffort: Schema.optionalKey(ReasoningEffort).annotate({
    description:
      'The reasoning effort the turn this resolution serves asks the provider for, so a plugin telling the agent its environment can name it. Omitted when nothing knows it.',
  }),
})
export type ResolveInput = typeof ResolveInput.Type

const ResolveDocumentsInput = Schema.Struct({
  ...ResolveInput.fields,
  files: Schema.optionalKey(
    Schema.Boolean.annotate({
      description:
        'false answers only the documents plugins add, without looking for instruction files: for an agent CLI that reads its files itself. `workspaceRoot` is then the one given, else `cwd`. Default true.',
    }),
  ),
})

const ResolveOutput = Schema.Struct({
  workspaceRoot: Schema.String,
  /** Outermost first: global roots, then the workspace root down to `cwd`, then nested directories by depth. Imports follow their importer. */
  documents: Schema.Array(InstructionDocument),
})

const InstructionStatus = Schema.Union([
  Schema.TaggedStruct('Loaded', {}),
  /** Has `applyTo` patterns and no touched path matched them. */
  Schema.TaggedStruct('NotApplicable', {}),
  /** Exists or was referenced but did not load; `recovery` says what to change. */
  Schema.TaggedStruct('Skipped', { problem: Schema.String, recovery: Schema.String }),
])

export const InstructionEntry = Schema.Struct({
  path: Schema.String,
  scope: InstructionScope,
  reason: InstructionReason,
  status: InstructionStatus,
  applyTo: Schema.optionalKey(Schema.Array(Schema.String)),
  alwaysApply: Schema.optionalKey(Schema.Boolean),
  description: Schema.optionalKey(Schema.String),
  matched: Schema.optionalKey(InstructionMatch),
  hash: Schema.optionalKey(Schema.String),
  bytes: Schema.optionalKey(Count),
  /** True when the parsed file came from the cache instead of a fresh read. */
  fromCache: Schema.optionalKey(Schema.Boolean),
})
export type InstructionEntry = typeof InstructionEntry.Type

const ListOutput = Schema.Struct({
  workspaceRoot: Schema.String,
  /** Every document considered, in resolve order, loaded or not. */
  entries: Schema.Array(InstructionEntry),
  /** Notes that belong to no single entry, such as a cut import cycle. */
  diagnostics: Schema.Array(Schema.String),
})

export class InstructionsError extends Schema.TaggedError<InstructionsError>()('InstructionsError', {
  message: Schema.String,
  /** What to change or do next. */
  hint: Schema.String,
}) {}

export const instructionsResolve = defineOperation({
  id: 'instructions.resolve',
  kind: 'query',
  exposure: ['admin'],
  version: '1',
  description:
    'The instruction files (AGENTS.md, CLAUDE.md, rules) that apply to work in a folder and to the files touched so far, outermost first, with their content and why each loaded.',
  input: ResolveDocumentsInput,
  output: ResolveOutput,
  error: InstructionsError,
})

export const instructionsList = defineOperation({
  id: 'instructions.list',
  kind: 'query',
  exposure: ['admin'],
  version: '1',
  description:
    'Every instruction file considered for a folder and touched files, without content: loaded, filtered out by applyTo, or skipped with the reason and how to fix it.',
  input: ResolveInput,
  output: ListOutput,
  error: InstructionsError,
})

const InitOutput = Schema.Struct({
  threadId: Schema.String,
  /** The AGENTS.md the turn writes, or the existing one the preview names. */
  path: Schema.String,
  /** `started`: the turn is running; `preview`: AGENTS.md already exists and `overwrite` was not given. */
  status: Schema.Literals(['started', 'preview']),
  /** The run that inspects the project (`started` only). */
  runId: Schema.optionalKey(Schema.String),
  /** The message the turn starts with (`started` only). */
  messageId: Schema.optionalKey(Schema.String),
  /** What to do next (`preview` only). */
  hint: Schema.optionalKey(Schema.String),
})

export const instructionsInit = defineOperation({
  id: 'instructions.init',
  kind: 'mutation',
  exposure: ['ui'],
  callsOthersById: ['agent.run', 'threads.get', 'workspace.root'],
  asksAs: 'starts a turn that writes AGENTS.md',
  version: '1',
  description:
    'Starts an agent turn in the thread that inspects the project and writes AGENTS.md at the root of its workspace. When an AGENTS.md already exists it changes nothing and returns a preview naming the file and the opt-in (`overwrite: true`) unless that is given; `overwrite: true` starts the turn that rewrites it. Runs only when the person asked.',
  input: Schema.Struct({
    threadId: Schema.String.annotate({ description: 'The thread to start the turn on; its workspace root holds AGENTS.md.' }),
    overwrite: Schema.optionalKey(Schema.Boolean).annotate({
      description: 'Start the turn to rewrite an existing AGENTS.md. Omitted or false returns the preview and changes nothing; there is no default.',
    }),
  }),
  output: InitOutput,
  error: InstructionsError,
})

/** The instruction operations a CLI may call, in one list: what `notre ops list` shows for this plugin. */
export const operations = [instructionsResolve, instructionsList, instructionsInit] as const
