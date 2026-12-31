import { defineOperation } from '@notrecode/kernel/operation'
import { Diagnostic, fsApplyPatch } from '@notrecode/tools-core/contracts'
import { CodeSource, SourceError, SourceSide, VcsSideMissing, VcsSnapshotFailed } from '@notrecode/workspace/vcs-source-contracts'
import { Schema } from 'effect'

const Positive = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))

/** A formatter or language server that could not start or answer. Internal: the operations report instead of failing. */
export class CodeIntelFailure extends Schema.TaggedError<CodeIntelFailure>()('CodeIntelFailure', {
  message: Schema.String,
  /** The language server or formatter involved, when one was. */
  server: Schema.NullOr(Schema.String),
  hint: Schema.String,
}) {}

export const FormatterSpec = Schema.Struct({
  /** Names the formatter in `formatError`; defaults to `custom`. */
  name: Schema.optionalKey(Schema.String),
  /** Extensions with a leading dot (`.ts`, `.tsx`), matched case-insensitively. */
  extensions: Schema.Array(Schema.String).check(Schema.isMinLength(1)),
  /** argv; `$FILE` is replaced with the file's absolute path. Never run through a shell. */
  command: Schema.Array(Schema.String).check(Schema.isMinLength(1)),
  environment: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
})
export type FormatterSpec = typeof FormatterSpec.Type

const FormatSettings = Schema.Struct({
  /** Defaults to true: formatting is local and fast. */
  enabled: Schema.optionalKey(Schema.Boolean),
  /** Detect oxfmt, prettier, biome, gofmt, rustfmt and ruff from package.json and config files. Defaults to true. */
  detect: Schema.optionalKey(Schema.Boolean),
  /** Kills a formatter that runs longer. Defaults to 10 s. */
  timeoutMs: Schema.optionalKey(Positive),
  /** Extra formatters; they win over a detected one for the same extension. */
  formatters: Schema.optionalKey(Schema.Array(FormatterSpec)),
})

export const LanguageServerSpec = Schema.Struct({
  /** Server family, e.g. `typescript` or `python`. Also the key that makes a configured entry replace the default. */
  language: Schema.String,
  /** Skips this language without removing the entry. */
  disabled: Schema.optionalKey(Schema.Boolean),
  extensions: Schema.optionalKey(Schema.Array(Schema.String).check(Schema.isMinLength(1))),
  /** argv that speaks LSP on stdio. Required for a language without a built-in default. */
  command: Schema.optionalKey(Schema.Array(Schema.String).check(Schema.isMinLength(1))),
  environment: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  /** Sent as `initializationOptions`. */
  initializationOptions: Schema.optionalKey(Schema.Json),
  /** Extension → LSP `languageId`, for servers that distinguish dialects (typescriptreact). */
  languageIds: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
})
export type LanguageServerSpec = typeof LanguageServerSpec.Type

const DiagnosticsSettings = Schema.Struct({
  /** Defaults to true. Servers start lazily, on the first edited file that matches. */
  enabled: Schema.optionalKey(Schema.Boolean),
  /** How long one file waits for `publishDiagnostics` after the change. Defaults to 1500 ms. */
  timeoutMs: Schema.optionalKey(Positive),
  /** How long a server may take to answer `initialize`. Defaults to 5000 ms. */
  startTimeoutMs: Schema.optionalKey(Positive),
  /** Diagnostics kept per tool result, errors first. Defaults to 20. */
  limit: Schema.optionalKey(Positive),
  /** Files per mutation that get checked, so a large patch stays bounded. Defaults to 5. */
  maxFiles: Schema.optionalKey(Positive),
  /** Language servers alive at once; starting one more stops the least recently used. Defaults to 2. */
  maxServers: Schema.optionalKey(Positive),
  /** A server nobody asked for this long is stopped; the next edit starts it again. Defaults to 600000 ms. */
  idleTimeoutMs: Schema.optionalKey(Positive),
})

