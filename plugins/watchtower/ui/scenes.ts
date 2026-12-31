import { defineScenes } from '@notrecode/ui-scenes/contracts'
import type { SourceDiff, StatusChange } from '../src/contracts.ts'

/**
 * The TUI Watchtower screen's scenes (`plugins/watchtower/src/tui/watchtower.ts`, VISION 3.29, plans/sandbox.md chunk A):
 * the watch list before any project was scanned (no age, no gap yet), the read still in flight, a read that failed, and a
 * watch list with one project scanned, one never, a commit that moved and the two gaps that followed it.
 *
 * A moment in a capture never moves: `ago` reads `scannedAt` against the wall clock and clamps a stamp in the future to
 * `0m ago`, and `day` prints a fixed instant as its own date, so both rows read the same on every run.
 */

/** Far enough ahead that every age clamps to `0m ago` for as long as this capture is read. */
const justNow = 4_000_000_000_000

/** The report this diff is compared against, 2026-11-24T00:00:00Z, fixed so the row that names it never changes. */
const reported = 1_795_478_400_000

const cell = (status: 'yes' | 'no' | 'unknown') => ({ status, origin: 'curated' as const, evidence: [], review: null })

/** One watched project: its own cohort, the head it was read at, and when. */
const project = (input: { readonly id: string; readonly name: string; readonly head: string | null; readonly scannedAt: number | null }) => ({
  id: input.id,
  name: input.name,
  cohort: 'Harnesses',
  head: input.head,
  scannedAt: input.scannedAt,
})

const projects = [
  project({ id: 'opencode', name: 'opencode', head: 'b135b59e2960', scannedAt: justNow }),
  project({ id: 't3code', name: 't3code', head: null, scannedAt: null }),
]

/** A gap is a feature a watched project has and notrecode does not: the row needs one project cell at `yes`. */
const gap = (input: { readonly id: string; readonly group: string; readonly name: string; readonly priority: number }) => ({
  id: input.id,
  group: input.group,
  name: input.name,
  priority: input.priority,
  ours: cell('no'),
  cells: { opencode: cell('yes'), t3code: cell('no') },
})

const rows = [
  gap({ id: 'f-remote-attach', group: 'UI/CLI', name: 'attach a terminal to a running server', priority: 1 }),
  gap({ id: 'f-undo-window', group: 'agent loop', name: 'a configurable undo window before a write applies', priority: 2 }),
]

const featureMap = (input: { readonly projects: ReadonlyArray<ReturnType<typeof project>>; readonly rows: ReadonlyArray<ReturnType<typeof gap>> }) => ({
  at: reported,
  // No scan has been recorded yet in the empty scene, which is what the rows say: an unknown age, never a fresh zero.
  scanId: null,
  curatedAt: '2026-11-24',
  projects: [...input.projects],
  rows: [...input.rows],
})

const diff = (input: { readonly sources: ReadonlyArray<SourceDiff>; readonly statusChanges: ReadonlyArray<StatusChange> }) => ({
  sinceReportId: 'rep-1',
  sinceAt: reported,
  sources: [...input.sources],
  statusChanges: [...input.statusChanges],
  newCommits: input.sources.reduce((total, change) => total + change.commits.length, 0),
})

const commit = {
  hash: 'b135b59e2960aa',
  at: '2026-11-30T03:15:00.000Z',
  author: 'Sam',
  subject: 'feat(tui): draw every screen from its plugin’s scenes',
}

/** The terminal pairs itself on connect, so every scene answers that lease too, with a fixed id. */
const lease = {
  ok: true as const,
  output: {
    _tag: 'Opened' as const,
    pairing: '33333333-4444-5555-6666-777777777777',
    expiresAt: reported + 300_000,
    participant: 'owner',
  },
}

/** One storage failure every read of the error scene meets: the panel says it once. */
const catalogUnreadable = { ok: false as const, error: 'WatchtowerFailure: the catalog is unreadable — run `notre watchtower scan` to rebuild it' }

const nothing = diff({ sources: [], statusChanges: [] })

