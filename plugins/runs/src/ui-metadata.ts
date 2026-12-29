import type { UiContribution } from '@notrecode/runtime-contracts/ui'

/**
 * The Runs panel as data, in the shape `ui.contributions` lists (`plugins/docklayout/src/contracts.ts`, the
 * `PanelKind` variant of `UiContribution`): the palette, the layout and the TUI reach it without loading a view.
 *
 * Plain data here rather than a value typed by `@notrecode/docklayout/contracts`, because `plugins/runs` cannot depend on
 * the layout package: the cycle would be docklayout → mcp → tools-core → inbox → runs. The kernel's `contributeEach`
 * selects `ui.contributions` by id instead (the same seam `plugins/secret-stores` uses for `installation.doctor`), so a
 * kernel without the layout plugin still loads this one. `plugins/runs/test/ui.effect.test.ts` pins the exact value, and
 * the layout decodes it with its own Schema when the page registers the entry.
 */
export interface RunsPanelKind {
  readonly _tag: 'PanelKind'
  readonly plugin: string
  readonly id: string
  readonly title: string
  /** The job the view serves, as the contract's `PanelKind.category`. */
  readonly category?: 'agents' | 'work' | 'code' | 'system' | 'people'
  /** One line the launcher and the palette draw under the title. */
  readonly description?: string
  readonly icon?: string
  /** `true`: two panels of this kind are useful side by side, and each keeps its own filter. */
  readonly multiple?: boolean
  /** The params the body reads (`IslandParams`). */
  readonly params?: ReadonlyArray<string>
  /** The view's own actions, drawn by the frame on its title row or sidebar bar (`PanelKind.actions`). */
  readonly actions?: ReadonlyArray<{
    readonly id: string
    readonly title: string
    readonly icon?: string
    readonly command: string
    readonly input?: { readonly [key: string]: string }
    readonly primary?: boolean
  }>
  readonly source: { readonly _tag: 'Island'; readonly module: string }
}

/**
 * A run row (`data-run`, the Runs list, the timeline's turns, a budget's held runs): Mod+. lists the exposed operations
 * that take a `runId`, Cancel on Enter and Retry on Mod+Enter. Plain data for the same reason as the panels above.
 */
export const runRowKind = {
  _tag: 'RowKind',
  plugin: 'runs',
  id: 'runs.run',
  kind: 'run',
  title: 'Run',
  icon: 'play',
  attribute: 'data-run',
  fields: ['runId'],
  rowActions: ['runs.cancel', 'runs.retry', 'runs.pause', 'runs.resume', 'runs.get', 'runs.timeline', 'runs.fork'],
} as const

/** The runs list panel: its own `./ui/runs` export, loaded when a panel first draws it. */
export const runsPanel = {
  _tag: 'PanelKind',
  plugin: 'runs',
  id: 'runs',
  title: 'Runs',
  category: 'work',
  description: 'Every durable run: turns, jobs and workflows.',
  icon: 'clock',
  multiple: true,
  /** `runId`: the run the panel opens on, filtered to it (a run id an answer names, `markdown.inline:code`). */
  params: ['runId'],
  // What runs on the other machines this installation knows, one press from the local list.
  actions: [{ id: 'elsewhere', title: 'Show runs elsewhere', icon: 'monitor', command: 'page.panel.open', input: { kind: 'elsewhere' }, primary: true }],
  source: { _tag: 'Island', module: '@notrecode/runs/ui/runs' },
} satisfies RunsPanelKind

/**
 * The "Running elsewhere" panel: what runs on the servers, peers, workers and shared threads this installation knows
 * (`runs.elsewhere`), with the probe behind its own Check now button. Its own `./ui/elsewhere` export, so a page that
 * never opens it never loads it.
 */
