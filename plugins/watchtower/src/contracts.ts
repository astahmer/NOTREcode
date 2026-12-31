import { defineOperation } from '@notrecode/kernel/operation'
import { Effect, Schema } from 'effect'

/**
 * Watchtower: a weekly watch of related harnesses, orchestrators and workbenches (t3code, OpenCode, DSH, Claude Code,
 * Codex, Paperclip, Gas City, Paseo, …; `defaultSources` lists them) that keeps a feature map — what they do that notrecode does not, and the reverse — current. Every behavior is an operation, so the
 * CLI (`notre op run watchtower.scan`), the weekly run kind and agents call the same code.
 */

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

/** Lower-case id, used as a column key and a cache directory name. */
const SourceId = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,62}$/))
type SourceId = typeof SourceId.Type

/** A CLI whose `--help` lists commands and flags; run without a shell, killed after the plugin's `commandTimeoutMs`. */
const HelpCommand = Schema.Struct({
  command: Schema.String.check(Schema.isNonEmpty()),
  args: Schema.optionalKey(Schema.Array(Schema.String)),
})
type HelpCommand = typeof HelpCommand.Type

/** One watched project. At least one of `repo`, `localPath`, `help`, `helpFiles`, `docsUrls` or `feeds` gives it content. */
export const Source = Schema.Struct({
  id: SourceId,
  name: Schema.String.check(Schema.isNonEmpty()),
  /**
   * Matrix section the project is rendered in, for example `Harnesses` or `Orchestrators`. The first cohort gets the full
   * matrix with evidence; later cohorts get one compact table each. Default: the first cohort.
   */
  cohort: Schema.optionalKey(Schema.String.check(Schema.isNonEmpty())),
  /** Git URL. Cloned read-only into `<home>/watchtower/sources/<id>` and fetched on each scan; never pushed. */
  repo: Schema.optionalKey(Schema.String),
  /** An existing checkout or directory (`~` expands). Read as is unless `refreshLocal` is set. */
  localPath: Schema.optionalKey(Schema.String),
  /**
   * `localPath` is a reference copy watchtower may move: an online scan fetches its remote's default branch and checks
   * it out detached before reading, so a stale copy does not report old features. A copy with uncommitted changes or a
   * jj repository is read where it stands. Default off: a checkout someone works in is never moved.
   */
  refreshLocal: Schema.optionalKey(Schema.Boolean),
  /** Markdown files or directories, relative to the checkout, whose headings are features. Default `README.md`, `docs`. */
  docs: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Directories whose child names are packages or plugins. Default `packages`, `plugins`, `apps`, `extensions`. */
  packageDirs: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Changelog path relative to the checkout. Default `CHANGELOG.md` when it exists. */
  changelog: Schema.optionalKey(Schema.String),
  /** JSON Schema files (relative) whose property names are settings features. */
  configSchemas: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Pages (Markdown or HTML) whose headings are features; fetched only when the entry point provides an `HttpClient`. */
  docsUrls: Schema.optionalKey(Schema.Array(Schema.String)),
  /**
   * Atom or RSS 2.0 feeds (a GitHub repository's `releases.atom`); each entry's title and release-note items are
   * changelog lines, and the first feed's newest notes stand in for a missing changelog. Fetched only when the entry
   * point provides an HttpClient.
   */
  feeds: Schema.optionalKey(Schema.Array(Schema.String)),
  help: Schema.optionalKey(Schema.Array(HelpCommand)),
  /** Captured `--help` output files (absolute, or relative to the checkout). */
  helpFiles: Schema.optionalKey(Schema.Array(Schema.String)),
})
export type Source = typeof Source.Type

export const FeatureStatus = Schema.Literals(['yes', 'partial', 'no', 'unknown'])
export type FeatureStatus = typeof FeatureStatus.Type

const SignalKind = Schema.Literals(['heading', 'command', 'flag', 'package', 'changelog', 'config', 'operation'])
type SignalKind = typeof SignalKind.Type

/** One deterministic fact read from a project: a doc heading, a CLI command, a package name, a changelog line. */
export const Signal = Schema.Struct({
  kind: SignalKind,
  text: Schema.String,
  /** Where it came from: a relative path, `<cli> --help`, a URL, or `registry`. */
  location: Schema.String,
})
export type Signal = typeof Signal.Type

export const Commit = Schema.Struct({
  hash: Schema.String,
  at: Schema.String,
  author: Schema.String,
  subject: Schema.String,
})
export type Commit = typeof Commit.Type