/** What `watchtower.sources` answers for the web panel: one row per watched project and its last scan, if any. */
const watchedRow = (input: { readonly id: string; readonly name: string; readonly at: number | null; readonly head?: string }) => ({
  source: { id: input.id, name: input.name },
  lastScanAt: input.at,
  lastHead: input.at === null ? null : (input.head ?? 'b135b59e2960'),
})

const sourcesOf = (rows: ReadonlyArray<ReturnType<typeof watchedRow>>) => ({ ok: true as const, output: [...rows] })

/** 2026-12-04T09:00:00Z: when the realistic scene's last scan ran. */
const scannedAt = 1_796_374_800_000
const dayMillis = 86_400_000

/** The owner's watch list as it really reads: four projects scanned this week, one a month and a half ago, the rest never. */
const neverScanned = [
  ['dshfiles', 'dshfiles'],
  ['pi', 'pi'],
  ['goose', 'Goose'],
  ['paperclip', 'Paperclip'],
  ['gas-city', 'Gas City'],
  ['symphony', 'Symphony'],
  ['multica', 'Multica'],
  ['vibe-kanban', 'Vibe Kanban'],
  ['temporal-agent-kit', 'Temporal Agent Kit'],
  ['paseo', 'Paseo'],
  ['cmux', 'cmux'],
  ['emdash', 'Emdash'],
  ['happier', 'Happier'],
  ['orca', 'Orca'],
  ['paradev', 'Paradev'],
  ['devlanes', 'devlanes'],
  ['conductor', 'Conductor'],
  ['cursor', 'Cursor'],
  ['zed-agent', 'Zed agent'],
  ['amp', 'Amp'],
  ['factory', 'Factory'],
] as const

const realisticSources = [
  watchedRow({ id: 't3code', name: 't3code', at: scannedAt, head: '9f2c41ab77e0' }),
  watchedRow({ id: 'opencode', name: 'OpenCode', at: scannedAt, head: 'b135b59e2960' }),
  watchedRow({ id: 'claude-code', name: 'Claude Code', at: scannedAt, head: '4d1e0c9a3b21' }),
  watchedRow({ id: 'codex', name: 'Codex', at: scannedAt - dayMillis, head: '77ab9e10c4f2' }),
  watchedRow({ id: 'dsh', name: 'DSH', at: scannedAt - 45 * dayMillis, head: '0c3d5e7f9a1b' }),
  ...neverScanned.map(([id, name]) => watchedRow({ id, name, at: null })),
]

const commitOn = (hash: string, at: string, subject: string) => ({ hash, at, author: 'upstream', subject })

const realisticDiff = diff({
  sources: [
    {
      sourceId: 't3code',
      fromHead: '1a2b3c4d5e6f',
      toHead: '9f2c41ab77e0',
      commits: [
        commitOn('9f2c41ab77e0aa', '2026-12-04T07:40:00.000Z', 'feat(mcp): serve signed-in MCP servers to every CLI agent'),
        commitOn('8e1b30aa66d0bb', '2026-12-03T16:12:00.000Z', 'fix(diff): review the files a stopped turn changed'),
      ],
      featuresAdded: ['MCP gateway for CLI agents'],
      featuresRemoved: [],
    },
    {
      sourceId: 'opencode',
      fromHead: 'aaaaaaa1111',
      toHead: 'b135b59e2960',
      commits: [
        commitOn('b135b59e2960aa', '2026-12-04T03:15:00.000Z', 'feat(mcp): keep tools listed and reconnect on the next call'),
        commitOn('a024a48d1850bb', '2026-12-02T11:02:00.000Z', 'feat(palette): jump to a session by pasting its id'),
      ],
      featuresAdded: [],
      featuresRemoved: [],
    },
    {
      sourceId: 'claude-code',
      fromHead: '3c0d9b8a2a10',
      toHead: '4d1e0c9a3b21',
      commits: [
        commitOn('4d1e0c9a3b21cc', '2026-12-03T21:30:00.000Z', 'Interrupt hook event says who stopped the turn'),
        commitOn('3c0d9b8a2a10dd', '2026-12-02T09:45:00.000Z', '/code-review follows folder-level REVIEW.md files'),
      ],
      featuresAdded: [],
      featuresRemoved: [],
    },
    {
      sourceId: 'codex',
      fromHead: '66aa8d00b3e1',
      toHead: '77ab9e10c4f2',
      commits: [commitOn('77ab9e10c4f2ee', '2026-12-02T14:20:00.000Z', 'hooks: onFailure block makes a failing PreToolUse hook stop the tool')],
      featuresAdded: [],
      featuresRemoved: [],
    },
  ],
  statusChanges: [],
})

