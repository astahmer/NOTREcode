import { defineOperation } from '@notrecode/kernel/operation'
import { Effect, Schema } from 'effect'

/**
 * Declared project checks (typecheck, lint, test…) run on demand or after an agent turn, each run stored as a receipt:
 * "done means checks passed" is a query reviews, backlog and goals can require. Ported from `@dshfiles/project-checks`
 * 0.1.0 (trusted actions, completion receipts, verify-before-complete) and `@dshfiles/test-runs` 0.1.0 (the Vitest
 * results card), MIT, astahmer/dshfiles; reimplemented on NOTREcode operations.
 */

const maxChecks = 32

const CheckId = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,31}$/))

/** One declared check: an executable and its arguments, run without a shell in the thread's workspace. */
export const CheckDefinition = Schema.Struct({
  id: CheckId.annotate({ description: 'Short id, lower-case letters, digits and dashes: `typecheck`, `lint`, `test`.' }),
  label: Schema.optionalKey(Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(80))),
  command: Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(2_048)).annotate({
    description: 'The executable (on PATH or absolute). No shell: pass arguments in `args`.',
  }),
  args: Schema.optionalKey(Schema.Array(Schema.String.check(Schema.isMaxLength(2_048))).check(Schema.isMaxLength(64))),
  /** A directory under the workspace root to run in; default the root. */
  cwd: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(1_024))),
  /** Killed after this long and recorded `timed-out`. Default 120 000 ms. */
  timeoutMs: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1_000, maximum: 1_800_000 }))),
  /** Counts for "done means checks passed". Default true. */
  required: Schema.optionalKey(Schema.Boolean),
  /**
   * The same command's full fixed argv for rerunning this check on its own, one test file at a time (a Vitest
   * `run --maxWorkers=1 --no-file-parallelism …`): what `checks.run` with `isolatedTimeoutChecks` runs, so a check whose
   * only failures were the runner's per-test watchdog can be told apart from a real red. Absent means this check cannot
   * be rerun in isolation.
   */
  timeoutRerunArgs: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isMaxLength(2_048)))
      .check(Schema.isMaxLength(64))
      .annotate({ description: 'Full argv of the same command for an isolated rerun (e.g. vitest run --maxWorkers=1).' }),
  ),
  /**
   * The repository paths this check covers (`pkg`, `apps/cli`): with a changed-path set, only a check whose paths one of
   * them touches runs. Absent or empty means always required. Whole segments, no globs.
   */
  paths: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isMaxLength(1_024)))
      .check(Schema.isMaxLength(32))
      .annotate({ description: 'Paths this check covers (prefix on whole segments); absent or empty means always run.' }),
  ),
})
export type CheckDefinition = typeof CheckDefinition.Type

/**
 * `off`: checks run only when asked. `report`: the declared checks run when an agent turn is about to stop and the
 * receipt is recorded. `verify`: same, and failing required checks keep the turn going once with what failed.
 */
export const AfterTurn = Schema.Literals(['off', 'report', 'verify'])
export type AfterTurn = typeof AfterTurn.Type