/** Language servers that navigate a snapshot of a revision (`code.definition` and the rest), apart from the live ones. */
const NavigationSettings = Schema.Struct({
  /** Defaults to true. Servers start lazily, on the first navigation request in a snapshot. */
  enabled: Schema.optionalKey(Schema.Boolean),
  /** Snapshot servers alive at once, on top of `diagnostics.maxServers`; one more stops the least recently used. Defaults to 2. */
  maxServers: Schema.optionalKey(Positive),
  /** Resident memory all snapshot servers may hold together, in MiB; past it the least recently used stops. Defaults to 4096. */
  maxMemoryMb: Schema.optionalKey(Positive),
  /** A snapshot server nobody asked for this long is stopped. Defaults to 600000 ms. */
  idleTimeoutMs: Schema.optionalKey(Positive),
  /** How long one navigation request may take, server start excluded. Defaults to 5000 ms. */
  timeoutMs: Schema.optionalKey(Positive),
})

export const CodeIntelSettings = Schema.Struct({
  /** Decorates tools-core's file mutations (format, then diagnostics). Defaults to true. */
  fileMutations: Schema.optionalKey(Schema.Boolean).annotate({
    description: "Decorates tools-core's file mutations (format, then diagnostics). Defaults to true.",
  }),
  formatting: Schema.optionalKey(FormatSettings),
  diagnostics: Schema.optionalKey(DiagnosticsSettings),
  /** Language servers; an entry with the same `language` replaces that default. */
  servers: Schema.optionalKey(Schema.Array(LanguageServerSpec)).annotate({
    description: 'Language servers; an entry with the same `language` replaces that default.',
  }),
  navigation: Schema.optionalKey(NavigationSettings).annotate({
    description: 'Language servers that navigate a snapshot of a revision: enable, pool size, memory cap, idle timeout and request timeout.',
  }),
  /** Language whose server answers `code.symbols`. Defaults to `typescript`. */
  symbolsLanguage: Schema.optionalKey(Schema.String).annotate({ description: 'Language whose server answers `code.symbols`. Defaults to `typescript`.' }),
})
export type CodeIntelSettings = typeof CodeIntelSettings.Type

export const Unchecked = Schema.Struct({
  file: Schema.String,
  /** Why no server answered: no server for the extension, a binary that could not start, or the bounded wait running out. */
  reason: Schema.String,
})
export type Unchecked = typeof Unchecked.Type

export const codeDiagnostics = defineOperation({
  id: 'code.diagnostics',
  kind: 'query',
  description:
    'Language-server diagnostics for workspace files, so errors are visible without a full typecheck: opens the files, changes nothing and waits a bounded time for each server. Starts the matching server lazily (a local `typescript-language-server`, `tsgo --lsp` or `tsrs --lsp`, or the configured command). Diagnostics are sorted errors first and capped; `unchecked` says which files no server answered for and why. Requires a file mutation tool or an explicit call: it spends machine time on language servers.',
  input: Schema.Struct({
    paths: Schema.Array(Schema.String).check(Schema.isMinLength(1)),
    /** Overrides the configured per-file wait for `publishDiagnostics`. */
    timeoutMs: Schema.optionalKey(Positive),
  }),
  output: Schema.Struct({
    diagnostics: Schema.Array(Diagnostic),
    /** Files a server answered for, even when it found nothing. */
    checked: Schema.Array(Schema.String),
    unchecked: Schema.Array(Unchecked),
    /** Diagnostics past the cap were dropped. */
    truncated: Schema.Boolean,
  }),
})

export const symbolKinds = [
  'file',
  'module',
  'namespace',
  'package',
  'class',
  'method',
  'property',
  'field',
  'constructor',
  'enum',
  'interface',
  'function',
  'variable',
  'constant',
  'string',
  'number',
  'boolean',
  'array',
  'object',
  'key',
  'null',
  'enumMember',
  'struct',
  'event',
  'operator',
  'typeParameter',
] as const

const SymbolKind = Schema.Literals(symbolKinds)

