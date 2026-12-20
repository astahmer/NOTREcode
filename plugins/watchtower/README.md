# @notrecode/watchtower

Watches the projects notrecode competes with or learns from and keeps a feature map current: what they do that we do not, and the reverse. The rendered map is [COMPARISON.md](../../COMPARISON.md) at the repository root (AGENTS.md golden rule 8); what to take from each project is in [plans/15-inspiration.md](../../plans/15-inspiration.md).

| Cohort                      | Projects                                                                |
| --------------------------- | ----------------------------------------------------------------------- |
| Harnesses                   | t3code, OpenCode, DSH, dshfiles, pi, Claude Code, Codex, Goose          |
| Orchestrators               | Paperclip, Gas City, Symphony, Multica, Vibe Kanban, Temporal Agent Kit |
| Workbenches                 | Paseo, cmux, Emdash, Happier, Orca, Paradev, herdr, Clove, Kody, Tern   |
| Closed products (docs only) | Conductor, Cursor, Zed agent, Amp, Delta (Zed), Factory, boat.dev       |
| Agent systems (Joel Hooks)  | rat-stack, Mischief, peons, Rat King, joelclaw                          |
| VCS tooling                 | jj-musubi                                                               |

Open-source projects are read from `~/.references/<id>` (`git clone --depth 50`; Temporal Agent Kit from `~/.references/temporal-agent-harness`, dshfiles from `~/dev/dshfiles`); closed products and the Orca, Paradev and joelclaw changelog/article pages through `docsUrls`. Those copies carry `refreshLocal`, so an online scan first fetches each one's remote default branch (`git fetch --depth 50 origin HEAD`, then `checkout --detach FETCH_HEAD`): the scan reads the working tree, and a copy left at an old commit would report that commit under “Read at” and its old features. A copy with uncommitted changes, a jj repository, or any source without `refreshLocal` (dshfiles) is read where it stands, with a warning when a refresh was skipped.

## What it provides

| Operation               | Kind     | What it does                                                                                                                                                                                                                                                                            |
| ----------------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `watchtower.sources`    | query    | Watched projects and when each was last scanned.                                                                                                                                                                                                                                        |
| `watchtower.scan`       | mutation | Per source: clone/fetch into `<home>/watchtower/sources/<id>` (read-only) or read the local checkout (moved to its remote tip first with `refreshLocal`), run the extractors, store a snapshot, return new commits, the newest changelog section and features detected/lost. `offline`. |
| `watchtower.featuremap` | query    | Features × projects, `yes`/`partial`/`no`/`unknown` with evidence, plus `ours` from the live operation registry and notrecode's plugin READMEs. Curated statuses win; disagreements land in `review`.                                                                                   |
| `watchtower.report`     | mutation | Renders COMPARISON.md (matrix, “they have, we don’t” prioritized, “we have, they don’t”, recent notable changes, needs review), records it, writes it when `writeTo` is set.                                                                                                            |
| `watchtower.diff`       | query    | Since the last recorded report: commits and detected features per project, and feature-map status changes.                                                                                                                                                                              |
| `watchtower.runs`       | query    | The receipts of the schedule, newest first: each run's start and finish, how many sources it scanned, what the scan added, the report path it wrote and why it failed.                                                                                                                  |

Plugins: `watchtowerPlugin(options)` (needs `SqlClient`, `FileSystem`, `Path`, `ChildProcessSpawner`; uses an `HttpClient` for `docsUrls` and `feeds` when one is provided) and `watchtowerWeeklyPlugin({ intervalDays, reportPath }, { enabled, cadence })`, which registers run kind `watchtower.weekly` for `@notrecode/runs` (activities `due` → `scan` → `report`), writes a receipt per run (`watchtower.runs`) and, with `enabled`, registers its own `timer` trigger (`watchtower-weekly`).

## Use

