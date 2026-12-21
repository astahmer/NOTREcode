import { Coerce } from './coerce.ts'
import type { Ast, Diagnostic, Evaluation, Json, Program, ProgramState, Scope, Statement, Value } from './types.ts'

const { formatNumber, isAction, isBinding, isComponent, isRecord, list, number, text, toJson, truthy } = Coerce

// ---------------------------------------------------------------- helpers

/**
 * The pure helpers a program may call (`money(48210, "€")`, `sum(list)`, …), ported from `rune-betterui` `lang.js`
 * `HELPERS` (MIT) with the same argument forms: `min`/`max`/`sum`/`avg` take one list or several values, `count(list)`
 * counts true items and `count(list, v)` the items equal to `v`. A helper that fails answers `null`.
 */

type Helper = (args: ReadonlyArray<Value>) => Value
type Relation = '<' | '>' | '<=' | '>='
type Primitive = null | boolean | number | string

const isList = (value: Value | undefined): value is ReadonlyArray<Value> => Array.isArray(value)

/** A value as JavaScript's `==` would see it next to a primitive: lists join with `,`, maps read as `[object Object]`. */
const primitive = (value: Value): Primitive => {
  if (isList(value)) return value.map(item => (item === null ? '' : String(primitive(item)))).join(',')
  if (value !== null && typeof value === 'object') return '[object Object]'
  return value
}

/** -1, 0 or 1 as JavaScript orders two primitives: two texts as text, anything else as numbers; `null` when unordered. */
const isText = (value: Primitive): value is string => typeof value === 'string'

const order = (a: Primitive, b: Primitive): number | null => {
  if (isText(a) && isText(b)) return a === b ? 0 : a < b ? -1 : 1
  const x = Number(a)
  const y = Number(b)
  if (Number.isNaN(x) || Number.isNaN(y)) return null
  return x === y ? 0 : x < y ? -1 : 1
}

const RELATIONS = {
  '<': d => d < 0,
  '>': d => d > 0,
  '<=': d => d <= 0,
  '>=': d => d >= 0,
} satisfies Record<Relation, (d: number) => boolean>

/** A value of a record or a list by key, own entries only (`constructor` is not a key). */
const own = (target: Value | undefined, key: string): Value => {
  if (isList(target)) return Object.hasOwn(target, key) ? (target[Number(key)] ?? null) : null
  return isRecord(target) && Object.hasOwn(target, key) ? (target[key] ?? null) : null
}

/** One list argument, or every argument as the list (`max([1, 2])` and `max(1, 2)`). */
const spread = (args: ReadonlyArray<Value>): ReadonlyArray<Value> => (args.length === 1 ? list(args[0]) : args)

const clamp = (n: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, n))

const COMPACT: ReadonlyArray<readonly [number, string]> = [
  [1e9, 'B'],
  [1e6, 'M'],
  [1e3, 'K'],
]

const HELPERS = {
  round: a => {
    const f = 10 ** clamp(number(a[1]), 0, 6)
    return Math.round(number(a[0]) * f) / f
  },
  fixed: a => number(a[0]).toFixed(clamp(a[1] === undefined ? 2 : number(a[1]), 0, 6)),
  floor: a => Math.floor(number(a[0])),
  ceil: a => Math.ceil(number(a[0])),
  abs: a => Math.abs(number(a[0])),
  min: a => Math.min(...spread(a).map(number)),
  max: a => Math.max(...spread(a).map(number)),
  sum: a => spread(a).reduce<number>((s, x) => s + number(isRecord(x) ? own(x, 'value') : x), 0),
  avg: a => {
    const l = spread(a)
    return l.length > 0 ? l.reduce<number>((s, x) => s + number(x), 0) / l.length : 0
  },
  len: a => (isList(a[0]) ? a[0].length : text(a[0]).length),
  count: a => list(a[0]).filter(x => (a.length > 1 ? Helpers.equals(x, a[1] ?? null) : truthy(x))).length,
  join: a =>
    list(a[0])
      .map(x => text(x))
      .join(a[1] === undefined ? ', ' : text(a[1])),
  upper: a => text(a[0]).toUpperCase(),
  lower: a => text(a[0]).toLowerCase(),
  contains: a => (isList(a[0]) ? a[0].includes(a[1] ?? null) : text(a[0]).includes(text(a[1]))),
  str: a => text(a[0]),
  num: a => number(a[0]),
  pct: a => `${formatNumber(Math.round(number(a[0]) * 10) / 10)}%`,
  money: a => {
    const n = number(a[0])
    const currency = a[1] === undefined ? '$' : text(a[1])
    const digits = Math.abs(n)
      .toFixed(Math.abs(n) >= 100 || Number.isInteger(n) ? 0 : 2)
      .replace(/\B(?=(\d{3})+(?!\d))/gu, ',')
    return (n < 0 ? '-' : '') + (currency.length <= 1 ? currency + digits : `${digits} ${currency}`)
  },
  compact: a => {
    const n = number(a[0])
    const step = COMPACT.find(([size]) => Math.abs(n) >= size)
    return step === undefined ? formatNumber(n) : `${Math.round((n / step[0]) * 10) / 10}${step[1]}`
  },
  plural: a => {
    if (number(a[0]) === 1) return text(a[1])
    return a[2] === undefined ? `${text(a[1])}s` : text(a[2])
  },
  pick: a => own(a[0], text(a[1])),
  keys: a => (isRecord(a[0]) ? Object.keys(a[0]) : []),
  filter: a => list(a[0]).filter(truthy),
  checked: a => {
    const flags = list(a[1])
    return list(a[0]).filter((_, i) => truthy(flags[i]))
  },
  range: a => Array.from({ length: clamp(Math.floor(number(a[0])), 0, 200) }, (_, i) => i),
} satisfies Record<string, Helper>

