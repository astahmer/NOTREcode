import { settingKindKey } from '@notrecode/runtime-contracts/settings'
import { Schema } from 'effect'
import { FeatureStatus, type Source, Source as SourceSchema } from './contracts.ts'

/** A `provider/model` id (`models.list` names them): a settings form draws the model picker for it. */
const ModelId = Schema.String.check(Schema.isNonEmpty()).annotate({ [settingKindKey]: 'model' })

const harnesses = 'Harnesses'
const orchestrators = 'Orchestrators'
const workbenches = 'Workbenches'
const closed = 'Closed products (docs only)'
const joelhooks = 'Agent systems (Joel Hooks)'
const vcsTooling = 'VCS tooling'

/**
 * The projects watched by default, in six cohorts: coding harnesses, agent orchestrators (work graphs, organizations,
 * issue-driven runs), multi-agent workbenches (parallel workspaces, cross-device control), closed products read from
 * their public docs, Joel Hooks' Effect agent systems (one contract on every surface, durable plans, run memory) and
 * VCS tooling (jj-musubi, jj history sync across machines). Open-source projects are read from `~/.references/<id>`
 * (`git clone --depth 50`), which an online scan moves to their remote's tip first (`refreshLocal`); every path can be
 * overridden through `sources`, and a missing path becomes a warning.
 */