export const elsewherePanel = {
  _tag: 'PanelKind',
  plugin: 'runs',
  id: 'elsewhere',
  title: 'Running elsewhere',
  category: 'work',
  description: 'Work this installation runs on other machines.',
  icon: 'monitor',
  multiple: true,
  source: { _tag: 'Island', module: '@notrecode/runs/ui/elsewhere' },
} satisfies RunsPanelKind

/** The "Rights and changes" panel: what agents may do because a person said yes, each with Take back. */
export const rightsPanel = {
  _tag: 'PanelKind',
  plugin: 'runs',
  id: 'rights',
  title: 'Rights and changes',
  category: 'work',
  description: 'What you allowed agents to change or run, with a way back.',
  icon: 'sliders',
  multiple: true,
  source: { _tag: 'Island', module: '@notrecode/runs/ui/rights' },
} satisfies RunsPanelKind

export const poolChip = {
  _tag: 'SlotItem',
  plugin: 'runs',
  slot: 'statusbar.items',
  id: 'runs.here',
  title: 'Running here',
  source: { _tag: 'Island', module: '@notrecode/runs/ui/pool-chip' },
} satisfies UiContribution

/**
 * What runs on this machine, as a status item: the bar's count of threads running and in line for a slot (or, with none, of those parked), and the rows `notre status` prints
 * under Activity (`runs.statusLines`). On the bar without a setting (owner, 2026-12-25); it draws nothing while nothing runs.
 */
export const runsStatusItem = {
  _tag: 'StatusItem',
  plugin: 'runs',
  id: 'here',
  drawnBy: poolChip.id,
  title: 'Running here',
  icon: 'play',
  // Re-read when a run starts, parks or settles, never on a timer: the rows are runs' states.
  query: { operation: 'runs.statusLines', field: 'lines', watch: 'runs.watchLifecycle', watchSnapshot: false },
  label: ['{working} running · {inLine} in line', '{working} running', '{inLine} in line', '{count} waiting'],
  lines: 'lines',
  // Named threads, not ids (owner, 2026-12-26). Without the threads plugin the list says it could not be read and keeps its footer.
  rows: { operation: 'threads.atWork', more: 'All runs' },
  command: { command: 'page.panel.open', input: { kind: 'runs' } },
} satisfies UiContribution

/**
 * Where else work could be (`runs.elsewhereLines`): the servers, machines, fleet workers and threads this installation
 * knows, printed under Elsewhere. `notre status --probe` sends `probe`, the only read that asks a peer.
 */
export const elsewhereStatusItem = {
  _tag: 'StatusItem',
  plugin: 'runs',
  id: 'elsewhere',
  title: 'Running elsewhere',
  icon: 'monitor',
  query: { operation: 'runs.elsewhereLines', field: 'lines', probe: { probe: true } },
  label: ['{count} elsewhere'],
  lines: 'lines',
  section: 'Elsewhere',
  hiddenByDefault: true,
  command: { command: 'page.panel.open', input: { kind: 'elsewhere' } },
} satisfies UiContribution

/**
 * A run id an answer writes as inline code, as a link to it in the Runs panel: a slot item of `markdown.inline:code` for
 * a bare UUID. The timeline offers one here only after no thread answered for it; the chip stays code when no run does.
 */
export const runChip = {
  _tag: 'SlotItem',
  plugin: 'runs',
  slot: 'markdown.inline:code',
  id: 'runs.run-code',
  title: 'Run',
  when: [{ param: 'value', matches: '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' }],
  source: { _tag: 'Island', module: '@notrecode/runs/ui/run-chip' },
} satisfies UiContribution

export const runsSettings = {
  _tag: 'SettingsSection',
  plugin: 'runs',
  id: 'runs.limits',
  description: 'Set how many agents can run at once and when work starts automatically.',
  title: 'Runs',
  group: 'plugins',
  keywords: 'minimum maximum running agents limits',
  draws: ['runs.minRunningTurns', 'runs.maxRunningTurns'],
  source: { _tag: 'Island', module: '@notrecode/runs/ui/pool-control' },
} satisfies UiContribution