/** `plugins.builtin.project-checks.config`; a trusted project's `.notrecode/config.json` declares its own checks. */
export const ProjectChecksOptions = Schema.Struct({
  checks: Schema.optionalKey(
    Schema.Array(CheckDefinition)
      .annotate({ description: "The project's checks: [{ id, command, args?, cwd?, timeoutMs?, required? }], run without a shell in the thread workspace." })
      .check(Schema.isMaxLength(maxChecks))
      .check(
        Schema.makeFilter(checks => (new Set(checks.map(check => check.id)).size === checks.length ? undefined : 'check ids must be unique'), {
          description: 'unique check ids',
        }),
      ),
  ),
  /** Default `off`: running checks after every turn spends machine time. */
  afterTurn: Schema.optionalKey(
    AfterTurn.annotate({ description: 'off (default), report (run when a turn stops) or verify (also keep a failing turn going once).' }),
  ),
  /** Bytes of each check's output kept (its tail) so an agent can read what failed. Default 4000, 0 keeps none. */
  outputTail: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 65_536 })).annotate({
      description: "Bytes of each check's output kept in the receipt. Default 4000.",
    }),
  ),
  /** Check runs one server runs at once through `checks.run`; one more is refused with where to run it instead. Default 2. */
  maxConcurrentRuns: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 64 })).annotate({
      description: 'Check runs at once through checks.run; one more is refused and named the fleet runner. Default 2.',
    }),
  ),
  /** Receipts kept per thread; older ones are pruned. Default 200. */
  historyLimit: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10_000 })).annotate({ description: 'Receipts kept per thread. Default 200.' }),
  ),
  /**
   * Operations that need a passing, current receipt for their thread (for example `backlog.done`, `reviews.accept`,
   * `goals.complete`); an agent's call is refused with how to run the checks. Default none.
   */
  requireFor: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isPattern(/^[a-z][\w.-]*$/)))
      .check(Schema.isMaxLength(32))
      .annotate({ description: 'Operations an agent may call only with a passing, current receipt (backlog.done, reviews.accept…).' }),
  ),
})
export type ProjectChecksOptions = typeof ProjectChecksOptions.Type

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

const CheckStatus = Schema.Literals(['passed', 'failed', 'timed-out', 'error'])
type CheckStatus = typeof CheckStatus.Type

/** Most diff lines one failure keeps. */
export const maxDiffLines = 40
/** Most code-excerpt lines one failure keeps. */
export const maxExcerptLines = 7
/** Most characters one kept line has (a message keeps its 500). */
export const maxLineChars = 200
/** Most per-file result lines one summary keeps. */
export const maxFileResults = 200
/** Most tests one file result keeps. */
export const maxCasesPerFile = 200
/** Most further stack frames one failure keeps. */
export const maxFrames = 8

/** One line of an expected/actual diff: `expected` (`-`), `actual` (`+`) or unchanged `context`. */
export const DiffLine = Schema.Struct({ kind: Schema.Literals(['expected', 'actual', 'context']), text: Schema.String })
export type DiffLine = typeof DiffLine.Type

/** One line of the code excerpt around the failing line; `failing` is the line the reporter's location pointed at. */
export const ExcerptLine = Schema.Struct({ line: Count, text: Schema.String, failing: Schema.Boolean })
export type ExcerptLine = typeof ExcerptLine.Type

/** One test of a file as a reporter listed it: the suites it sits under, its status and its own duration. */
export const TestCaseResult = Schema.Struct({
  name: Schema.String,
  /** The `describe` blocks the test sits under, outermost first; empty when the reporter named none. */
  suites: Schema.Array(Schema.String),
  status: Schema.Literals(['passed', 'failed', 'skipped', 'timeout']),
  /** The test's own duration; null when the reporter printed none (a skipped test, or a failure with no timing). */
  durationMs: Schema.NullOr(Count),
})
export type TestCaseResult = typeof TestCaseResult.Type

/** One file line the reporter printed (`✓ src/x.test.ts (4 tests | 1 failed) 33ms`), with its own tallies and duration. */
export const TestFileResult = Schema.Struct({
  file: Schema.String,
  status: Schema.Literals(['passed', 'failed', 'skipped']),
  tests: Count,
  failed: Count,
  skipped: Count,
  durationMs: Schema.NullOr(Count),
  /** The tests the reporter listed for this file, redacted and cut to `maxCasesPerFile`; absent when it listed none. */
  cases: Schema.optionalKey(Schema.Array(TestCaseResult)),
})
export type TestFileResult = typeof TestFileResult.Type