export const defaultSources: ReadonlyArray<Source> = [
  {
    id: 't3code',
    name: 't3code',
    cohort: harnesses,
    repo: 'https://github.com/pingdotgg/t3code.git',
    localPath: '~/.references/t3code',
    refreshLocal: true,
    docs: ['README.md', 'docs/README.md', 'docs/user', 'docs/operations'],
    packageDirs: ['apps', 'packages'],
    feeds: ['https://github.com/pingdotgg/t3code/releases.atom'],
  },
  {
    id: 'opencode',
    name: 'OpenCode',
    cohort: harnesses,
    repo: 'https://github.com/anomalyco/opencode.git',
    localPath: '~/.references/opencode',
    refreshLocal: true,
    docs: ['README.md'],
    packageDirs: ['packages', 'packages/core/src'],
    feeds: ['https://github.com/anomalyco/opencode/releases.atom'],
    help: [{ command: 'opencode', args: ['--help'] }],
  },
  {
    id: 'dsh',
    name: 'DSH',
    cohort: harnesses,
    localPath:
      '~/.local/share/pnpm/global/v11/f168-18e759269c376b78-0/node_modules/.pnpm/@deepseek-ai+dsh-harness-dev-context@0.2.2-rc.2_@deepseek-ai+cordis@4.1.0_@deepseek-ai+_b18c3472807daeb7b82fb5fb158c59fc/node_modules/@deepseek-ai',
    docs: ['cordis/README.md', 'dsh-agent/README.md', 'dsh-harness-dev-context/README.md', 'dsh-session/README.md', 'dsh-system-prompt/README.md'],
    packageDirs: ['.'],
    // A person who wants DSH's own plugin folder adds it through `sources`: this installation names no other product's
    // directory by default (the store above is DSH's release, not its home).
    // The install above is a package store with no git history or changelog; DSH's changes are its release notes.
    feeds: ['https://github.com/deepseek-ai/deepseek-harness/releases.atom'],
  },
  {
    id: 'dshfiles',
    name: 'dshfiles',
    cohort: harnesses,
    repo: 'https://github.com/astahmer/dshfiles.git',
    // No `localPath`: a checkout lives wherever a person keeps theirs (`sources[].localPath` names it), and watchtower's
    // own clone in its home is read when none is named.
    // `docs/` holds competitor research whose headings name other projects' features; the plugin list is the evidence.
    docs: ['README.md', 'DESIGN.md'],
    packageDirs: ['plugins', 'tooling'],
  },
  {
    id: 'pi',
    name: 'pi',
    cohort: harnesses,
    repo: 'https://github.com/badlogic/pi-mono.git',
    localPath: '~/.references/pi',
    refreshLocal: true,
    docs: ['README.md', 'packages/coding-agent/README.md', 'packages/coding-agent/docs'],
    packageDirs: ['packages'],
    feeds: ['https://github.com/badlogic/pi-mono/releases.atom'],
    help: [{ command: 'pi', args: ['--help'] }],
  },
  {
    id: 'claude-code',
    name: 'Claude Code',
    cohort: harnesses,
    repo: 'https://github.com/anthropics/claude-code.git',
    localPath: '~/.references/claude-code',
    refreshLocal: true,
    docs: ['README.md', 'plugins/README.md'],
    packageDirs: ['plugins'],
    changelog: 'CHANGELOG.md',
    help: [{ command: 'claude', args: ['--help'] }],
  },
  {
    id: 'codex',
    name: 'Codex',
    cohort: harnesses,
    repo: 'https://github.com/openai/codex.git',
    localPath: '~/.references/codex',
    refreshLocal: true,
    docs: ['README.md', 'codex-rs/README.md', 'codex-rs/config.md'],
    packageDirs: ['codex-rs'],
    help: [{ command: 'codex', args: ['--help'] }],
  },
  {
    id: 'goose',
    name: 'Goose',
    cohort: harnesses,
    repo: 'https://github.com/block/goose.git',
    localPath: '~/.references/goose',
    refreshLocal: true,
    docs: ['README.md', 'documentation/docs/guides'],
    packageDirs: ['crates'],
  },
  {
    id: 'paperclip',
    name: 'Paperclip',
    cohort: orchestrators,
    repo: 'https://github.com/paperclipai/paperclip.git',
    localPath: '~/.references/paperclip',
    refreshLocal: true,
    docs: ['README.md', 'ROADMAP.md', 'docs/agents-runtime.md', 'docs/guides'],
    packageDirs: ['packages', 'packages/plugins'],
  },
  {
    id: 'gascity',
    name: 'Gas City',
    cohort: orchestrators,
    repo: 'https://github.com/gastownhall/gascity.git',
    localPath: '~/.references/gascity',
    refreshLocal: true,
    docs: ['README.md', 'docs/getting-started', 'docs/guides'],
    packageDirs: ['internal'],
  },
  {
    id: 'symphony',
    name: 'Symphony',
    cohort: orchestrators,
    repo: 'https://github.com/openai/symphony.git',
    localPath: '~/.references/symphony',
    refreshLocal: true,
    docs: ['README.md', 'SPEC.md'],
    packageDirs: [],
  },
  {
    id: 'multica',
    name: 'Multica',
    cohort: orchestrators,
    repo: 'https://github.com/multica-ai/multica.git',
    localPath: '~/.references/multica',
    refreshLocal: true,
    docs: ['README.md', 'VISION.md', 'CLI_AND_DAEMON.md', 'SELF_HOSTING.md'],
    packageDirs: ['apps', 'packages'],
  },
  {
    id: 'vibe-kanban',
    name: 'Vibe Kanban',
    cohort: orchestrators,
    repo: 'https://github.com/BloopAI/vibe-kanban.git',
    localPath: '~/.references/vibe-kanban',
    refreshLocal: true,
    docs: ['README.md', 'docs/core-features', 'docs/workspaces', 'docs/integrations'],
    packageDirs: ['crates', 'packages'],
  },
  {
    id: 'temporal-agent-kit',
    name: 'Temporal Agent Kit',
    cohort: orchestrators,
    repo: 'https://github.com/temporal-community/temporal-agent-harness.git',
    localPath: '~/.references/temporal-agent-harness',
    refreshLocal: true,
    docs: ['README.md', 'docs/design'],
    packageDirs: [],
  },
  {
    id: 'paseo',
    name: 'Paseo',
    cohort: workbenches,
    repo: 'https://github.com/getpaseo/paseo.git',
    localPath: '~/.references/paseo',
    refreshLocal: true,
    docs: ['README.md', 'docs/product.md', 'docs/architecture.md', 'docs/connected-hosts.md', 'docs/agent-lifecycle.md', 'docs/plugins.md'],
    packageDirs: ['packages', 'plugins'],
  },
  {
    id: 'cmux',
    name: 'cmux',
    cohort: workbenches,
    repo: 'https://github.com/manaflow-ai/cmux.git',
    localPath: '~/.references/cmux',
    refreshLocal: true,
    docs: ['README.md', 'docs/agent-hooks.md', 'docs/agent-messages.md', 'docs/agent-recovery.md', 'docs/automations.md'],
    packageDirs: [],
  },
  {
    id: 'emdash',
    name: 'Emdash',
    cohort: workbenches,
    repo: 'https://github.com/generalaction/emdash.git',
    localPath: '~/.references/emdash',
    refreshLocal: true,
    docs: ['README.md', 'docs/adr'],
    packageDirs: ['apps', 'packages'],
  },
  {
    id: 'happier',
    name: 'Happier',
    cohort: workbenches,
    repo: 'https://github.com/happier-dev/happier.git',
    localPath: '~/.references/happier',
    refreshLocal: true,
    docs: ['README.md', 'docs'],
    packageDirs: ['apps', 'packages'],
  },
  {
    id: 'orca',
    name: 'Orca',
    cohort: workbenches,
    repo: 'https://github.com/stablyai/orca.git',
    localPath: '~/.references/orca',
    refreshLocal: true,
    docs: ['README.md', 'docs/site/content/docs'],
    packageDirs: [],
    docsUrls: ['https://orca.dev/changelog'],
  },
  {
    id: 'paradev',
    name: 'Paradev',
    cohort: workbenches,
    repo: 'https://github.com/paradevai/paradev.git',
    localPath: '~/.references/paradev',
    refreshLocal: true,
    docs: ['README.md', 'apps/docs/content/docs'],
    packageDirs: ['apps', 'packages', 'plugins'],
    docsUrls: ['https://paradev.com/changelog'],
  },
  {
    id: 'devlanes',
    name: 'devlanes',
    cohort: workbenches,
    repo: 'https://github.com/devlanes-run/devlanes.git',
    localPath: '~/.references/devlanes',
    refreshLocal: true,
    // Lanes, ports, hostnames, remote boxes; `crates/` is 75 folders of implementation, so the docs are the evidence.
    docs: ['README.md', 'docs'],
    packageDirs: [],
  },
  {
    id: 'conductor',
    name: 'Conductor',
    cohort: closed,
    docsUrls: ['https://www.conductor.build/docs', 'https://www.conductor.build/changelog'],
  },
  {
    id: 'cursor',
    name: 'Cursor',
    cohort: closed,
    docsUrls: ['https://cursor.com/docs/cloud-agent', 'https://cursor.com/changelog'],
  },
  {
    id: 'zed',
    name: 'Zed agent',
    cohort: closed,
    // Zed is open source, but the editor checkout is far larger than the agent panel it would tell us about.
    docsUrls: ['https://zed.dev/docs/ai/agent-panel', 'https://zed.dev/docs/ai/external-agents'],
  },
  {
    id: 'amp',
    name: 'Amp',
    cohort: closed,
    // Closed product: its public docs are the source; there is no checkout to scan.
    docsUrls: [
      'https://ampcode.com/docs/collaborate/workspaces',
      'https://ampcode.com/docs/collaborate/multiplayer',
      'https://ampcode.com/docs/enterprise/workspace-thread-visibility-controls',
      'https://ampcode.com/docs/threads',
      'https://ampcode.com/docs/spaces',
      'https://ampcode.com/docs/orbs/portals',
      'https://ampcode.com/docs/cli/settings',
      'https://ampcode.com/docs/github',
    ],
  },
  {
    id: 'delta',
    name: 'Delta (Zed)',
    cohort: closed,
    // A separate product from the Zed agent panel: a proprietary cloud thread forge over Git.
    docsUrls: [
      'https://delta.dev/docs/concepts/delta-and-git',
      'https://delta.dev/docs/concepts/worktrees',
      'https://delta.dev/docs/collaboration/collaborate-thread',
      'https://delta.dev/docs/agents/review-and-sync',
      'https://delta.dev/docs/cli/build-a-plugin',
      'https://delta.dev/roadmap',
    ],
  },
  {
    id: 'factory',
    name: 'Factory',
    cohort: closed,
    docsUrls: ['https://docs.factory.com/welcome/index.md', 'https://docs.factory.ai/changelog/release-notes'],
  },
  {
    id: 'boatdev',
    name: 'boat.dev',
    cohort: closed,
    // Not a harness: hosted Firecracker microVMs per agent, read for the isolated-compute row (the self-hosted counterpart
    // is `plugins/compute-microvm`).
    docsUrls: ['https://docs.boat.dev/', 'https://docs.boat.dev/environments'],
  },
  {
    id: 'rat-stack',
    name: 'rat-stack',
    cohort: joelhooks,
    repo: 'https://github.com/joelhooks/rat-stack.git',
    localPath: '~/.references/rat-stack',
    refreshLocal: true,
    docs: ['README.md', 'VISION.md'],
    packageDirs: ['apps', 'packages'],
  },
  {
    id: 'mischief',
    name: 'Mischief',
    cohort: joelhooks,
    repo: 'https://github.com/joelhooks/mischief.git',
    localPath: '~/.references/mischief',
    refreshLocal: true,
    docs: ['README.md', 'VISION.md'],
    packageDirs: ['apps', 'packages'],
  },
  {
    id: 'peons',
    name: 'peons',
    cohort: joelhooks,
    repo: 'https://github.com/joelhooks/peons.git',
    localPath: '~/.references/peons',
    refreshLocal: true,
    docs: ['README.md', 'docs'],
    packageDirs: ['templates'],
  },
  {
    id: 'rat-king',
    name: 'Rat King',
    cohort: joelhooks,
    repo: 'https://github.com/joelhooks/rat-king.git',
    localPath: '~/.references/rat-king',
    refreshLocal: true,
    docs: ['README.md', 'VISION.md'],
    packageDirs: ['apps', 'packages'],
  },
  {
    id: 'joelclaw',
    name: 'joelclaw',
    cohort: joelhooks,
    repo: 'https://github.com/joelhooks/joelclaw.git',
    localPath: '~/.references/joelclaw',
    refreshLocal: true,
    // The root README is the Turborepo starter; SYSTEM.md and BRAIN.md describe the system.
    docs: ['SYSTEM.md', 'BRAIN.md', 'CONTEXT.md'],
    packageDirs: ['apps', 'packages'],
    docsUrls: ['https://joelclaw.com/memory-that-watches-itself'],
  },
  {
    id: 'herdr',
    name: 'herdr',
    cohort: workbenches,
    // A terminal that keeps its sessions attachable across a daemon restart; watched for the attach/resume boundary
    // (plans/15 item 21), never run here.
    repo: 'https://github.com/herdrdev/herdr.git',
    localPath: '~/.references/herdr',
    refreshLocal: true,
    docs: ['README.md'],
    packageDirs: ['packages', 'crates'],
  },
  {
    id: 'clove',
    name: 'Clove',
    cohort: workbenches,
    // Copy-on-write workspace recipes; watched for the warm-create measurement (plans/15 item 22), never driving the
    // worktrees this installation owns.
    repo: 'https://github.com/pierre-borckmans/clove.git',
    localPath: '~/.references/clove',
    refreshLocal: true,
    docs: ['README.md'],
    packageDirs: ['packages', 'apps'],
  },
  {
    id: 'kody',
    name: 'Kody',
    cohort: workbenches,
    // An agent worker whose MCP search scoring is the comparison point for `tools.search` (plans/15 item 23); its
    // hosted gateway is out of scope, so only the public source is read.
    repo: 'https://github.com/kody-hq/kody.git',
    localPath: '~/.references/kody',
    refreshLocal: true,
    docs: ['README.md'],
    packageDirs: ['packages'],
  },
  {
    id: 'tern',
    name: 'Tern',
    cohort: workbenches,
    // A Rust-native multiplexing terminal (Stencil, the omp team) whose session daemon, agent chats over ACP, command
    // lenses and in-band Surface Protocol are the comparison points; FEATURES.md lists every claim with its code path.
    // Read only, never run here.
    repo: 'https://github.com/stencil-hq/tern.git',
    localPath: '~/.references/tern',
    refreshLocal: true,
    docs: ['README.md', 'FEATURES.md', 'docs/src/guide'],
    packageDirs: ['app', 'lib'],
    changelog: 'app/tern/CHANGELOG.md',
    feeds: ['https://github.com/stencil-hq/tern/releases.atom'],
  },
  {
    id: 'musubi',
    name: 'jj-musubi',
    cohort: vcsTooling,
    // Not a harness: a daemon per machine syncs jj history through a self-hosted SSH hub. Verdict `watch` (plans/15).
    repo: 'https://github.com/bos/jj-musubi.git',
    docs: ['README.md', 'docs/how-it-works.md', 'docs/guides'],
  },
]