export const CodeSymbol = Schema.Struct({
  name: Schema.String,
  kind: SymbolKind,
  /** Workspace-relative, `/`-separated. */
  file: Schema.String,
  /** 1-based. */
  line: Positive,
  /** 1-based. */
  col: Positive,
  container: Schema.NullOr(Schema.String),
})
export type CodeSymbol = typeof CodeSymbol.Type

export const codeSymbols = defineOperation({
  id: 'code.symbols',
  kind: 'query',
  description:
    'Searches workspace symbols through the language server (LSP `workspace/symbol`): functions, types, classes and variables matching `query`, with their file, 1-based line and column. `servers` names the servers asked; `note` explains an empty result (usually no language server). Starts the server lazily.',
  input: Schema.Struct({
    query: Schema.String,
    /** Maximum symbols returned. Defaults to 20. */
    limit: Schema.optionalKey(Positive),
    timeoutMs: Schema.optionalKey(Positive),
  }),
  output: Schema.Struct({
    symbols: Schema.Array(CodeSymbol),
    servers: Schema.Array(Schema.String),
    truncated: Schema.Boolean,
    note: Schema.NullOr(Schema.String),
  }),
})

const DiffCount = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

/** One file of a previewed language-server edit, with the diff the caller reviews before applying. */
export const EditFile = Schema.Struct({
  /** Workspace-relative, `/`-separated. */
  path: Schema.String,
  action: Schema.Literals(['add', 'update', 'delete']),
  /** The path a rename moves this file to; null when it stays. */
  movedTo: Schema.NullOr(Schema.String),
  diff: Schema.String,
  additions: DiffCount,
  deletions: DiffCount,
})
export type EditFile = typeof EditFile.Type

/** Why one part of a language-server edit cannot be applied safely; any refusal makes the whole edit unappliable. */
export const EditRefusal = Schema.Struct({
  /** Workspace-relative, `/`-separated; null when no single file is at fault. */
  path: Schema.NullOr(Schema.String),
  reason: Schema.String,
})
export type EditRefusal = typeof EditRefusal.Type

/**
 * What a rename or code action would change, before anything is written. `editHash` is null when the edit is refused or
 * changes nothing, so an apply operation cannot run it; otherwise it pins the exact planned text the apply re-checks.
 */
export const EditPreview = Schema.Struct({
  files: Schema.Array(EditFile),
  refused: Schema.Array(EditRefusal),
  editHash: Schema.NullOr(Schema.String),
  /** True when the edit deletes a file: the apply then needs `allowDelete: true`. */
  deletes: Schema.Boolean,
})
export type EditPreview = typeof EditPreview.Type

/** A rename or code action that could not be applied, with the reason and the recovery path. */
export class CodeEditFailed extends Schema.TaggedError<CodeEditFailed>()('CodeEditFailed', {
  reason: Schema.Literals(['no-server', 'nothing', 'refused', 'stale', 'not-found', 'deletes', 'patch-failed']),
  message: Schema.String,
  hint: Schema.String,
}) {}

/** 1-based target: `col` counts UTF-16 units, so it equals the JavaScript string index + 1. */
const TargetFields = {
  path: Schema.String,
  line: Positive,
  col: Positive,
} as const

const RefactorOutput = Schema.Struct({
  preview: EditPreview,
  servers: Schema.Array(Schema.String),
  note: Schema.NullOr(Schema.String),
})

const ActionItem = Schema.Struct({
  title: Schema.String,
  kind: Schema.NullOr(Schema.String),
  preferred: Schema.Boolean,
  applicable: Schema.Boolean,
  /** Why the action cannot be applied; null when it can. */
  reason: Schema.NullOr(Schema.String),
  preview: Schema.NullOr(EditPreview),
})