/** One failing test as the reporter printed it. */
export const TestFailure = Schema.Struct({
  file: Schema.String,
  name: Schema.String,
  message: Schema.String,
  location: Schema.NullOr(Schema.String),
  /** The expected/actual diff, redacted and cut to `maxDiffLines`; a receipt stored before this field decodes as none. */
  diff: Schema.Array(DiffLine).pipe(Schema.withDecodingDefaultKey(Effect.succeed<ReadonlyArray<DiffLine>>([]))),
  /** The code excerpt around the failing line, redacted and cut to `maxExcerptLines`; older receipts decode as none. */
  excerpt: Schema.Array(ExcerptLine).pipe(Schema.withDecodingDefaultKey(Effect.succeed<ReadonlyArray<ExcerptLine>>([]))),
  /** The message lines after the error's first line, redacted and cut to 500 characters; absent when there are none. */
  hint: Schema.optionalKey(Schema.String),
  /** Further stack frames (`path:line:col`) beyond the failing location, redacted and cut to `maxFrames`; absent when none. */
  frames: Schema.optionalKey(Schema.Array(Schema.String)),
})
export type TestFailure = typeof TestFailure.Type

/** What a test reporter's summary said; null when the output was not a recognised report. */
export const TestSummary = Schema.Struct({
  reporter: Schema.Literal('vitest'),
  files: Schema.Struct({ passed: Count, failed: Count, skipped: Count, total: Count }),
  tests: Schema.Struct({ passed: Count, failed: Count, skipped: Count, total: Count }),
  failures: Schema.Array(TestFailure),
  /** Every file the reporter printed a line for, cut to `maxFileResults`; older receipts decode as none. */
  byFile: Schema.Array(TestFileResult).pipe(Schema.withDecodingDefaultKey(Effect.succeed<ReadonlyArray<TestFileResult>>([]))),
  /**
   * Present only when the report proves the run's whole failed tally was the runner's own per-test watchdog: a complete
   * report, a nonzero failed tally covered exactly by unique named failure blocks, no failed suite/setup/teardown or
   * unhandled error, no truncated stream, and every failure led by `TestTimeoutError`. Evidence that a rerun alone may
   * explain the red; never a pass. Absent on every receipt that does not prove it.
   */
  timeoutOnly: Schema.optionalKey(Schema.Literal(true)),
})
export type TestSummary = typeof TestSummary.Type

export const CheckResult = Schema.Struct({
  checkId: Schema.String,
  label: Schema.String,
  status: CheckStatus,
  required: Schema.Boolean,
  exitCode: Schema.NullOr(Schema.Int),
  startedAt: Count,
  durationMs: Count,
  /** The last `outputTail` bytes of stdout and stderr, interleaved by stream. */
  output: Schema.String,
  tests: Schema.NullOr(TestSummary),
  /**
   * Set when this check ran the project's configured `timeoutRerunArgs` instead of its `args`: an isolated rerun the
   * caller asked for, recorded so nobody reads it as the check's normal command.
   */
  isolation: Schema.optionalKey(Schema.Literal('isolated')),
})
export type CheckResult = typeof CheckResult.Type

/**
 * What asked for a run: a person or an agent calling `checks.run` (`manual`), the agent loop's after-turn verification
 * (`after-turn`), or the integration queue's gate, which runs the checks itself to land, refuse or bisect a batch
 * (`integration-queue`). Read from the trusted in-process caller, never from `checks.run`'s input.
 */
export const RunTrigger = Schema.Literals(['manual', 'after-turn', 'integration-queue'])

/** A receipt: which checks ran, on which revision, and how each ended. */
export const CheckRun = Schema.Struct({
  id: Schema.String,
  threadId: Schema.NullOr(Schema.String),
  root: Schema.String,
  /** The workspace's commit when the run started (`workspaces.revision`); null without a VCS plugin. */
  revision: Schema.NullOr(Schema.String),
  trigger: RunTrigger,
  by: Schema.String,
  startedAt: Count,
  durationMs: Count,
  /** `passed` only when every required check passed. */
  status: Schema.Literals(['passed', 'failed']),
  /**
   * The checks this run did not run because none of their `paths` was in the changed set. Recorded on the receipt, so a
   * skip is visible (`notre checks get`) instead of indistinguishable from a check that never existed.
   */
  skipped: Schema.Array(Schema.Struct({ checkId: Schema.String, reason: Schema.Literal('path') })).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed<ReadonlyArray<{ readonly checkId: string; readonly reason: 'path' }>>([])),
  ),
  summary: Schema.String,
  results: Schema.Array(CheckResult),
})
export type CheckRun = typeof CheckRun.Type