/** What one scan saw of one source. */
export const SourceScan = Schema.Struct({
  sourceId: SourceId,
  /** Commit the content was read at; `null` for a directory that is not a git checkout or a CLI-only source. */
  head: Schema.NullOr(Schema.String),
  previousHead: Schema.NullOr(Schema.String),
  /** Commits between the previous scan's head and this one (newest first, capped by `maxCommits`). */
  commits: Schema.Array(Commit),
  /** Top entries of the changelog's newest section. */
  changelog: Schema.Array(Schema.String),
  /** Catalog features the extractors detect now and did not at the previous scan, and the reverse. */
  featuresAdded: Schema.Array(Schema.String),
  featuresRemoved: Schema.Array(Schema.String),
  signalCount: Count,
  /** Model summary of the new commits and changelog, only when `summarize.enabled`. */
  summary: Schema.NullOr(Schema.String),
  /** Problems that did not stop the scan, each with what to do next. */
  warnings: Schema.Array(Schema.String),
})
export type SourceScan = typeof SourceScan.Type

export const ScanResult = Schema.Struct({
  scanId: Schema.String,
  at: Count,
  sources: Schema.Array(SourceScan),
})
export type ScanResult = typeof ScanResult.Type

export const Evidence = Schema.Struct({ text: Schema.String, link: Schema.optionalKey(Schema.String) })
export type Evidence = typeof Evidence.Type

/** `curated`: the hand-checked baseline; `extracted`: deterministic extractors only; `both`: they agree. */
const CellOrigin = Schema.Literals(['curated', 'extracted', 'both'])

export const Cell = Schema.Struct({
  status: FeatureStatus,
  origin: CellOrigin,
  evidence: Schema.Array(Evidence),
  /** What the extractors saw when it disagrees with the curated status, so a human can re-check it. */
  review: Schema.NullOr(Schema.String),
})
export type Cell = typeof Cell.Type

export const FeatureGroup = Schema.Literals([
  'agent loop',
  'tools',
  'context/compaction',
  'sessions/threads',
  'multiplayer',
  'durability',
  'plugins/extensibility',
  'MCP',
  'accounts/subscriptions',
  'UI/CLI',
  'deploy',
  'codemode',
  'orchestration',
  'evals',
])
export type FeatureGroup = typeof FeatureGroup.Type

export const FeatureRow = Schema.Struct({
  id: Schema.String,
  group: FeatureGroup,
  name: Schema.String,
  /** Lower is more important when notrecode lacks it; from the curated catalog. */
  priority: Count,
  ours: Cell,
  cells: Schema.Record(Schema.String, Cell),
})
export type FeatureRow = typeof FeatureRow.Type

export const ProjectColumn = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  cohort: Schema.NullOr(Schema.String),
  head: Schema.NullOr(Schema.String),
  scannedAt: Schema.NullOr(Count),
})
export type ProjectColumn = typeof ProjectColumn.Type

export const FeatureMap = Schema.Struct({
  at: Count,
  /** The scan the map was built from; `null` before the first scan (curated baseline only). */
  scanId: Schema.NullOr(Schema.String),
  curatedAt: Schema.String,
  projects: Schema.Array(ProjectColumn),
  rows: Schema.Array(FeatureRow),
})
export type FeatureMap = typeof FeatureMap.Type

export const StatusChange = Schema.Struct({
  featureId: Schema.String,
  projectId: Schema.String,
  before: FeatureStatus,
  after: FeatureStatus,
})
export type StatusChange = typeof StatusChange.Type

export const SourceDiff = Schema.Struct({
  sourceId: Schema.String,
  fromHead: Schema.NullOr(Schema.String),
  toHead: Schema.NullOr(Schema.String),
  commits: Schema.Array(Commit),
  featuresAdded: Schema.Array(Schema.String),
  featuresRemoved: Schema.Array(Schema.String),
})
export type SourceDiff = typeof SourceDiff.Type

export const WatchDiff = Schema.Struct({
  /** The report compared against; `null` when no report was recorded yet (everything scanned counts as new). */
  sinceReportId: Schema.NullOr(Schema.String),
  sinceAt: Schema.NullOr(Count),
  sources: Schema.Array(SourceDiff),
  statusChanges: Schema.Array(StatusChange),
  /** Every commit in `sources`, counted: what the status bar's `Watchtower · N new` says. */
  newCommits: Count,
})
export type WatchDiff = typeof WatchDiff.Type

/** One receipt of a scheduled run: what it did, and how it ended. */
export const WatchtowerRun = Schema.Struct({
  id: Schema.String,
  startedAt: Count,
  /** `null` while it runs, and after a crash that never reached the finish. */
  finishedAt: Schema.NullOr(Count),
  /** How many watched sources the run read (0 when it skipped, or failed before the scan). */
  sourcesScanned: Count,
  /** What the scan added: new commits, the changelog entries of the newest section, and features detected now. */
  newItems: Count,
  /** The report path the run wrote, when it rendered and wrote one. */
  reportPath: Schema.NullOr(Schema.String),
  /** Why the run failed; `null` when it finished. */
  error: Schema.NullOr(Schema.String),
})
export type WatchtowerRun = typeof WatchtowerRun.Type

const Report = Schema.Struct({
  reportId: Schema.String,
  at: Count,
  markdown: Schema.String,
  /** Absolute path written, when `writeTo` was given. */
  written: Schema.NullOr(Schema.String),
})
type Report = typeof Report.Type