const byName: ReadonlyMap<string, Helper> = new Map(Object.entries(HELPERS))

export class Helpers {
  /** Every helper name, for a "did you mean" hint. */
  static readonly names: ReadonlyArray<string> = [...byName.keys()]

  /** The helper a lowercase call names, if the catalog has one. */
  static of(name: string): Helper | undefined {
    return byName.get(name)
  }

  /** JavaScript's loose `==`, as upstream compares (`"1" == 1`, `true == 1`); lists and maps compare by identity. */
  static equals(l: Value, r: Value): boolean {
    if (l === null || r === null) return l === r
    if (typeof l === 'object' && typeof r === 'object') return l === r
    const a = primitive(l)
    const b = primitive(r)
    if (typeof a === typeof b) return a === b
    return Number(a) === Number(b)
  }

  /** JavaScript's `<`, `>`, `<=`, `>=`: two texts compare as text, anything else as numbers (`NaN` is never ordered). */
  static compare(relation: Relation, l: Value, r: Value): boolean {
    const d = order(primitive(l), primitive(r))
    return d !== null && RELATIONS[relation](d)
  }
}

// ---------------------------------------------------------------- evaluation

/**
 * The NOTREui evaluator, ported from `rune-betterui` `lang.js` (`evalAst`, `evaluateProgram`; MIT). Names resolve
 * lazily, so a statement may use a name defined further down; a cycle leaves its statements out (they read `null`)
 * and is reported on every line involved. Declarations run in program order: `$x = …` and `@x = …` take their initial
 * value on the first evaluation only, and a value already in the state is kept.
 *
 * One deliberate difference: upstream caches the plain names it read while declarations ran, so a name that reads a
 * `$state` declared further down kept a stale `null`; here the cache is dropped once the declarations are done.
 */

/** The actions a program may name; they stay unevaluated until a person presses. */
const ACTIONS: ReadonlySet<string> = new Set(['set', 'reset', 'toggle', 'reply', 'open', 'copy', 'push', 'seq', 'toggleIn', 'remove'])

/** A scope while a program runs: plain records the declarations and the actions write into. */
export interface MutableScope {
  vars: Record<string, Json>
  initials: Record<string, Json>
}

const isTagged = (value: Value): boolean => isComponent(value) || isAction(value) || isBinding(value)

/** A program bound to a state: evaluates expressions against it and collects what it had to leave out. */
export class Machine {
  readonly card: MutableScope
  readonly shared: MutableScope
  readonly diagnostics: Array<Diagnostic>
  private readonly lets = new Map<string, Statement>()
  private readonly states = new Set<string>()
  private readonly cache = new Map<string, Value>()
  private readonly cyclic = new Set<string>()
  private readonly seen: Set<string>
  private readonly program: Program

