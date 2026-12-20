import type { CheckResult } from './contracts.ts'
import { isAction, isBinding, isComponent, isRecord, text } from './lang/coerce.ts'
import { evaluateProgram } from './lang/evaluate.ts'
import { parseProgram } from './lang/parse.ts'
import { emptyScope, type Value } from './lang/types.ts'
import { canonicalName } from './ui/registry.ts'

/**
 * What `betterui.check` answers, and what a pin needs to know about a program, without drawing it: parse, evaluate
 * against an empty state, and walk the evaluated root. Pure, so the operation, the saved store and the tests share it.
 */

const untitled = 'Untitled card'

interface Walk {
  readonly components: Array<string>
  readonly unknown: Array<string>
}

/** Every component name reachable from `value`, canonical names and unknown names apart, each once, in first-use order. */
const walk = (value: Value | undefined, into: Walk): void => {
  if (value === undefined || value === null || typeof value !== 'object') return
  if (Array.isArray(value)) {
    for (const item of value as ReadonlyArray<Value>) walk(item, into)
    return
  }
  if (isAction(value) || isBinding(value)) return
  if (isComponent(value)) {
    const canonical = canonicalName(value.name)
    if (canonical === null) {
      if (!into.unknown.includes(value.name)) into.unknown.push(value.name)
    } else if (!into.components.includes(canonical)) into.components.push(canonical)
    for (const arg of value.args) walk(arg, into)
    return
  }
  if (isRecord(value)) for (const item of Object.values(value)) walk(item as Value, into)
}

/** Whether `value` draws a catalog component: the root itself, or a component in a list at the root (maps draw nothing). */
const draws = (value: Value | undefined): boolean => {
  if (value === undefined || value === null || typeof value !== 'object') return false
  if (Array.isArray(value)) return (value as ReadonlyArray<Value>).some(draws)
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

  /** Parses and evaluates `source` with no state; lists what it draws, what it names outside the catalog, and every line left out. */
  static readonly check = (source: string): CheckResult => {
    const program = parseProgram(source)
    const evaluation = evaluateProgram(program, { card: emptyScope, shared: emptyScope })
    const found: Walk = { components: [], unknown: [] }
    walk(evaluation.root, found)
    const diagnostics = evaluation.diagnostics.map(d => ({ line: d.line, message: d.message }))
    return {
      ok: diagnostics.length === 0 && draws(evaluation.root),
      cardId: program.cardId,
      components: found.components,
      unknown: found.unknown,
      diagnostics,
    }
  }

  /** What a pin stores beside the program: whether it draws anything at all, and the title it is listed under. */
  static readonly summary = (source: string): { readonly draws: boolean; readonly title: string } => {
    const evaluation = evaluateProgram(parseProgram(source), { card: emptyScope, shared: emptyScope })
    return { draws: draws(evaluation.root), title: titleOf(evaluation.root) }
  }
}