export class WatchtowerStorageFailure extends Schema.TaggedError<WatchtowerStorageFailure>()('WatchtowerStorageFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export class UnknownSource extends Schema.TaggedError<UnknownSource>()('UnknownSource', {
  sourceId: Schema.String,
  known: Schema.Array(Schema.String),
  message: Schema.String,
  hint: Schema.String.pipe(
    Schema.withConstructorDefault(
      Effect.succeed('Use one of the source ids in `known` (watchtower.sources), or add the source to the watchtower settings.'),
    ),
  ),
}) {}

export class ReportWriteFailed extends Schema.TaggedError<ReportWriteFailed>()('ReportWriteFailed', {
  path: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

export const watchtowerSources = defineOperation({
  id: 'watchtower.sources',
  kind: 'query',
  description: 'The projects watchtower watches (id, name, git URL, local checkout, docs, CLIs) and when each was last scanned. Read-only.',
  input: Schema.Struct({}),
  output: Schema.Array(Schema.Struct({ source: Source, lastScanAt: Schema.NullOr(Count), lastHead: Schema.NullOr(Schema.String) })),
  error: WatchtowerStorageFailure,
})

export const watchtowerScan = defineOperation({
  id: 'watchtower.scan',
  kind: 'mutation',
  description:
    'Scan the watched projects: fetch each git source into the watchtower cache (read-only; local checkouts are read as they are, except reference copies marked refreshLocal, which move to their remote tip first), run the deterministic extractors (doc headings, CLI --help, packages, changelog, config schemas), record a snapshot and return what changed since the previous scan. Runs only when the person asked or the weekly schedule runs it. `sources` limits it to some ids; `offline: true` skips git fetches and URL reads. Spends tokens only when the model summary is enabled in settings.',
  input: Schema.Struct({
    sources: Schema.optionalKey(Schema.Array(SourceId)),
    offline: Schema.optionalKey(Schema.Boolean),
  }),
  output: ScanResult,
  error: Schema.Union([WatchtowerStorageFailure, UnknownSource]),
})

export const watchtowerFeaturemap = defineOperation({
  id: 'watchtower.featuremap',
  kind: 'query',
  // Our column is read from the operations that are registered: a plugin left out would read as a feature we lack.
  callsOthersById: true,
  description:
    'The current feature map: features × projects with yes/partial/no/unknown and evidence, plus an `ours` column read from NOTREcode’s live operation registry and its plugin READMEs. Curated statuses win; extractor disagreements are flagged in `review`. Read-only.',
  input: Schema.Struct({ group: Schema.optionalKey(FeatureGroup) }),
  output: FeatureMap,
  error: WatchtowerStorageFailure,
})

export const watchtowerReport = defineOperation({
  id: 'watchtower.report',
  kind: 'mutation',
  changesFiles: { field: 'writeTo', onlyWhenNamed: true },
  description:
    'Render the COMPARISON.md content from the current feature map: the capability matrix, “they have, we don’t” (prioritized), “we have, they don’t”, and recent notable changes per project. Records the report so watchtower.diff compares against it. With `writeTo` it also writes the Markdown to that path (overwriting it). Runs only when the person asked or the weekly schedule runs it.',
  input: Schema.Struct({ writeTo: Schema.optionalKey(Schema.String.check(Schema.isNonEmpty())) }),
  output: Report,
  error: Schema.Union([WatchtowerStorageFailure, ReportWriteFailed]),
})

export const watchtowerDiff = defineOperation({
  id: 'watchtower.diff',
  kind: 'query',
  // Our column is read from the operations that are registered: a plugin left out would read as a feature we lack.
  callsOthersById: true,
  description:
    'What changed since the last recorded report: commits and detected features per project since the report’s scan, and feature-map status changes. Read-only.',
  input: Schema.Struct({}),
  output: WatchDiff,
  error: WatchtowerStorageFailure,
})

export const watchtowerRuns = defineOperation({
  id: 'watchtower.runs',
  kind: 'query',
  description:
    'The receipts of the watchtower schedule, newest first: when each run started and finished, how many sources it scanned, what the scan added, the report path it wrote and why it failed. Read-only.',
  input: Schema.Struct({ limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))) }),
  output: Schema.Array(WatchtowerRun),
  error: WatchtowerStorageFailure,
})

export const WatchtowerChange = Schema.Struct({ change: Schema.Literals(['scan', 'report', 'summary']), at: Schema.Number })
export type WatchtowerChange = typeof WatchtowerChange.Type

export const watchtowerWatch = defineOperation({
  id: 'watchtower.watch',
  kind: 'subscription',
  onGenerationChange: 'restart',
  exposure: ['ui'],
  description:
    'Every write that changes what `watchtower.diff` answers, as it is written (a scan, a report, a model summary): what a live view follows to read it again. Read-only.',
  input: Schema.Struct({}),
  output: WatchtowerChange,
})

export const watchtowerOperations = [watchtowerSources, watchtowerScan, watchtowerFeaturemap, watchtowerReport, watchtowerDiff, watchtowerRuns, watchtowerWatch]