export class NoChecksDeclared extends Schema.TaggedError<NoChecksDeclared>()('NoChecksDeclared', { message: Schema.String, hint: Schema.String }) {}

export class CheckRunNotFound extends Schema.TaggedError<CheckRunNotFound>()('CheckRunNotFound', { message: Schema.String, hint: Schema.String }) {}

/**
 * The receipt id cannot name one receipt: shorter than the prefix `notre checks runs` prints, or a prefix several
 * receipts share. Every command that takes a receipt id accepts the first 8+ characters of it.
 */
export class CheckRunIdInvalid extends Schema.TaggedError<CheckRunIdInvalid>()('CheckRunIdInvalid', {
  /** What the caller passed, trimmed. */
  id: Schema.String,
  reason: Schema.Literals(['too-short', 'ambiguous']),
  /** The receipts the prefix matches, newest first; empty when the prefix is too short to look one up. */
  matches: Schema.Array(Schema.String),
  message: Schema.String,
  hint: Schema.String,
}) {}

export class ChecksStorageFailure extends Schema.TaggedError<ChecksStorageFailure>()('ChecksStorageFailure', { message: Schema.String, hint: Schema.String }) {}

export class CheckWorkspaceUnavailable extends Schema.TaggedError<CheckWorkspaceUnavailable>()('CheckWorkspaceUnavailable', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/**
 * `checks.run` was asked to rerun a check in isolation it cannot rerun that way: the id is not declared, the changed-path
 * set left it out, or its definition has no `timeoutRerunArgs`. Refused before any command runs.
 */
export class CheckIsolationUnavailable extends Schema.TaggedError<CheckIsolationUnavailable>()('CheckIsolationUnavailable', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/**
 * `checks.run` refused because `maxConcurrentRuns` runs are already in flight on this server: the orchestrator host stays
 * usable (owner, 2026-12-16: "stop overloading the m4"). Refused before any command runs.
 */
export class ChecksBusy extends Schema.TaggedError<ChecksBusy>()('ChecksBusy', {
  running: Schema.Int,
  max: Schema.Int,
  message: Schema.String,
  hint: Schema.String,
}) {}

const ChecksError = Schema.Union([
  ChecksBusy,
  NoChecksDeclared,
  CheckRunNotFound,
  CheckRunIdInvalid,
  ChecksStorageFailure,
  CheckWorkspaceUnavailable,
  CheckIsolationUnavailable,
])

/**
 * Which unit test files a change has to run, or why the records cannot answer it.
 *
 * `Selected.files` are the files to run; `recorded` counts the ones the record knows, and `unrecorded` names the ones
 * that run only because no record exists for them (Vitest's own rule: a test file without a record always runs). An
 * empty `files` is the one answer that runs nothing: the change touches no unit test file and no module one loaded, and
 * the checkout has none of the tree guards.
 * `added` names what the answer carries that no recorded import edge can: `table-readers`, the files that read a
 * contribution table (a plugin's command, a generated index, a features list), selected from the shape of the change.
 * `tree-guards`: the files that check the tree by reading it (`tree-guards.ts`), selected for every change.
 * `path-readers`: the files whose source names an image, a plan or research note, or a manifest the change edited.
 * `folder-loaders`: the files that loaded a module in an added module's folder.
 * `capture-readers`: the capture-freshness check, for a changed picture or capture stamp.
 * `lockfile-consumers`: the unit files of the importers a lockfile edit reaches, and the files that loaded their modules.
 * `package-consumers`: the same for a workspace package whose manifest moved more than inert fields.
 * `tsconfig-scope`: for a tsconfig edit that moved only `include`, `exclude` or `files`, the files that are or load a path under a moved entry.
 * `traced-readers`: the files that read, listed or probed a changed path on main's traced run (`tooling/vitest/trace-reads.ts`).
 * `package-fallback`: for a data path no trace names, the files that name it in code and the traced readers and listers of its folder (never its package); `fallbacks` lists those paths.
 * `inert`: the changed paths that select nothing, and why: `comment-only`, a source edit that only moved comments or
 * whitespace (`comment-only.ts`); `docs-only`, a note or evidence file no trace names a reader for, which would otherwise
 * fall back to its owning package.
 * `carried`: the files only an import selected whose pass main's recording run still vouches for: every module they
 * loaded is the same text at head, or keeps the skeleton and every function they executed (`function-carry.ts`).
 * `why`: per selected file, the rule and the changed path that put it there (`changed <path>`, `imports <path>`,
 * `unrecorded`, `tree-guard`, `joins <operation>`, `runs <program>`, `traced <path>`, `marks <paths>`, `fallback <path>`, …), so a selection can be audited file by file.
 * `deferred`: what a budgeted answer (`test-budget.ts`) leaves out, with their recorded
 * seconds, the files over the per-file cap (`slow`) and the budget it was cut to; `files` is then what the gate runs.
 * `unrelated`: the files only an import selected that no moved name reaches (`related.ts`), and their recorded seconds.
 * They are neither in `files` nor in `deferred`.
 * `far`: the files that stay although no written import, however long the chain, connects them to the change: they loaded it
 * through a computed `import()`, as every test that boots the built-in plugins does. A budget runs them last.
 * `close`: the direct tests, whatever else selected them: 1 or 2 written imports from a changed module (2 also for running a
 * changed program), 3 for only calling an operation the change starts or stops contributing to. A budget runs them early.
 * `direct`: what a budgeted answer did with them: how many the change has, their recorded seconds, the ones left out
 * (nearest first) and the ones whose recorded time nobody knows, which `seconds` leaves out.
 * `estimate`: a wall-bounded answer's split over the test hosts by duration, and the wall time it predicts.
 * `bounded`: the answer the record could not carry (what `Full` names), cut to the budget instead of the whole project:
 * the touched files and the tree guards first, the rest deferred with their reasons.
 * `Full` names why the answer is the whole `unit` project, and the paths that decided it.
 */
export const Selection = Schema.Union([
  Schema.TaggedStruct('Selected', {
    files: Schema.Array(Schema.String),
    recorded: Schema.Number,
    unrecorded: Schema.Array(Schema.String),
    added: Schema.optionalKey(
      Schema.Array(
        Schema.Literals([
          'table-readers',
          'tree-guards',
          'path-readers',
          'folder-loaders',
          'capture-readers',
          'web-build-readers',
          'lockfile-consumers',
          'package-consumers',
          'tsconfig-scope',
          'traced-readers',
          'package-fallback',
        ]),
      ),
    ),
    fallbacks: Schema.optionalKey(Schema.Array(Schema.String)),
    why: Schema.optionalKey(Schema.Record(Schema.String, Schema.Array(Schema.String))),
    inert: Schema.optionalKey(Schema.Array(Schema.Struct({ path: Schema.String, why: Schema.Literals(['comment-only', 'docs-only']) }))),
    carried: Schema.optionalKey(Schema.Array(Schema.String)),
    deferred: Schema.optionalKey(
      Schema.Struct({
        files: Schema.Array(Schema.String),
        seconds: Schema.Number,
        slow: Schema.Array(Schema.String),
        budgetSeconds: Schema.Number,
        refill: Schema.optionalKey(Schema.Array(Schema.String)),
      }),
    ),
    unrelated: Schema.optionalKey(Schema.Struct({ files: Schema.Array(Schema.String), seconds: Schema.Number })),
    far: Schema.optionalKey(Schema.Array(Schema.String)),
    close: Schema.optionalKey(Schema.Record(Schema.String, Schema.Literals([1, 2, 3]))),
    direct: Schema.optionalKey(
      Schema.Struct({
        count: Schema.Number,
        seconds: Schema.Number,
        left: Schema.Array(Schema.String),
        untimed: Schema.Array(Schema.String),
      }),
    ),
    estimate: Schema.optionalKey(
      Schema.Struct({
        wallSeconds: Schema.Number,
        hosts: Schema.Array(Schema.Struct({ name: Schema.String, workers: Schema.Number, files: Schema.Number, seconds: Schema.Number })),
      }),
    ),
    bounded: Schema.optionalKey(
      Schema.Struct({ reason: Schema.Literals(['toolchain', 'added', 'deleted', 'no-record', 'unrecorded-input']), paths: Schema.Array(Schema.String) }),
    ),
  }),
  Schema.TaggedStruct('Full', {
    reason: Schema.Literals(['toolchain', 'added', 'deleted', 'no-record', 'unrecorded-input']),
    paths: Schema.Array(Schema.String),
    /** A toolchain path refuses the answer, not what is known: the reasons of the files the record connects to the change. */
    why: Schema.optionalKey(Schema.Record(Schema.String, Schema.Array(Schema.String))),
  }),
])
export type Selection = typeof Selection.Type

/** The selector could not read the change, the record or Vitest's answer: the caller must run the whole project. */
export class TestSelectFailed extends Schema.TaggedError<TestSelectFailed>()('TestSelectFailed', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** A selection and what it was read from: which checkout answered, the revision the change was read against, the paths it changed. */
export const TestSelection = Schema.Struct({ root: Schema.String, base: Schema.String, changed: Schema.Array(Schema.String), selection: Selection })
export type TestSelection = typeof TestSelection.Type

const ThreadId = Schema.optionalKey(
  Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)).annotate({
    description: 'Thread whose workspace the checks run in; defaults to the calling thread.',
  }),
)

const DeclaredCheck = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  command: Schema.String,
  args: Schema.Array(Schema.String),
  cwd: Schema.String,
  timeoutMs: Count,
  required: Schema.Boolean,
  /** The paths this check covers; empty means it always runs. */
  paths: Schema.Array(Schema.String),
  /** The newest receipt's result for this check in the thread, if any. */
  last: Schema.NullOr(Schema.Struct({ runId: Schema.String, status: CheckStatus, startedAt: Count, durationMs: Count })),
})