export const codeRenamePreview = defineOperation({
  id: 'code.renamePreview',
  kind: 'query',
  description:
    'Previews a language-server rename without changing anything: asks the server for the workspace edit that renames the symbol at a 1-based line and column (UTF-16 units) and answers the per-file changes with an `editHash` instead of writing. Read `files` and `refused` first, then pass the `editHash` to `code.rename`. `refused` says why an edit cannot be applied safely (a stale document version, overlapping edits, CRLF line endings, a path outside the workspace); `editHash` is null then, so nothing can be applied. `note` explains an empty answer, usually no language server or a server without rename support. Starts the matching server lazily.',
  input: Schema.Struct({
    ...TargetFields,
    newName: Schema.String.check(Schema.isMinLength(1)),
    timeoutMs: Schema.optionalKey(Positive),
  }),
  output: RefactorOutput,
})

export const codeRename = defineOperation({
  id: 'code.rename',
  kind: 'mutation',
  description:
    'Runs only when the person asked for the rename. Applies a language-server rename through `fs.applyPatch`, so the permission mode, checkpoints, format and diagnostics finalizers and the workspace changes all see it as one file change. It previews nothing: call `code.renamePreview` first, review its per-file changes, then pass the `editHash` it returned; a workspace that changed since then is refused with reason `stale` instead of applying a stale edit. `allowDelete` is required when the preview says `deletes`, because the edit removes a file; without it the call fails with reason `deletes`. Rename support comes from the language server; the matching server starts lazily.',
  input: Schema.Struct({
    ...TargetFields,
    newName: Schema.String.check(Schema.isMinLength(1)),
    /** The `editHash` from `code.renamePreview`; a different one is refused as stale. */
    editHash: Schema.String,
    /** Required when the preview says `deletes`: never assumed. */
    allowDelete: Schema.optionalKey(Schema.Boolean),
    timeoutMs: Schema.optionalKey(Positive),
  }),
  output: fsApplyPatch.output,
  error: CodeEditFailed,
})

export const codeActions = defineOperation({
  id: 'code.actions',
  kind: 'query',
  description:
    'Lists the language-server code actions for a position (1-based line and column, UTF-16 units), optionally restricted to `only` kinds: quickfixes, organizes and refactors, each with a per-file changes preview and an `applicable` flag. Changes nothing, so it is the review step before `code.applyAction`. An action that cannot be applied says why in `reason`: servers also send bare commands notrecode never executes, disabled actions, and edits that resolve to nothing. `note` explains an empty answer, usually no language server. Starts the matching server lazily.',
  input: Schema.Struct({
    ...TargetFields,
    /** End of the selection; defaults to the caret at `line`/`col`. */
    endLine: Schema.optionalKey(Positive),
    endCol: Schema.optionalKey(Positive),
    /** Restrict to these code-action kinds (`quickfix`, `source.organizeImports`, …). */
    only: Schema.optionalKey(Schema.Array(Schema.String)),
    /** Maximum actions returned. Defaults to 20. */
    limit: Schema.optionalKey(Positive),
    timeoutMs: Schema.optionalKey(Positive),
  }),
  output: Schema.Struct({
    actions: Schema.Array(ActionItem),
    servers: Schema.Array(Schema.String),
    note: Schema.NullOr(Schema.String),
  }),
})

export const codeApplyAction = defineOperation({
  id: 'code.applyAction',
  kind: 'mutation',
  description:
    'Runs only when the person asked for the code action. Applies one action listed by `code.actions` through `fs.applyPatch`, so the permission mode, checkpoints, format and diagnostics finalizers and the workspace changes all see it as one file change. It previews nothing: call `code.actions` first, review the chosen action and its preview, then pass the same `title` and the `editHash` of that preview; a workspace that changed since then is refused with reason `stale`. `allowDelete` is required when the preview says `deletes`, because the action removes a file; without it the call fails with reason `deletes`. A title `code.actions` no longer lists fails with reason `not-found`.',
  input: Schema.Struct({
    ...TargetFields,
    endLine: Schema.optionalKey(Positive),
    endCol: Schema.optionalKey(Positive),
    only: Schema.optionalKey(Schema.Array(Schema.String)),
    /** The action title exactly as `code.actions` reported it. */
    title: Schema.String.check(Schema.isMinLength(1)),
    /** The `editHash` from the chosen action's preview; a different one is refused as stale. */
    editHash: Schema.String,
    /** Required when the preview says `deletes`: never assumed. */
    allowDelete: Schema.optionalKey(Schema.Boolean),
    timeoutMs: Schema.optionalKey(Positive),
  }),
  output: fsApplyPatch.output,
  error: CodeEditFailed,
})

