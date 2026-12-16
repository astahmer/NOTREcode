import type { UiContribution } from '@notrecode/runtime-contracts/ui'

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
  source: { _tag: 'Island', module: '@notrecode/observability/ui/usage' },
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

/** Settings › Usage: the same view as the panel. Listed while usage is on. */
export const usageSettingsSection = {
  _tag: 'SettingsSection',
  plugin: 'usage',
  id: 'usage',
  title: 'Usage',
  group: 'harness',
  category: 'data',
  icon: 'chart',
  keywords: 'tokens cost spend model account project thread chart quota requests latency cache',
  description: 'Cost, tokens, requests and limits by model, account and project.',
  source: { _tag: 'Island', module: '@notrecode/observability/ui/usage' },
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
  title: 'Thread statistics and token usage',
  source: { _tag: 'Island', module: '@notrecode/observability/ui/thread-meter' },
} satisfies UiContribution

/** Settings › Health: background failures with their fix, and the doctor's checks. Listed while health is on. */
export const healthSettingsSection = {
  _tag: 'SettingsSection',
  plugin: 'health',
  id: 'health',
  title: 'Health',
  group: 'harness',
  category: 'advanced',
  icon: 'check',
  keywords: 'failures errors doctor diagnose fix broken background',
  description: 'What works, what does not, and how to fix it.',
  source: { _tag: 'Island', module: '@notrecode/observability/ui/health' },
} satisfies UiContribution

/** Traces as a panel: the stored spans and the run inspector. Exists while tracing is on, in the left rail; opened, in the main area. */
export const tracesPanel = {
  _tag: 'PanelKind',
  plugin: 'tracing',
  id: 'traces',
  title: 'Traces',
  category: 'system',
  icon: 'gantt',
  multiple: false,
  rail: true,
  opensIn: 'main',
  description: 'Spans of turns, tool calls and operations, newest first',
  source: { _tag: 'Island', module: '@notrecode/observability/ui/traces' },
} satisfies UiContribution

/** Settings › Traces: the same view as the panel. Listed while tracing is on. */
export const tracesSettingsSection = {
  _tag: 'SettingsSection',
  plugin: 'tracing',
  id: 'traces',
  title: 'Traces',
  group: 'harness',
  category: 'data',
  icon: 'gantt',
  keywords: 'spans slow errors runs operations',
  description: 'Spans of turns, tool calls and operations, newest first.',
  source: { _tag: 'Island', module: '@notrecode/observability/ui/traces' },
} satisfies UiContribution