/**
 * `off`: the deterministic extractors answer alone. `decide`: a weak detection (a `partial`, or a `yes` no command,
 * package or operation backs) is also put to `decide.ask`, and the verdict is recorded beside the rule's status.
 */
const advisoryModes = ['off', 'decide'] as const
export type AdvisoryMode = (typeof advisoryModes)[number]

/** A hand-checked status that replaces the built-in curated one (or fills a gap) for one feature × project. */
export const CuratedOverride = Schema.Struct({
  feature: Schema.String,
  /** A source id, or `notrecode` for the `ours` column. */
  project: Schema.String,
  status: FeatureStatus,
  evidence: Schema.String,
})
export type CuratedOverride = typeof CuratedOverride.Type

/**
 * `plugins.builtin.watchtower.config`. Everything has a default; the model summary is the one part that spends money,
 * so it is off until `summarize.enabled` is set.
 */
export const WatchtowerOptions = Schema.Struct({
  /** The watched projects: a git source, its `--help` commands and its config Schemas, the extractors a scan runs. */
  sources: Schema.optionalKey(Schema.Array(SourceSchema)).annotate({
    description: 'The watched projects: a git source, its `--help` commands and its config Schemas, the extractors a scan runs.',
  }),
  /** Installation home; the git cache lives in `<home>/watchtower/sources`. Default `NOTRECODE_HOME`, else `$HOME/.notrecode`. */
  home: Schema.optionalKey(Schema.String).annotate({
    description: 'Installation home; the git cache lives in `<home>/watchtower/sources`. Default `NOTRECODE_HOME`, else `$HOME/.notrecode`.',
  }),
  /** Commits kept per source per scan. Default 50. */
  maxCommits: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1_000 }))).annotate({
    description: 'Commits kept per source per scan. Default 50.',
  }),
  /** A git or `--help` command still running after this long is killed. Default 60 s. */
  commandTimeoutMs: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))).annotate({
    description: 'A git or `--help` command still running after this long is killed. Default 60 s.',
  }),
  /** notrecode's own checkout, read for the `ours` column next to the live registry (plugin and package READMEs). */
  oursRoot: Schema.optionalKey(Schema.String).annotate({
    description: "notrecode's own checkout, read for the `ours` column next to the live registry (plugin and package READMEs).",
  }),
  /** Hand-checked statuses that replace a built-in curated one (or fill a gap) for one feature × project. */
  curated: Schema.optionalKey(Schema.Array(CuratedOverride)).annotate({
    description: 'Hand-checked statuses that replace a built-in curated one (or fill a gap) for one feature × project.',
  }),
  /**
   * A second opinion on a weak detection, from the decision seam: `off` (the default) lets the extractors answer
   * alone, `decide` asks `decide.ask` about each `partial` or weakly-backed `yes` and records the verdict beside the
   * rule's status. Off because a judged detection spends a model turn per weak feature.
   */
  advisory: Schema.optionalKey(Schema.Literals(advisoryModes)).annotate({
    description:
      "A second opinion on a weak detection, from `decide.ask`: `off` (default) or `decide`, which records the verdict beside each `partial` or weakly-backed `yes` instead of replacing the rule's status.",
  }),
  /** The model summary of what changed: off until it is enabled, because it spends money. */
  summarize: Schema.optionalKey(
    Schema.Struct({
      enabled: Schema.Boolean,
      /** A cheap model; default `deepseek/deepseek-chat`. */
      model: Schema.optionalKey(ModelId).annotate({ description: 'A cheap model; default `deepseek/deepseek-chat`.' }),
      maxOutputTokens: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
    }).annotate({ description: 'The model summary of what changed: off until it is enabled, because it spends money.' }),
  ),
})
export type WatchtowerOptions = typeof WatchtowerOptions.Type

export const defaultSummaryModel = 'deepseek/deepseek-chat'

/** `watchtowerWeeklyPlugin` configuration. */
export const WeeklyOptions = Schema.Struct({
  /** The weekly run is due when any source was never scanned or was scanned longer ago than this. Default 7. */
  intervalDays: Schema.optionalKey(Schema.Number.check(Schema.isGreaterThan(0))).annotate({
    description:
      'The weekly run is due when any watched source was never scanned or is older than this many days; every source inside it skips the run. Default 7.',
  }),
  /** Where the weekly run writes the report, for example `<repo>/COMPARISON.md`. Unset: the report is recorded, not written. */
  reportPath: Schema.optionalKey(Schema.String).annotate({
    description: 'Where the weekly run writes the report, for example `<repo>/COMPARISON.md`. Unset: the report is recorded, not written.',
  }),
})
export type WeeklyOptions = typeof WeeklyOptions.Type