  private constructor(program: Program, state: ProgramState) {
    this.program = program
    this.card = { vars: { ...state.card.vars }, initials: { ...state.card.initials } }
    this.shared = { vars: { ...state.shared.vars }, initials: { ...state.shared.initials } }
    this.diagnostics = [...program.diagnostics]
    this.seen = new Set(this.diagnostics.map(d => `${d.line}:${d.message}`))
    for (const statement of program.statements) {
      if (statement.kind === 'let') this.lets.set(statement.name, statement)
      else if (statement.kind === 'state') this.states.add(statement.name)
    }
  }

  /**
   * A machine for `program` on `state`, its declarations run: `@x` keeps the thread's value when one exists (the
   * first card to declare a shared name wins), `$x` takes its initial value once and keeps the person's value.
   */
  static make(program: Program, state: ProgramState): Machine {
    const machine = new Machine(program, state)
    for (const statement of program.statements) {
      const { name, kind } = statement
      if (kind === 'shared') {
        const scope = machine.shared
        if (!Object.hasOwn(scope.vars, name)) {
          const value = toJson(machine.evaluate(statement.ast, statement.line))
          scope.vars[name] = value
          if (!Object.hasOwn(scope.initials, name)) scope.initials[name] = value
        } else if (!Object.hasOwn(scope.initials, name)) scope.initials[name] = scope.vars[name] ?? null
      } else if (kind === 'state') {
        const scope = machine.card
        if (!Object.hasOwn(scope.initials, name)) scope.initials[name] = toJson(machine.evaluate(statement.ast, statement.line))
        if (!Object.hasOwn(scope.vars, name)) scope.vars[name] = scope.initials[name] ?? null
      }
    }
    machine.invalidate()
    return machine
  }

  /** A scope's value for `name`: the current one, else the initial one, else `null`. */
  static read(scope: Scope, name: string): Json {
    if (Object.hasOwn(scope.vars, name)) return scope.vars[name] ?? null
    return Object.hasOwn(scope.initials, name) ? (scope.initials[name] ?? null) : null
  }

  /** The state as it stands, as plain data. */
  state(): ProgramState {
    return {
      card: { vars: { ...this.card.vars }, initials: { ...this.card.initials } },
      shared: { vars: { ...this.shared.vars }, initials: { ...this.shared.initials } },
    }
  }

  /** The `@x` names the program declares: what a bare `reset()` restores. */
  sharedDeclarations(): ReadonlyArray<string> {
    return this.program.statements.filter(s => s.kind === 'shared').map(s => s.name)
  }

  /** Evaluates an expression written on `line` (where a name it cannot resolve is reported). Never throws. */
  evaluate(ast: Ast, line = 1): Value {
    try {
      return this.evalAst(ast, [], line)
    } catch {
      return null
    }
  }

  /** Forgets the names already resolved: call after a write so the next read sees it. */
  invalidate(): void {
    this.cache.clear()
  }

  private report(line: number, message: string): void {
    const key = `${line}:${message}`
    if (this.seen.has(key)) return
    this.seen.add(key)
    this.diagnostics.push({ line, message })
  }

  private resolve(name: string, stack: ReadonlyArray<string>, line: number): Value {
    const cached = this.cache.get(name)
    if (cached !== undefined) return cached
    const statement = this.lets.get(name)
    if (statement === undefined) {
      this.report(line, this.states.has(name) ? `${name} is card state: write $${name}` : `unknown name ${name}`)
      return null
    }
    const at = stack.indexOf(name)
    if (at >= 0) {
      const members = stack.slice(at)
      const loop = [...members, name].join(' → ')
      for (const member of members) {
        this.cyclic.add(member)
        this.report(this.lets.get(member)?.line ?? line, `cycle: ${loop}`)
      }
      return null
    }
    let value: Value
    try {
      value = this.evalAst(statement.ast, [...stack, name], statement.line)
    } catch {
      value = null
    }
    if (this.cyclic.has(name)) value = null
    this.cache.set(name, value)
    return value
  }

  private member(x: Value, key: Value): Value {
    if (isList(x)) {
      const i = Math.floor(number(key))
      return x[i < 0 ? x.length + i : i] ?? null
    }
    if (!isRecord(x) || isTagged(x)) return null
    const k = text(key)
    return Object.hasOwn(x, k) ? (x[k] ?? null) : null
  }