export const checksList = defineOperation({
  id: 'checks.list',
  kind: 'query',
  exposure: ['ui'],
  description:
    "The project's declared checks (typecheck, lint, test…: command, arguments, timeout, whether done needs it) and each check's last result in the thread, plus when checks run on their own (`afterTurn`). Read-only.",
  input: Schema.Struct({ threadId: ThreadId }),
  output: Schema.Struct({ afterTurn: AfterTurn, checks: Schema.Array(DeclaredCheck) }),
  error: ChecksError,
})

export const checksRun = defineOperation({
  id: 'checks.run',
  kind: 'mutation',
  asksAs: 'runs the checks of the project',
  exposure: ['admin'],
  description:
    "Runs the project's declared checks (all, or the ids in `checks`) in the thread's workspace, one after the other, and records a receipt: each check's status, exit code, duration, output tail and parsed test results. Use it before saying work is done. It changes no file itself, but the commands are the project's own. Runs only when a person asked or the task needs its checks verified.",
  input: Schema.Struct({
    threadId: ThreadId,
    checks: Schema.optionalKey(Schema.Array(CheckId).check(Schema.isMaxLength(maxChecks))),
    /**
     * Files the change touches: only the checks whose `paths` one of them covers run, and the rest are recorded as
     * skipped. Omit it to run every declared check.
     */
    changedPaths: Schema.optionalKey(
      Schema.Array(Schema.String.check(Schema.isMaxLength(1_024)))
        .check(Schema.isMaxLength(2_000))
        .annotate({
          description: 'Changed files; only the checks whose paths they cover run. Omit to run every declared check.',
        }),
    ),
    /**
     * Check ids to rerun with their configured `timeoutRerunArgs` (one test file at a time, or whatever argv the project
     * fixed) instead of their normal `args`. Ids only: the argv is the project's config, never the caller's. A check
     * named here that is not declared, not selected or has no `timeoutRerunArgs` is refused before anything runs. Every
     * other check keeps its own argv.
     */
    isolatedTimeoutChecks: Schema.optionalKey(
      Schema.Array(CheckId)
        .check(Schema.isMaxLength(maxChecks))
        .annotate({ description: 'Check ids to rerun with their configured timeoutRerunArgs; other checks are unchanged.' }),
    ),
  }),
  output: CheckRun,
  error: ChecksError,
})

