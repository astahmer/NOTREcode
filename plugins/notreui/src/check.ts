import type { CheckResult } from './contracts.ts'
import { Coerce } from './lang/coerce.ts'
import { evaluateProgram } from './lang/evaluate.ts'
import { parseProgram } from './lang/parse.ts'
import { emptyScope, type Value } from './lang/types.ts'
import { Chart } from './ui/components/charts.ts'
import { Catalog } from './ui/registry.ts'

const { canonicalName } = Catalog
const { isAction, isBinding, isComponent, isList, isRecord, text } = Coerce

/**
 * What `notreui.check` answers, and what a pin needs to know about a program, without drawing it: parse, evaluate
 * against an empty state, and walk the evaluated root. Pure, so the operation, the saved store and the tests share it.
 */

const untitled = 'Untitled card'

interface Walk {
  readonly components: Array<string>
  readonly unknown: Array<string>
  readonly warnings: Array<string>
}

const hex = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/iu

const warn = (into: Walk, message: string): void => {
  if (!into.warnings.includes(message)) into.warnings.push(message)
}

/** Every component name reachable from `value`, canonical names and unknown names apart, each once, in first-use order. */
const walk = (value: Value | undefined, into: Walk): void => {
  if (typeof value === 'string' && hex.test(value.trim()))
    warn(
      into,
      `The hex colour "${value.trim()}" is ignored: cards paint with the theme. Use a tone (success, warning, danger, info, accent, neutral) for a status, or graph-1 … graph-6 to tell categories apart.`,
    )
  if (value === undefined || value === null || typeof value !== 'object') return
  if (isList(value)) {
    for (const item of value) walk(item, into)
    return
  }
  if (isAction(value) || isBinding(value)) return
  if (isComponent(value)) {
    const canonical = canonicalName(value.name)
    if (canonical === null) {
      if (!into.unknown.includes(value.name)) into.unknown.push(value.name)
    } else if (!into.components.includes(canonical)) into.components.push(canonical)
    if ((canonical === 'LineChart' || canonical === 'AreaChart') && Chart.seriesCount(value.args) > 6)
      warn(into, `${canonical} has more than 6 series, so inks repeat. Keep the 6 that matter, or move the rest to a Table.`)
    for (const arg of value.args) walk(arg, into)
    return
  }
  if (isRecord(value)) {
    if ('theme' in value) warn(into, 'The theme option is ignored: cards follow the app theme. Remove it.')
    for (const item of Object.values(value)) walk(item, into)
  }
}

/** Whether `value` draws a catalog component: the root itself, or a component in a list at the root (maps draw nothing). */
const draws = (value: Value | undefined): boolean => {
  if (value === undefined || value === null || typeof value !== 'object') return false
  if (isList(value)) return value.some(draws)
  return isComponent(value) && canonicalName(value.name) !== null
}

/** The title a pinned card is listed under: the root's first text argument (`Card("Trip", …)`), else `Untitled card`. */
const titleOf = (root: Value): string => {
  const head = isComponent(root) ? root.args[0] : undefined
  const title = typeof head === 'string' ? text(head).trim() : ''
  return title === '' ? untitled : title.slice(0, 200)
}

export class ProgramCheck {
  static readonly untitled = untitled

  /** Parses and evaluates `source` with no state; lists what it draws, what it names outside the catalog, every line left out, and what it ignores. */
  static readonly check = (source: string): CheckResult => {
    const program = parseProgram(source)
    const evaluation = evaluateProgram(program, { card: emptyScope, shared: emptyScope })
    const found: Walk = { components: [], unknown: [], warnings: [] }
    walk(evaluation.root, found)
    const diagnostics = evaluation.diagnostics.map(d => ({ line: d.line, message: d.message }))
    return {
      ok: diagnostics.length === 0 && draws(evaluation.root),
      cardId: program.cardId,
      components: found.components,
      unknown: found.unknown,
      diagnostics,
      warnings: found.warnings,
    }
  }

  /** What a pin stores beside the program: whether it draws anything at all, and the title it is listed under. */
  static readonly summary = (source: string) => {
    const evaluation = evaluateProgram(parseProgram(source), { card: emptyScope, shared: emptyScope })
    return { draws: draws(evaluation.root), title: titleOf(evaluation.root) }
  }
}
