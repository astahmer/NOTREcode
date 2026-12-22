import type { UiContribution } from '@notrecode/runtime-contracts/ui'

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
  source: { _tag: 'Island', module: '@notrecode/tracing/ui/traces' },
} satisfies UiContribution

/** Settings › Traces ↗: a link to the panel (Settings holds configuration only). Listed while tracing is on. */
export const tracesSettingsLink = {
  _tag: 'SettingsSection',
  plugin: 'tracing',
  id: 'traces',
  title: 'Traces',
  group: 'harness',
  category: 'data',
  icon: 'gantt',
  keywords: 'spans slow errors runs operations',
  description: 'Spans of turns, tool calls and operations, newest first.',
  opens: 'traces',
} satisfies UiContribution