```ts
import { runsPlugin } from '@notrecode/runs'
import { triggersPlugin } from '@notrecode/triggers'
import { watchtowerPlugin, watchtowerWeeklyPlugin } from '@notrecode/watchtower'

makeKernel([
  runsPlugin(),
  triggersPlugin(),
  watchtowerPlugin({ oursRoot: '~/dev/notrecode' }),
  watchtowerWeeklyPlugin({ reportPath: '~/dev/notrecode/COMPARISON.md' }, { enabled: true, cadence: '1 day' }),
])
```

```sh
notre op run watchtower.scan                                   # all sources; '{"offline":true}' skips git fetches
notre op run watchtower.report '{"writeTo":"COMPARISON.md"}'
notre op run watchtower.diff
notre watchtower runs --limit 5                                # the schedule's receipts: started, finished, sources, new items, error
node plugins/watchtower/scripts/generate-comparison.ts       # offline regeneration before the runtime registers the plugin
```

**Schedule.** With `watchtowerWeeklyPlugin(weekly, { enabled: true, cadence: '1 day' })` the weekly plugin owns the recurring job: once the generation is live it registers one trigger through the triggers plugin, under a fixed id (`watchtower-weekly`), so a restart or a cadence change updates that trigger instead of adding another, and turning the setting off disables it again. The trigger is a plain `timer` whose action is `StartRun watchtower.weekly`, so the supervisor of whatever process runs the triggers plugin (`notre serve`) is what fires it; nothing is registered while the setting is off, and it is off by default because a scan fetches. Without a triggers plugin, cron or launchd still works, and the run is due when any watched source was never scanned or was scanned longer ago than `intervalDays` (default 7), so one source read by hand never defers the rest and a daily trigger is cheap; an empty catalog skips, and `{"force":true}` scans anyway.

**Receipts.** Every run inserts its receipt before it starts and closes it when it ends, in `watchtower_runs`: `startedAt`, `finishedAt`, `sourcesScanned`, `newItems` (new commits + the newest changelog entries + features detected now), `reportPath` and `error`. A run that crashes leaves its open receipt behind, which is how a reader tells "never ran" from "never finished"; `watchtower.runs` lists them newest first (`notre watchtower runs`).

A schedule is only worth installing where the database it writes is the one you read: the recurring job belongs to a persistent runtime's home (`notre serve` on the installation, `NOTRECODE_HOME` unchanged), not to a scratch home. `node plugins/watchtower/scripts/generate-comparison.ts` is the other path and is deliberately different: it renders one report from a disposable SQLite database, so it records no receipts (nothing counts as a scheduled run) and never counts as coverage. Two checks say which happened, without starting a run:

```sh
notre watchtower sources --json   # per source: lastScanAt and lastHead; null means never scanned in this home
notre watchtower diff --json      # since the last recorded report: commits and feature-map status changes
```

```cron
# crontab -e: every Monday 08:00
0 8 * * 1  cd ~/dev/notrecode && notre op run runs.start '{"kind":"watchtower.weekly","input":{}}'
```

```xml
<!-- ~/Library/LaunchAgents/dev.notrecode.watchtower.plist; launchctl load it -->
<plist version="1.0"><dict>
  <key>Label</key><string>dev.notrecode.watchtower</string>
  <key>ProgramArguments</key><array><string>/bin/sh</string><string>-lc</string>
    <string>cd ~/dev/notrecode &amp;&amp; notre op run runs.start '{"kind":"watchtower.weekly","input":{}}'</string></array>
  <key>StartCalendarInterval</key><dict><key>Weekday</key><integer>1</integer><key>Hour</key><integer>8</integer></dict>
</dict></plist>
```

## Configuration (`WatchtowerOptions`)

