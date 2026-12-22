import type { CheckResult } from './contracts.ts'
import { Coerce } from './lang/coerce.ts'
import { evaluateProgram, Helpers } from './lang/evaluate.ts'
import { parseProgram } from './lang/parse.ts'
import { emptyScope, type Value } from './lang/types.ts'
import { Chart } from './ui/components/charts.ts'
import { Catalog } from './ui/registry.ts'
import { valueProblems } from './values.ts'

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
  readonly problems: Array<string>
  readonly warnings: Array<string>
}

const hex = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/iu

const warn = (into: Walk, message: string): void => {
  if (!into.warnings.includes(message)) into.warnings.push(message)
}

/** Edit distance, case-insensitive, with a swap of two neighbours costing one (`Sparkle` → `Sparkline` is 2). */
const distance = (a: string, b: string): number => {
  const x = a.toLowerCase()
  const y = b.toLowerCase()
  const rows = Array.from({ length: x.length + 1 }, (_, i) => Array.from({ length: y.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)))
  for (let i = 1; i <= x.length; i++)
    for (let j = 1; j <= y.length; j++) {
      const cost = x[i - 1] === y[j - 1] ? 0 : 1
      let best = Math.min((rows[i - 1]?.[j] ?? 0) + 1, (rows[i]?.[j - 1] ?? 0) + 1, (rows[i - 1]?.[j - 1] ?? 0) + cost)
      if (i > 1 && j > 1 && x[i - 1] === y[j - 2] && x[i - 2] === y[j - 1]) best = Math.min(best, (rows[i - 2]?.[j - 2] ?? 0) + 1)
      const row = rows[i]
      if (row !== undefined) row[j] = best
    }
  return rows[x.length]?.[y.length] ?? Number.POSITIVE_INFINITY
}

/** The candidate closest to `name`, when it is close enough to be a typo (a third of the name's letters, at least 1). */
const closest = (name: string, candidates: ReadonlyArray<string>): string | null => {
  let best: string | null = null
  let bestDistance = Math.max(1, Math.floor(name.length / 3)) + 1
  for (const candidate of candidates) {
    const d = distance(name, candidate)
    if (d < bestDistance) {
      best = candidate
      bestDistance = d
    }
  }
  return best
}

/**
 * A hint per name the program misspelled, so an agent fixes it in one go: an unknown component, a lowercase call no
 * helper answers, a plain name no statement defines.
 */
const typoHints = (unknown: ReadonlyArray<string>, diagnostics: ReadonlyArray<{ readonly message: string }>, defined: ReadonlyArray<string>): Array<string> => {
  // A lowercase call is a helper the diagnostics name; it gets the helper hint below.
  const hints = unknown
    .filter(name => /^[A-Z]/u.test(name))
    .map(name => {
      if (Catalog.notPorted.includes(name))
        return `${name} is not in NOTREui: a card shows, it does not ask. To ask the person, call questions.ask and wait for the answer.`
      const near = closest(name, Catalog.names())
      return near === null ? `${name} is not a component: see the notreui skill for the catalog.` : `${name} is not a component: did you mean ${near}?`
    })
  for (const { message } of diagnostics) {
    const helper = /^unknown helper (\S+):/u.exec(message)?.[1]
    const plain = /^unknown name (\S+)$/u.exec(message)?.[1]
    const near = helper !== undefined ? closest(helper, Helpers.names) : plain !== undefined ? closest(plain, defined) : null
    if (near === null) continue
    const hint =
      helper !== undefined ? `${helper} is not a helper: did you mean ${near}?` : `${plain} is not a name this program defines: did you mean ${near}?`
    if (!hints.includes(hint)) hints.push(hint)
  }
  return hints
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
    } else {
      if (!into.components.includes(canonical)) into.components.push(canonical)
      for (const problem of valueProblems(canonical, value.args)) if (!into.problems.includes(problem)) into.problems.push(problem)
    }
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

  /** Parses and evaluates `source` with no state; lists what it draws, what it names outside the catalog, every line left out, every value it would draw wrong, and what it ignores. */
  static readonly check = (source: string): CheckResult => {
    const program = parseProgram(source)
    const evaluation = evaluateProgram(program, { card: emptyScope, shared: emptyScope })
    const found: Walk = { components: [], unknown: [], problems: [], warnings: [] }
    walk(evaluation.root, found)
    const diagnostics = evaluation.diagnostics.map(d => ({ line: d.line, message: d.message }))
    return {
      ok: diagnostics.length === 0 && found.unknown.length === 0 && found.problems.length === 0 && draws(evaluation.root),
      cardId: program.cardId,
      components: found.components,
      unknown: found.unknown,
      diagnostics,
      problems: found.problems,
      warnings: [
        ...typoHints(
          found.unknown,
          diagnostics,
          program.statements.map(s => s.name),
        ),
        ...found.warnings,
      ],
    }
  }

  /** What a pin stores beside the program: whether it draws anything at all, and the title it is listed under. */
  static readonly summary = (source: string) => {
    const evaluation = evaluateProgram(parseProgram(source), { card: emptyScope, shared: emptyScope })
    return { draws: draws(evaluation.root), title: titleOf(evaluation.root) }
  }
}