  private binary(ast: Extract<Ast, { readonly k: 'bin' }>, ev: (x: Ast) => Value): Value {
    const l = ev(ast.l)
    if (ast.op === '&&') return truthy(l) ? ev(ast.r) : l
    if (ast.op === '||') return truthy(l) ? l : ev(ast.r)
    const r = ev(ast.r)
    switch (ast.op) {
      case '+':
        return typeof l === 'string' || typeof r === 'string' ? text(l) + text(r) : number(l) + number(r)
      case '-':
        return number(l) - number(r)
      case '*':
        return number(l) * number(r)
      case '/':
        return number(r) === 0 ? 0 : number(l) / number(r)
      case '%':
        return number(r) === 0 ? 0 : number(l) % number(r)
      case '==':
        return Helpers.equals(l, r)
      case '!=':
        return !Helpers.equals(l, r)
      default:
        return Helpers.compare(ast.op, l, r)
    }
  }

  private call(ast: Extract<Ast, { readonly k: 'call' }>, ev: (x: Ast) => Value, line: number): Value {
    if (ACTIONS.has(ast.name)) return { _tag: 'Action', ast }
    const helper = Helpers.of(ast.name)
    if (helper !== undefined) {
      try {
        return helper(ast.args.map(ev))
      } catch {
        return null
      }
    }
    const first = ast.name.charAt(0)
    if (first !== first.toUpperCase()) this.report(line, `unknown helper ${ast.name}: it draws nothing`)
    const args = ast.args.map((x): Value => {
      if (x.k === 'state') return { _tag: 'Binding', name: x.name, scope: 'card', value: Machine.read(this.card, x.name) }
      if (x.k === 'shared') return { _tag: 'Binding', name: x.name, scope: 'shared', value: Machine.read(this.shared, x.name) }
      return ev(x)
    })
    if (ast.name === 'Stepper') this.startStepper(args)
    return { _tag: 'Component', name: ast.name, args }
  }

  /**
   * A `Stepper` bound to a name nothing set yet starts at its minimum: the card shows that number, so the state holds
   * it as the name's initial value and a reply or a `reset()` reads the same number. Without a minimum it stays unset.
   */
  private startStepper(args: Array<Value>): void {
    const binding = args[1]
    if (!isBinding(binding) || binding.value !== null) return
    const last = args.at(-1)
    const positional = args[2] !== undefined && !isRecord(args[2]) ? args[2] : undefined
    const raw = positional ?? (isRecord(last) ? last['min'] : undefined)
    if (raw === undefined || raw === null || raw === '') return
    const min = number(raw)
    if (!Number.isFinite(min)) return
    const scope = binding.scope === 'card' ? this.card : this.shared
    if (Object.hasOwn(scope.vars, binding.name) || Object.hasOwn(scope.initials, binding.name)) return
    scope.initials[binding.name] = min
    args[1] = { ...binding, value: min }
  }

  private evalAst(ast: Ast, stack: ReadonlyArray<string>, line: number): Value {
    const ev = (x: Ast): Value => this.evalAst(x, stack, line)
    switch (ast.k) {
      case 'lit':
        return ast.v
      case 'state':
        return Machine.read(this.card, ast.name)
      case 'shared':
        return Machine.read(this.shared, ast.name)
      case 'ref':
        return this.resolve(ast.name, stack, line)
      case 'list':
        return ast.items.map(ev)
      case 'map':
        return Object.fromEntries(ast.entries.filter(e => e.key !== '_tag').map(e => [e.key, ev(e.value)]))
      case 'get':
        return this.member(ev(ast.x), ev(ast.key))
      case 'not':
        return !truthy(ev(ast.x))
      case 'neg':
        return -number(ev(ast.x))
      case '?:':
        return truthy(ev(ast.c)) ? ev(ast.a) : ev(ast.b)
      case 'bin':
        return this.binary(ast, ev)
      case 'call':
        return this.call(ast, ev, line)
    }
  }
}

/** Evaluates `root` against a state: declarations take their initial value once, existing values are kept. Never throws. */
export const evaluateProgram = (program: Program, state: ProgramState): Evaluation => {
  const machine = Machine.make(program, state)
  let root: Value = null
  let hasRoot = false
  for (const statement of program.statements) {
    if (statement.kind !== 'let') continue
    const value = machine.evaluate({ k: 'ref', name: statement.name }, statement.line)
    if (statement.name !== 'root') continue
    root = value
    hasRoot = true
  }
  if (!hasRoot && program.statements.length > 0) machine.diagnostics.push({ line: 1, message: 'no root statement: the card draws nothing' })
  return { root, state: machine.state(), diagnostics: machine.diagnostics }
}