export default defineScenes({
  plugin: 'watchtower',
  scenes: [
    {
      id: 'watchtower-empty',
      label: 'Nothing scanned yet: the watch list names two projects and their unknown age',
      state: 'empty',
      viewport: 'desktop',
      fixtures: [
        {
          operation: 'watchtower.featuremap',
          reply: {
            ok: true,
            output: featureMap({
              projects: [
                project({ id: 'opencode', name: 'opencode', head: null, scannedAt: null }),
                project({ id: 't3code', name: 't3code', head: null, scannedAt: null }),
              ],
              rows: [],
            }),
          },
        },
        { operation: 'watchtower.diff', reply: { ok: true, output: { ...nothing, sinceReportId: null, sinceAt: null } } },
        {
          operation: 'watchtower.sources',
          reply: sourcesOf([watchedRow({ id: 'opencode', name: 'opencode', at: null }), watchedRow({ id: 't3code', name: 't3code', at: null })]),
        },
        { operation: 'tui.pair', reply: lease },
      ],
    },
    {
      id: 'watchtower-loading',
      label: 'Reading the watch list',
      state: 'loading',
      viewport: 'desktop',
      fixtures: [{ operation: 'tui.pair', reply: lease }],
    },
    {
      id: 'watchtower-error',
      label: 'The read failed',
      state: 'error',
      viewport: 'desktop',
      fixtures: [
        { operation: 'watchtower.featuremap', reply: catalogUnreadable },
        { operation: 'watchtower.sources', reply: catalogUnreadable },
        { operation: 'watchtower.diff', reply: catalogUnreadable },
        { operation: 'tui.pair', reply: lease },
      ],
    },
    {
      id: 'watchtower-populated',
      label: 'One project scanned, one never, one commit since the report and the two gaps it left',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [
        { operation: 'watchtower.featuremap', reply: { ok: true, output: featureMap({ projects, rows }) } },
        {
          operation: 'watchtower.diff',
          reply: {
            ok: true,
            output: diff({
              sources: [
                {
                  sourceId: 'opencode',
                  fromHead: 'aaaaaaa1111',
                  toHead: 'b135b59e2960',
                  commits: [commit],
                  featuresAdded: ['attach a terminal to a running server'],
                  featuresRemoved: [],
                },
              ],
              statusChanges: [{ featureId: 'f-remote-attach', projectId: 'opencode', before: 'unknown', after: 'yes' }],
            }),
          },
        },
        {
          operation: 'watchtower.sources',
          reply: sourcesOf([watchedRow({ id: 'opencode', name: 'opencode', at: justNow }), watchedRow({ id: 't3code', name: 't3code', at: null })]),
        },
        { operation: 'tui.pair', reply: lease },
      ],
    },
    {
      id: 'watchtower-phone',
      label: 'The watch list as it reads after a week: seven changes in four projects, one outdated scan, 21 projects never scanned',
      state: 'phone',
      viewport: 'phone',
      fixtures: [
        { operation: 'watchtower.featuremap', reply: { ok: true, output: featureMap({ projects, rows }) } },
        { operation: 'watchtower.diff', reply: { ok: true, output: realisticDiff } },
        { operation: 'watchtower.sources', reply: sourcesOf(realisticSources) },
        { operation: 'tui.pair', reply: lease },
      ],
    },
    // The status item (`watchtowerStatus`, additions A7): data the page draws with its generic chip, from `watchtower.diff`.
    {
      id: 'watchtower-status',
      label: 'The status bar item after a scan: Watchtower · N new',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [{ operation: 'watchtower.diff', reply: { ok: true, output: realisticDiff } }],
    },
    {
      id: 'watchtower-status-phone',
      label: 'The status bar item on a phone, a 44 px target',
      state: 'phone',
      viewport: 'phone',
      fixtures: [{ operation: 'watchtower.diff', reply: { ok: true, output: realisticDiff } }],
    },
  ],
})
