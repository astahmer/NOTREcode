import type { UiContribution } from '@notrecode/runtime-contracts/ui'

/**
 * The Plans panel as data: the palette and the launcher open it, and the shell loads its code only then, from the
 * plugin's own `./ui/plans` export. `multiple: true`: two panels keep their own open plan and form (writing plugins,
 * rule 7).
 */
export const plansPanel = {
  _tag: 'PanelKind',
  plugin: 'plans',
  id: 'plans',
  title: 'Plans',
  category: 'work',
  description: 'Multi-step agent jobs: their steps, what each waits on, and the plan approvals a person answers.',
  icon: 'plan',
  multiple: true,
  keywords: 'plan steps approve reject gate extend rounds pause resume cancel todos',
  source: { _tag: 'Island', module: '@notrecode/plans/ui/plans' },
} satisfies UiContribution
