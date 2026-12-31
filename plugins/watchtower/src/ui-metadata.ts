import type { UiContribution } from '@notrecode/runtime-contracts/ui'

/**
 * The two entries watchtower contributes (`plans/work/plugin-ui.md` chunk JJ3): the panel, which lists the watched
 * projects, the gaps and the changes since the last report, and the status item, which draws only while the last scan
 * found commits the last report does not have yet. Plain data, so `ui.contributions` lists them without loading a view.
 */

/** The Watchtower panel: its own `./ui/watchtower` export, loaded when the panel first draws. */
export const watchtowerPanel = {
  _tag: 'PanelKind',
  plugin: 'watchtower',
  id: 'watchtower',
  title: 'Watchtower',
  category: 'system',
  description: 'What competing agent tools shipped lately.',
  icon: 'eye',
  // The gaps and the sources are worth reading side by side, and each instance keeps its own scroll.
  multiple: true,
  source: { _tag: 'Island', module: '@notrecode/watchtower/ui/watchtower' },
} satisfies UiContribution

/**
 * The status item: `Watchtower · N new` while the last scan found commits the last report does not have, nothing
 * otherwise; a press opens the panel. Data only (`StatusItem`), so the web status bar, the TUI status line and `notre
 * status` draw it alike; it is read again on each `watchtower.watch` event (a scan, a report, a summary), never on a timer.
 */
export const watchtowerStatus = {
  _tag: 'StatusItem',
  plugin: 'watchtower',
  id: 'new',
  title: 'Watchtower',
  icon: 'eye',
  query: { operation: 'watchtower.diff', field: 'newCommits', watch: 'watchtower.watch', watchSnapshot: false },
  label: ['Watchtower · {count} new'],
  command: { command: 'page.panel.open', input: { kind: 'watchtower' } },
} satisfies UiContribution
