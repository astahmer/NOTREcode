import { contentRenderers } from './components/content.ts'
import { dataRenderers } from './components/data.ts'
import { inputRenderers } from './components/input.ts'
import { layoutRenderers } from './components/layout.ts'
import type { Renderer, Renderers } from './render-types.ts'

/**
 * The closed catalog: every component a program may name, by canonical name, and the aliases upstream accepts
 * (`rune-betterui` SKILL.md, "Aliases"). A name nobody declares draws nothing.
 */
const catalog: Renderers = { ...layoutRenderers, ...contentRenderers, ...dataRenderers, ...inputRenderers }

const aliases = new Map([
  ['Surface', 'Card'],
  ['Stack', 'Group'],
  ['Title', 'Text'],
  ['Heading', 'Text'],
  ['Caption', 'Text'],
  ['Callout', 'Notice'],
  ['Alert', 'Notice'],
  ['Chips', 'Tags'],
  ['Facts', 'KeyValue'],
  ['Stat', 'Metric'],
  ['Stats', 'Metrics'],
  ['Meter', 'Progress'],
  ['Donut', 'DonutChart'],
  ['PieChart', 'DonutChart'],
  ['ColumnChart', 'BarChart'],
  ['FollowUps', 'Suggestions'],
  ['TextField', 'Input'],
  ['Switch', 'Toggle'],
  ['RadioGroup', 'Radio'],
  ['Board', 'Kanban'],
])

/**
 * Upstream's question components, left out on purpose: a card shows, and an agent that needs an answer asks with
 * `questions.ask`, which waits for it, lists it in the inbox and relays a subagent's question. `notreui.check` names the
 * way to ask instead of guessing a near name.
 */
const notPorted: ReadonlyArray<string> = ['Choice', 'Option', 'Options', 'OptionList', 'Form', 'Wizard']

/** The canonical name a program's name resolves to, or `null` outside the catalog. */
const canonicalName = (name: string): string | null => {
  const canonical = aliases.get(name) ?? name
  return Object.hasOwn(catalog, canonical) ? canonical : null
}

const rendererOf = (name: string): Renderer | null => {
  const canonical = canonicalName(name)
  return canonical === null ? null : (catalog[canonical] ?? null)
}

/** Every name a program may write, aliases included, sorted: what `notreui.check` and the instructions list. */
const catalogNames = (): ReadonlyArray<string> => [...Object.keys(catalog), ...[...aliases.keys()].filter(alias => canonicalName(alias) !== null)].sort()

/** The catalog as one namespace: importers destructure what they read (`const { canonicalName } = Catalog`). */
export class Catalog {
  static readonly canonicalName = canonicalName
  static readonly rendererOf = rendererOf
  static readonly names = catalogNames
  static readonly notPorted = notPorted
  /** Each other name a program may write, with the component it draws. */
  static readonly aliases: ReadonlyMap<string, string> = aliases
}