| Option             | Default                                                                         | Effect                                                                                                                                                                                                                                                                      |
| ------------------ | ------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sources`          | `defaultSources` (38 projects in 6 cohorts, local checkouts + git + docs pages) | `{ id, name, cohort?, repo?, localPath?, refreshLocal?, docs?, packageDirs?, changelog?, configSchemas?, docsUrls?, feeds?, help?, helpFiles? }`; `cohort` picks the matrix section (the first cohort gets the full matrix with evidence, later ones a compact glyph table) |
| `home`             | `NOTRECODE_HOME`, else `$HOME/.notrecode`                                       | Git cache in `<home>/watchtower/sources`.                                                                                                                                                                                                                                   |
| `maxCommits`       | 50                                                                              | Commits kept per source per scan.                                                                                                                                                                                                                                           |
| `commandTimeoutMs` | 60 000                                                                          | Kill a git or `--help` command after this.                                                                                                                                                                                                                                  |
| `oursRoot`         | unset                                                                           | NOTREcode checkout whose plugin/package READMEs feed the `ours` column next to the registry.                                                                                                                                                                                |
| `curated`          | `[]`                                                                            | `{ feature, project, status, evidence }` overrides of the built-in baseline.                                                                                                                                                                                                |
| `summarize`        | off                                                                             | `{ enabled, model = 'deepseek/deepseek-chat', maxOutputTokens = 400 }`: a `finalize` on `watchtower.scan` that summarizes each changed source through `models.invoke`. Spends tokens, hence off.                                                                            |
| `advisory`         | `off`                                                                           | `'off'` or `'decide'`: when `decide`, every weak detection (a `partial`, or a `yes` no command or package backs) is put to `decide.ask`, and its verdict is recorded beside the rule's status, never in place of it. Spends a model turn per weak feature, hence off.       |

## Design

1. **Deterministic first.** Extractors read doc headings (Markdown, HTML), `--help` commands and flags (three layouts: `Commands:`, `SUBCOMMANDS`, `<cli> <cmd>`), package/plugin directory names (scoped `@x/*` expanded), the newest changelog section, release feeds (each entry's title and the list items of its notes, without GitHub's `by @user in #123` credits; a note written twice keeps its English half) and JSON Schema property paths. A catalog of 87 features (14 groups) matches them with regexes: a command, package or registry operation is proof (`yes`), one weak signal is `partial`, nothing is `no` — rendered `?`, because “not seen” proves nothing.
2. **Curated baseline wins, extractors keep it honest.** `src/catalog.ts` holds the hand-checked status per project (dated `curatedAt`, evidence from plans/14-gap-audit.md, plugins/mcp/README.md (tool surface), plans/13-cli.md, the checkouts at their tip and `--help`). A cell that names a commit, a changelog version or a date was read at that commit or on that day; a competitor change seen only in a secondary source is `partial` and says so. When extractors strongly see a feature the baseline says is absent, the report lists it under “Needs review”. The first real run found t3code's scheduled tasks and `/goal` support this way; the 2026-11-25 refresh found opencode's built-in browser and automations, t3code's durable workflows, and codex's model-scored approvals.
3. **Read-only.** A local checkout is read in place and never pushed; only one marked `refreshLocal` (a reference copy, clean, not a jj repository) is fetched and checked out detached at its remote tip before an online scan; remote sources live in watchtower's own cache (blobless clone, `fetch --prune`, detached checkout of `origin/HEAD`). `GIT_TERMINAL_PROMPT=0` so a scheduled scan cannot hang on credentials. Nothing fails a scan: a missing path, failed clone or absent CLI becomes a warning with the fix.
4. **Snapshots in SQLite** (`watchtower_scans`, `watchtower_snapshots` with the signals, `watchtower_reports` with the rendered map), so the feature map rebuilds without re-reading and `diff` compares against the last report. An offline scan or a failed docs fetch keeps the last signals for that URL; a successful fetch replaces them.
5. **The weekly run is a separate plugin**, so `watchtowerPlugin` loads without `@notrecode/runs`; each step is a journaled activity, so a crash after the scan resumes at the report, and the run's receipt (`watchtower_runs`) is opened before the first activity: a crash between them is visible as an unfinished receipt instead of a silent gap. Its due check looks at every source separately, because the date it compares is the latest _attempt_ per source, not proof that attempt succeeded: a scan that only warned still counts as read, and the warning stays in the report.
6. **A second opinion, off by default.** `advisory: 'decide'` puts each weak detection to the decision seam, `decide.ask` by id (`Extractors.kernelJudge`), with the feature name as the question, the bar the extractors apply as the criteria and the matched signals as the evidence. The verdict lands in `Detection.advice` (`{ status, reason, decidedBy }`) beside the rule's own `status`, which is never rewritten; a call that fails (no judge loaded, an abstention, a refusal, a spent budget) leaves the rule's result alone. The seam is exported (`Extractors.advise`) and needs no `@notrecode/decide` dependency, so an installation without the judge simply gets the deterministic answer.
7. **Spans:** `watchtower scan`, `watchtower source scan`, `watchtower source read`, `watchtower git sync`, `watchtower git refresh`, `watchtower help read`, `watchtower page fetch`, `watchtower feed fetch`, `watchtower report` (ids and counts only).

## Design: the panel

One feed of commits and newly detected features, newest first, grouped by day with the project on each line (Feedly
and Readwise Reader), a chip per project with its count, and a short "needs attention" block first (Renovate's
dashboard: never-scanned sources folded into one line, scans older than 30 days, at most 3 rows); the sources come last
behind one disclosure. Not yet: release-note lines (the diff carries commits only), a read cursor, j/k keys.

## Tests

`pnpm exec vitest run plugins/watchtower`: extractors on real `--help` excerpts and fixture Markdown (`extract.test.ts`); feature map from fixture projects with the registry and README `ours` column, report rendering and write, diff between scans, model summary on/off with the scripted provider, the weekly run kind under `TestClock` (`watchtower.test.ts`); the schedule it owns, its trigger and the receipt a fired day leaves behind, on and off (`runs.test.ts`, `TestClock`); the advisory judge on and off against a rules judge over a hand-labeled corpus, with the rule's status checked to survive every verdict (`advisory.test.ts`); pure rendering and ranking (`report.test.ts`); Atom and RSS release feeds — the entry reader on both shapes and on GitHub-shaped release-note bodies, and a served feed reaching the scan, the report and an offline or HTTP-error scan, plus the warning a non-feed body leaves (`feed-entries.test.ts`, `feeds.system.test.ts`); two temp git repositories — one cloned and fetched, one read in place — across three scans, a report and a diff, and a shallow reference copy moved to its remote tip while a dirty one stays put (`scan.system.test.ts`).

## Open

1. The CLI registers `watchtowerPlugin` (`notre op run watchtower.*` works); the script still mirrors `notre ops --json` for the `ours` column, minus the `watchtower.*` operations it loads itself.
2. The schedule is registered from the plugin's own setup through `triggers.create`/`update` by id; a config field for it still has to be threaded through the `watchtower` entry (`src/builtin.ts`; `weekly` today carries only `WeeklyOptions`), so the CLI/TUI path reaches it by passing the second argument.
3. Docs-only sources (Conductor, Cursor, Zed, Amp, Delta, Factory) still show only their curated cells until an online scan through the runtime; a feed is read only for sources that list one.
4. DSH's default `localPath` is the versioned pnpm store path of this machine; it breaks on a DSH upgrade (the scan then warns). It is a package store with no git history, so DSH's changes come from its GitHub releases feed; the runtime knows the install path and could pass it for the docs and package signals.
5. Extra catalog features come from code (`catalog.ts`); configuration can override statuses but not add features yet.
6. Detection is regex-based and English-only; the model summary is the place for nuance, and it is off until measured. Broad patterns (`terminal`, `import`, `review`) produced false hits on the 2026-11-24 cohort scan and were narrowed; a feature with no curated cell for a project shows only extractor evidence.
7. The `~/.references` checkouts are shared by every workspace on the machine; a scan that refreshes one moves it for all of them, which is what they are for, but a reader mid-scan in another workspace can see the tree change.
8. `advisory: 'decide'` is exported and tested (`Extractors.advise`, `Extractors.kernelJudge`) but `watchtowerPlugin` and `buildFeatureMap` do not call it yet, and the feature map has no place to render `Detection.advice`: wiring both is what makes the option observable from `notre`.
