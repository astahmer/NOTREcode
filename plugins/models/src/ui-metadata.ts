import { reasoningEfforts } from '@notrecode/runtime-contracts/reasoning-effort'
import type { UiContribution } from '@notrecode/runtime-contracts/ui'

/** Settings › Models: the model catalog and what a turn would run on; reads only. Listed while models is on. */
export const modelsSettingsSection = {
  _tag: 'SettingsSection',
  plugin: 'models',
  id: 'models',
  title: 'Models',
  group: 'harness',
  category: 'models',
  icon: 'model',
  keywords: 'models catalog default limits context recommend',
  description: 'The models each account offers, and the defaults.',
  rank: 1,
  source: { _tag: 'Island', module: '@notrecode/models/ui/models' },
} satisfies UiContribution

/**
 * DSH's model seat beside Send ("model · effort ⌄", its order: the running tool, more, the model, the context ring, Send):
 * the chip in the composer's control row, which opens the agent and model picker above the card itself. Its writes are
 * `models.route.set` (the thread's route, or what new threads start on) and `models.fallbacks.set`.
 */
export const modelPicker = {
  _tag: 'SlotItem',
  plugin: 'models',
  slot: 'thread.composer.end',
  id: 'models.picker',
  rank: 200,
  title: 'Model',
  source: { _tag: 'Island', module: '@notrecode/models/ui/picker' },
} satisfies UiContribution

export const sharedDefaultsControl = {
  _tag: 'SettingControl',
  plugin: 'models',
  id: 'models.shared-defaults',
  kind: 'model-groups',
  title: 'Shared defaults',
  requires: ['models.list'],
  source: { _tag: 'Island', module: '@notrecode/models/ui/defaults' },
} satisfies UiContribution

const efforts = [...reasoningEfforts, 'default'] as const

/**
 * How long the focused thread's model thinks, from the palette, MCP or an agent: the model and account in effect stay
 * (`models.route.set` with `effort` alone).
 */
export const modelsEffortCommand = {
  _tag: 'PageCommand',
  plugin: 'models',
  id: 'page.models.effort',
  title: 'Set the reasoning effort',
  description: `Sets how long the focused thread's model may think on its next turns: ${reasoningEfforts.join(', ')}, or default (the provider decides). A model that takes fewer runs at its nearest level. Runs only when the person asked.`,
  input: {
    type: 'object',
    properties: { effort: { type: 'string', enum: [...efforts] } },
    required: ['effort'],
    additionalProperties: false,
  },
  authority: 'any',
  needsThread: true,
  run: { _tag: 'Operation', operation: 'models.route.set', input: { target: { _tag: 'Thread', thread: '{threadId}' }, effort: '{input.effort}' } },
  palette: efforts.map(effort => ({ label: `Effort: ${effort}`, keywords: 'reasoning thinking effort model', input: { effort }, onQuery: true })),
} satisfies UiContribution

/**
 * Whether a turn can answer (`models.readiness`), as two status items: the model a turn reaches, under `Model &
 * approvals`, and the verdict naming the one command that changes it, which `notre status` prints first. Offered hidden
 * on a bar; Settings › Models says the same.
 */
export const modelsStatusItems = [
  {
    _tag: 'StatusItem',
    plugin: 'models',
    id: 'model',
    title: 'Model',
    icon: 'model',
    query: { operation: 'models.readiness' },
    label: ['model {model}'],
    section: 'Model & approvals',
    hiddenByDefault: true,
  },
  {
    _tag: 'StatusItem',
    plugin: 'models',
    id: 'verdict',
    title: 'Can a turn answer',
    icon: 'circleCheck',
    query: { operation: 'models.readiness' },
    label: ['{verdict}'],
    tone: 'warning',
    section: 'Verdict',
    hiddenByDefault: true,
  },
] satisfies ReadonlyArray<UiContribution>
