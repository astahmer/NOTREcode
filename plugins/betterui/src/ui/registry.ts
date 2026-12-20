import { contentRenderers } from './components/content.ts'
import { dataRenderers } from './components/data.ts'
import { inputRenderers } from './components/input.ts'
import { layoutRenderers } from './components/layout.ts'
import type { Renderer, Renderers } from './render-types.ts'

/**
 * The closed catalog: every component a program may name, by canonical name, and the aliases upstream accepts
 * (`rune-betterui` SKILL.md, "Aliases"). A name nobody declares draws nothing.
 */
export const catalog: Renderers = { ...layoutRenderers, ...contentRenderers, ...dataRenderers, ...inputRenderers }

export const aliases: { readonly [alias: string]: string } = {
  Surface: 'Card',
  Stack: 'Group',
  Title: 'Text',
  Heading: 'Text',
  Caption: 'Text',
  Callout: 'Notice',
  Alert: 'Notice',
  Chips: 'Tags',
  Facts: 'KeyValue',
  Stat: 'Metric',
  Stats: 'Metrics',
  Meter: 'Progress',
  Donut: 'DonutChart',
  PieChart: 'DonutChart',
  ColumnChart: 'BarChart',
  Options: 'Choice',
  OptionList: 'Choice',
  FollowUps: 'Suggestions',
  TextField: 'Input',
  Switch: 'Toggle',
  RadioGroup: 'Radio',
  Board: 'Kanban',
}

/** The canonical name a program's name resolves to, or `null` outside the catalog. */
export const canonicalName = (name: string): string | null => {
  const canonical = aliases[name] ?? name
  return Object.hasOwn(catalog, canonical) ? canonical : null
}

export const rendererOf = (name: string): Renderer | null => {
  const canonical = canonicalName(name)
  return canonical === null ? null : (catalog[canonical] ?? null)
}

/** Every name a program may write, aliases included, sorted: what `betterui.check` and the instructions list. */
export const catalogNames = (): ReadonlyArray<string> =>
  [...Object.keys(catalog), ...Object.keys(aliases).filter(alias => canonicalName(alias) !== null)].sort()