/**
 * A place in one side of a source, the position contract every navigation operation takes: 1-based `line`, and `col`
 * in UTF-16 units (the JavaScript string index + 1), as LSP counts them.
 */
const PositionFields = {
  source: CodeSource,
  side: SourceSide.annotate({ description: 'Which side of the source: `base` is what the change started from, `head` what it made.' }),
  path: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(4_096)).annotate({
    description: 'A file, relative to the repository root, `/`-separated.',
  }),
  line: Positive,
  col: Positive.annotate({ description: '1-based column in UTF-16 units: the JavaScript string index + 1.' }),
  timeoutMs: Schema.optionalKey(Positive),
} as const

/**
 * What every navigation answer says besides its result: the commit it is true at, whether dependency folders differed
 * (`partial`), the servers asked, and why it is empty (`note`) with the one next step (`hint`).
 */
const NavigationFields = {
  commitId: Schema.String,
  side: SourceSide,
  /** Answers may point at other dependency versions than the commit's (the snapshot's lockfile differs), or a workspace package's lines came from the live checkout. */
  partial: Schema.Boolean,
  servers: Schema.Array(Schema.String),
  /** Why the answer is empty or incomplete: no server for the language, a server without the feature, untrusted code. */
  note: Schema.NullOr(Schema.String),
  /** The next step for `note`, a command or a setting (`notre vcs source trust …`); null when there is none. */
  hint: Schema.NullOr(Schema.String),
} as const

/** A range in a file of the snapshot, or outside it (a library's declaration file). */
export const CodeLocation = Schema.Struct({
  /** Relative to the repository root when `external` is false; otherwise absolute, as the server named it. */
  path: Schema.String,
  /** The location is outside the repository (`lib.d.ts`, a dependency): the viewer shows it read-only or not at all. */
  external: Schema.Boolean,
  line: Positive,
  col: Positive,
  endLine: Positive,
  endCol: Positive,
})
export type CodeLocation = typeof CodeLocation.Type

const NavigationError = Schema.Union([...SourceError.members, VcsSideMissing, VcsSnapshotFailed])

export const codeDefinition = defineOperation({
  id: 'code.definition',
  kind: 'query',
  exposure: ['ui'],
  description:
    "Where the symbol at a position of one side of a source is defined (LSP `textDocument/definition`), read at that side's commit: a thread's changes, a revision, a range, a pull request or a file at a revision, never the moving working copy. Positions are 1-based, columns in UTF-16 units. `partial` says dependency versions may differ; `note` and `hint` explain an empty answer (no server, untrusted code). Starts the matching server lazily in a snapshot of the commit. Read-only.",
  input: Schema.Struct(PositionFields),
  output: Schema.Struct({ ...NavigationFields, locations: Schema.Array(CodeLocation) }),
  error: NavigationError,
})

/** The references in one file, in file order. */
export const CodeReferenceFile = Schema.Struct({
  path: Schema.String,
  external: Schema.Boolean,
  references: Schema.Array(
    Schema.Struct({
      line: Positive,
      col: Positive,
      endLine: Positive,
      endCol: Positive,
      /** The line's text, trimmed and cut at 200 characters, so a list reads without opening the file. */
      preview: Schema.String,
    }),
  ),
})
export type CodeReferenceFile = typeof CodeReferenceFile.Type

