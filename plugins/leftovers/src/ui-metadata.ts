/**
 * The Leftovers panel and its Settings row as data, in the shape `ui.contributions` lists (the `PanelKind` and
 * `SettingsSection` variants of `UiContribution`): the palette, the launcher and the TUI reach them without loading a
 * view.
 *
 * Local interfaces rather than values typed by `@notrecode/docklayout/contracts`, because `plugins/leftovers` cannot
 * depend on the layout package: `node --run lint:cycles` reports the cycle docklayout → mcp → tools-core → inbox →
 * observability → runs → leftovers → threads → docklayout. `contributeUi` selects `ui.contributions` by id in
 * `plugin.ts`, so a kernel without the layout plugin still loads this one.
 * `apps/web/test/ui-metadata-contract.test.ts` pins these entries to the contract, by decoding them and by holding their
 * type where both packages are visible, since this one cannot say `satisfies UiContribution` at home.
 */
export interface LeftoversPanelEntry {
  readonly _tag: 'PanelKind'
  readonly plugin: string
  readonly id: string
  readonly title: string
  readonly description: string
  readonly keywords: string
  readonly category?: 'agents' | 'work' | 'code' | 'system' | 'people'
  readonly icon: string
  /** Two panels keep their own grouping, filter and selection (writing plugins, rule 7). */
  readonly multiple: true
  /** The root path a cross-link from the Storage panel names, so a link opens the panel filtered to that copy. */
  readonly params: ReadonlyArray<string>
  readonly source: { readonly _tag: 'Island'; readonly module: string }
}

export interface LeftoversSettingsEntry {
  readonly _tag: 'SettingsSection'
  readonly plugin: string
  readonly id: string
  readonly title: string
  readonly group: 'plugins'
  readonly category: 'data'
  readonly keywords: string
  readonly description: string
  readonly icon?: string
  readonly source: { readonly _tag: 'Island'; readonly module: string }
}

/**
 * The panel (owner round 84): leftovers get their own view instead of a Settings page — one table grouped by the reason a
 * copy needs a decision or by kind, the work it holds as rows, per-row land / abandon / remove receipts, bulk selection
 * and a keyboard path. `path` is what the Storage panel's cross-link carries, `thread` what the Clean-up card's does.
 */
export const leftoversPanel = {
  _tag: 'PanelKind',
  plugin: 'leftovers',
  id: 'leftovers',
  title: 'Leftovers',
  category: 'code',
  description: 'What the installation no longer needs: decide per copy — land its work, abandon it, or remove it.',
  keywords: 'cleanup leftovers stale worktrees workspaces abandoned disk land abandon remove',
  icon: 'trash',
  multiple: true,
  params: ['path', 'thread'],
  source: { _tag: 'Island', module: '@notrecode/leftovers/ui/panel' },
} satisfies LeftoversPanelEntry

/**
 * Settings › Leftovers keeps only the settings (grace period, kinds, auto-scan) and one way out to the panel; the
 * leftover list itself is not drawn here any more (owner round 84).
 */
export const leftoversSettingsSection = {
  _tag: 'SettingsSection',
  plugin: 'leftovers',
  id: 'leftovers.settings',
  title: 'Leftovers',
  group: 'plugins',
  category: 'data',
  keywords: 'cleanup worktrees processes grace period auto-scan',
  description: 'Grace period, the kinds to list, and auto-scan.',
  icon: 'trash',
  source: { _tag: 'Island', module: '@notrecode/leftovers/ui/settings' },
} satisfies LeftoversSettingsEntry

/** What the installation no longer needs (`leftovers.list`), counted for `notre status`: the list is `notre leftovers`. */
export const leftoversStatusItem = {
  _tag: 'StatusItem',
  plugin: 'leftovers',
  id: 'count',
  title: 'Leftovers',
  query: { operation: 'leftovers.list', field: 'items' },
  label: ['leftovers {count} · notre leftovers'],
  hiddenByDefault: true,
  command: { command: 'page.panel.open', input: { kind: 'leftovers' } },
} as const

/**
 * The Clean-up card beside a thread: what will be kept, run, turned off, stopped or deleted once the thread is archived
 * and a person confirms, like the function an effect returns. It shows the last look and when that was, and never
 * searches: looking takes seconds and every thread opened would pay for it. Its one action opens the review, which looks.
 */
export const threadCleanupCard = {
  _tag: 'ContextCard',
  plugin: 'leftovers',
  id: 'cleanup',
  title: 'Clean-up',
  icon: 'trash',
  rank: 340,
  query: { operation: 'leftovers.known', input: { thread: '{threadId}' } },
  has: { field: 'shown' },
  unknown: { field: 'known', equals: false },
  needs: { field: 'plan.ready', reason: ['{plan.head}'] },
  summary: ['{plan.head}', 'Not looked up yet'],
  facts: [
    { label: 'Looked up', value: ['{read}'] },
    { label: 'When', value: ['{plan.note}'] },
    { label: 'Started by', value: ['{plan.by}'] },
    { label: 'Not read', value: ['{plan.unread}'] },
  ],
  rows: {
    list: 'items',
    label: ['{title}'],
    value: ['{plan.label}'],
    tone: 'plan.tone',
    wrap: true,
    lead: true,
    detail: ['{plan.why} · {plan.credit}', '{plan.why}', '{plan.credit}'],
  },
  actions: [
    {
      id: 'look',
      title: 'Preview clean-up',
      icon: 'trash',
      when: { field: 'known', equals: false },
      command: 'page.panel.open',
      input: { kind: 'leftovers', params: { thread: '{threadId}' } },
    },
    {
      id: 'preview',
      title: 'Preview clean-up',
      icon: 'trash',
      when: { field: 'plan.ready', equals: false },
      command: 'page.panel.open',
      input: { kind: 'leftovers', params: { thread: '{threadId}' } },
    },
    {
      id: 'review',
      title: 'Review clean-up',
      icon: 'trash',
      when: { field: 'plan.ready' },
      primary: true,
      command: 'page.panel.open',
      input: { kind: 'leftovers', params: { thread: '{threadId}' } },
    },
  ],
} as const