export const checksRuns = defineOperation({
  id: 'checks.runs',
  kind: 'query',
  exposure: ['ui'],
  description: "A thread's check receipts, newest first (status, revision, summary per run). Read-only.",
  input: Schema.Struct({ threadId: ThreadId, limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))) }),
  output: Schema.Array(CheckRun),
  error: ChecksError,
})

export const checksGet = defineOperation({
  id: 'checks.get',
  kind: 'query',
  exposure: ['ui'],
  description:
    'One check receipt in full, by `runId`, or the receipt a `checks.run` tool call of a thread produced (`threadId` + `callId`, as the timeline card asks). Read-only.',
  input: Schema.Struct({
    runId: Schema.optionalKey(
      Schema.String.annotate({ description: 'The full receipt id, or any unique prefix of at least 8 characters that `notre checks runs` prints.' }),
    ),
    threadId: ThreadId,
    callId: Schema.optionalKey(Schema.String),
  }),
  output: CheckRun,
  error: ChecksError,
})

const Freshness = Schema.Literals(['current', 'stale', 'unknown'])

export const DoneVerdict = Schema.Struct({
  /** True when the newest receipt passed every required check and the workspace has not moved since (or cannot tell). */
  done: Schema.Boolean,
  freshness: Freshness,
  reason: Schema.String,
  run: Schema.NullOr(CheckRun),
})
export type DoneVerdict = typeof DoneVerdict.Type