export const codeReferences = defineOperation({
  id: 'code.references',
  kind: 'query',
  exposure: ['ui'],
  description:
    "Every reference to the symbol at a position of one side of a source (LSP `textDocument/references`), grouped by file, read at that side's commit. Positions are 1-based, columns in UTF-16 units. Capped: `truncated` says more were found than `limit`. `partial`, `note` and `hint` as for `code.definition`. Starts the matching server lazily in a snapshot of the commit. Read-only.",
  input: Schema.Struct({
    ...PositionFields,
    /** Count the declaration as a reference. Defaults to true. */
    includeDeclaration: Schema.optionalKey(Schema.Boolean).annotate({
      description: 'Count the declaration as a reference. Defaults to true.',
    }),
    /** Most references returned. Defaults to 500. */
    limit: Schema.optionalKey(Positive),
  }),
  output: Schema.Struct({ ...NavigationFields, files: Schema.Array(CodeReferenceFile), total: Schema.Int, truncated: Schema.Boolean }),
  error: NavigationError,
})

export const codeHover = defineOperation({
  id: 'code.hover',
  kind: 'query',
  exposure: ['ui'],
  description:
    "The language server's hover card for a position of one side of a source (LSP `textDocument/hover`): the symbol's type or signature and its documentation, as Markdown, read at that side's commit. Positions are 1-based, columns in UTF-16 units. `markdown` is null when the server has nothing there. Starts the matching server lazily in a snapshot of the commit. Read-only.",
  input: Schema.Struct(PositionFields),
  output: Schema.Struct({
    ...NavigationFields,
    markdown: Schema.NullOr(Schema.String),
    /** The span the card is about; null when the server named none. */
    range: Schema.NullOr(Schema.Struct({ line: Positive, col: Positive, endLine: Positive, endCol: Positive })),
  }),
  error: NavigationError,
})

export interface CodeOutlineSymbol {
  readonly name: string
  readonly kind: (typeof symbolKinds)[number]
  readonly detail: string | null
  readonly line: number
  readonly col: number
  readonly endLine: number
  readonly children: ReadonlyArray<CodeOutlineSymbol>
}

/** One symbol of a file's outline and the symbols it contains. */
export const CodeOutlineSymbol: Schema.Codec<CodeOutlineSymbol> = Schema.Struct({
  name: Schema.String,
  kind: SymbolKind,
  detail: Schema.NullOr(Schema.String),
  line: Positive,
  col: Positive,
  endLine: Positive,
  children: Schema.Array(Schema.suspend((): Schema.Codec<CodeOutlineSymbol> => CodeOutlineSymbol)),
})

export const codeOutline = defineOperation({
  id: 'code.outline',
  kind: 'query',
  exposure: ['ui'],
  description:
    "The outline of one file of one side of a source (LSP `textDocument/documentSymbol`): its classes, functions, methods and the rest, nested, each with its 1-based line and column (UTF-16 units), read at that side's commit. `note` and `hint` explain an empty outline. Starts the matching server lazily in a snapshot of the commit. Read-only.",
  input: Schema.Struct({
    source: PositionFields.source,
    side: PositionFields.side,
    path: PositionFields.path,
    timeoutMs: PositionFields.timeoutMs,
  }),
  output: Schema.Struct({ ...NavigationFields, symbols: Schema.Array(CodeOutlineSymbol) }),
  error: NavigationError,
})

/** The navigation operations on the position contract (slice 2), served by `navigation.ts`. */
const codeNavigationOperations = [codeDefinition, codeReferences, codeHover, codeOutline] as const

export const codeIntelOperations = [
  codeDiagnostics,
  codeSymbols,
  codeRenamePreview,
  codeRename,
  codeActions,
  codeApplyAction,
  ...codeNavigationOperations,
] as const

/** Defaults shared by the plugin and its operations. */
export const defaults = {
  formatTimeoutMs: 10_000,
  diagnosticsTimeoutMs: 3_000,
  startTimeoutMs: 5_000,
  maxServers: 2,
  idleTimeoutMs: 600_000,
  diagnosticsLimit: 20,
  diagnosticsMaxFiles: 5,
  symbolsLimit: 20,
  symbolsLanguage: 'typescript',
  refactorTimeoutMs: 10_000,
  diffLines: 200,
  navigationMaxServers: 2,
  navigationMaxMemoryMb: 4_096,
  navigationIdleTimeoutMs: 600_000,
  navigationTimeoutMs: 5_000,
  referencesLimit: 500,
} as const
