import { PageCommands } from '@notrecode/runtime-contracts/page-commands'
import type { UiContribution } from '@notrecode/runtime-contracts/ui'
import { Schema } from 'effect'

/**
 * Usage as a panel: cost, tokens, requests and limits. `rail: true` gives it a tab in the left rail; a dashboard is
 * unreadable 240 px wide, so the palette opens it in the main area (`opensIn: 'main'`).
 */
export const usagePanel = {
  _tag: 'PanelKind',
  plugin: 'usage',
  id: 'usage',
  title: 'Usage',
  category: 'system',
  icon: 'chart',
  multiple: false,
  rail: true,
  opensIn: 'main',
  description: 'Cost, tokens, requests and limits by model, account and project',
  // From what a request cost to the spans that spent it; dimmed while tracing is off.
  actions: [{ id: 'traces', title: 'Show traces', icon: 'gantt', command: 'page.panel.open', input: { kind: 'traces' }, primary: true }],
  source: { _tag: 'Island', module: '@notrecode/usage/ui/usage' },
} satisfies UiContribution

/**
 * Usage as a place of a phone's bottom bar, for who wants it in one tap: Settings › Page regions adds it. It starts out of the
 * bar (owner, 2026-12-26: "keep search; rm usage"), a row of the More sheet like every other view.
 */
export const usagePhonePlace = {
  _tag: 'SlotItem',
  plugin: 'usage',
  slot: 'shell.phone-bar',
  id: 'usage',
  title: 'Usage',
  icon: 'chart',
  rank: 400,
  hiddenByDefault: true,
  // What the panel reads first: a page it is refused to (a guest's) has no place for it either.
  requires: ['usage.dashboard'],
  source: { _tag: 'Command', command: 'page.panel.open', input: { kind: 'usage' } },
} satisfies UiContribution

/** `/usage`: the Usage panel on the page; a terminal prints the report by participant (`--group-by thread|model`). */
export const usageCommand = {
  _tag: 'ComposerCommand',
  plugin: 'usage',
  id: 'usage.open',
  slash: 'usage',
  title: 'Usage',
  description: 'Cost, tokens and requests by participant, thread or model.',
  icon: 'chart',
  section: 'commands',
  run: { _tag: 'Page', command: 'page.panel.open', input: { kind: 'usage' } },
  terminal: { _tag: 'Operation', operation: 'usage.report', input: { groupBy: 'participant' } },
} satisfies UiContribution

/** Settings › Usage ↗: a link to the panel (Settings holds configuration only). Listed while usage is on. */
export const usageSettingsLink = {
  _tag: 'SettingsSection',
  plugin: 'usage',
  id: 'usage',
  title: 'Usage',
  group: 'harness',
  category: 'data',
  icon: 'chart',
  keywords: 'tokens cost spend model account project thread chart quota requests latency cache',
  description: 'Cost, tokens, requests and limits by model, account and project.',
  opens: 'usage',
} satisfies UiContribution

/**
 * dshfiles' composer statistics on the meter line under the composer card (owner round 38): turns and steps open Thread
 * statistics, tokens open Token usage. Last on the line, at its end.
 */
export const threadMeter = {
  _tag: 'SlotItem',
  plugin: 'usage',
  slot: 'thread.composer.meter',
  id: 'usage.meter',
  destinations: [{ slot: 'thread.composer.start', title: 'message box' }],
  viewModes: [{ id: 'compact', title: 'Compact' }],
  title: 'Thread statistics and token usage',
  // After the thread's settings the line holds on a wide page (its folder, approval mode and auto-retry).
  rank: 1000,
  source: { _tag: 'Island', module: '@notrecode/usage/ui/thread-meter' },
} satisfies UiContribution

/** The page event `page.usage.show` sends: the Usage page in the named panel hears it. */
export const usageShowEvent = 'notre:usage.show'

/**
 * `page.usage.show { choice }`: the usage page's chords of the t3code keymap (c, t, l and the period chords) as one typed
 * command. `cost` and `tokens` show the overview measuring that, `limits` the Quota tab, and `day`, `week`, `month` or
 * `quarter` the window of the last 1, 7, 30 or 90 days. It acts on the Usage panel that has the focus; reads only.
 */
export const usageShowCommand = {
  _tag: 'PageCommand',
  plugin: 'usage',
  id: 'page.usage.show',
  title: 'Show a usage measure or window',
  description:
    'On the focused Usage panel: `cost` or `tokens` shows the overview measuring that, `limits` the Quota tab, `day`, `week`, `month` or `quarter` the last 1, 7, 30 or 90 days. Changes only what the page shows.',
  input: PageCommands.input(Schema.Struct({ choice: Schema.Literals(['cost', 'tokens', 'limits', 'day', 'week', 'month', 'quarter']) })),
  authority: 'any',
  readOnly: true,
  run: { _tag: 'PageEvent', event: usageShowEvent, input: { panel: '{panel}', choice: '{input.choice}' } },
} satisfies UiContribution