export const checksDone = defineOperation({
  id: 'checks.done',
  kind: 'query',
  description:
    '"Done means checks passed": whether the thread\'s newest receipt passed every required check on the workspace\'s current revision, and if not, why and what to run. Reviews, backlog and goals require it through `requireFor`. Read-only.',
  input: Schema.Struct({ threadId: ThreadId }),
  output: DoneVerdict,
  error: ChecksError,
})

export const checksSelect = defineOperation({
  id: 'checks.select',
  kind: 'query',
  description:
    "Which unit test files the workspace change must run, answered from Vitest's record of what each test file loaded (experimental.recordDependencies), or why the whole unit project must run: a toolchain or recorded config/setup input changed, a non-test file was added or deleted, a modified file no record names as a module (a data file a test reads at run time), or the checkout has no record. Read-only; run the files with the project's test command.",
  input: Schema.Struct({
    threadId: ThreadId,
    base: Schema.optionalKey(
      Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)).annotate({
        description: 'Revision the change is read against; default @- in a jj checkout, HEAD in git.',
      }),
    ),
    directory: Schema.optionalKey(
      Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1_024)).annotate({
        description: 'Any folder inside the checkout; default the thread workspace root.',
      }),
    ),
  }),
  output: TestSelection,
  error: Schema.Union([CheckWorkspaceUnavailable, TestSelectFailed]),
})

export const operations = [checksList, checksRun, checksRuns, checksGet, checksDone, checksSelect] as const
