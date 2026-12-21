import { Coerce } from './coerce.ts'
import { Helpers, Machine, type MutableScope } from './evaluate.ts'
import type { ActionEffect, ActionOutcome, ActionValue, Ast, BindingValue, Json, ProgramState, Program, Value } from './types.ts'

const { isAction, list, text, toJson, truthy } = Coerce

/**
 * The actions a press runs, ported from `rune-betterui` `init.js` `run` (MIT): `set`, `reset`, `toggle`, `push`,
 * `toggleIn`, `remove` write state; `reply`, `copy`, `open` and a bare `reset()` become effects the host carries out
 * (sending the message, the clipboard, unlocking the card). Pure: the state goes in, the next state comes out.
 */

type CallAst = Extract<Ast, { readonly k: 'call' }>

/** An action's first argument when it names state: `$x` (the card's) or `@x` (the thread's). */
const targetOf = (machine: Machine, ast: Ast | undefined): { readonly scope: MutableScope; readonly name: string } | null =>
  ast?.k === 'state' ? { scope: machine.card, name: ast.name } : ast?.k === 'shared' ? { scope: machine.shared, name: ast.name } : null

const run = (machine: Machine, call: CallAst, effects: Array<ActionEffect>): void => {
  const ev = (ast: Ast | undefined): Value => (ast === undefined ? null : machine.evaluate(ast))
  const target = targetOf(machine, call.args[0])
  const write = (value: Value): void => {
    if (target === null) return
    target.scope.vars[target.name] = toJson(value)
    machine.invalidate()
  }
  const read = (): Json => (target === null ? null : Machine.read(target.scope, target.name))
  switch (call.name) {
    case 'set':
      write(ev(call.args[1]))
      return
    case 'toggle':
      write(!truthy(read()))
      return
    case 'push':
      write([...list(read()), ev(call.args[1])])
      return
    case 'toggleIn': {
      if (target === null) return
      const value = ev(call.args[1])
      const items = list(read())
      write(items.some(x => Helpers.equals(x, value)) ? items.filter(x => !Helpers.equals(x, value)) : [...items, value])
      return
    }
    case 'remove': {
      if (target === null) return
      const value = ev(call.args[1])
      write(list(read()).filter(x => !Helpers.equals(x, value)))
      return
    }
    case 'reset': {
      if (target !== null) {
        const { scope, name } = target
        if (Object.hasOwn(scope.initials, name)) scope.vars[name] = scope.initials[name] ?? null
        else if (target.scope === machine.shared) scope.vars[name] = null
        else delete scope.vars[name]
      } else {
        machine.card.vars = { ...machine.card.initials }
        for (const name of machine.sharedDeclarations()) machine.shared.vars[name] = machine.shared.initials[name] ?? null
        effects.push({ _tag: 'Unlock' })
      }
      machine.invalidate()
      return
    }
    case 'reply': {
      const message = text(ev(call.args[0])).trim()
      if (message === '') return
      const mode = call.args[1] !== undefined && text(ev(call.args[1])) === 'multi' ? 'multi' : 'once'
      effects.push({ _tag: 'Reply', text: message, mode })
      return
    }
    case 'open': {
      const url = text(ev(call.args[0]))
      if (/^https?:\/\//iu.test(url)) effects.push({ _tag: 'Open', url })
      return
    }
    case 'copy': {
      const value = text(ev(call.args[0]))
      if (value !== '') effects.push({ _tag: 'Copy', text: value })
      return
    }
    case 'seq':
      for (const arg of call.args) {
        const step = ev(arg)
        if (isAction(step)) runSafely(machine, step.ast, effects)
      }
      return
    default:
      return
  }
}

/** One action; a failing one changes nothing more and the next step of a `seq` still runs. */
const runSafely = (machine: Machine, call: CallAst, effects: Array<ActionEffect>): void => {
  try {
    run(machine, call, effects)
  } catch {
    machine.invalidate()
  }
}

/** Runs one action against the program's state: the next state and the effects the host carries out. Never throws. */
export const runAction = (program: Program, state: ProgramState, action: ActionValue): ActionOutcome => {
  const machine = Machine.make(program, state)
  const effects: Array<ActionEffect> = []
  runSafely(machine, action.ast, effects)
  return { state: machine.state(), effects }
}

/** Writes an input's value through its binding (`$x` into the card scope, `@x` into the shared one). */
export const writeBinding = (state: ProgramState, binding: BindingValue, value: Json): ProgramState =>
  binding.scope === 'card'
    ? { ...state, card: { ...state.card, vars: { ...state.card.vars, [binding.name]: value } } }
    : { ...state, shared: { ...state.shared, vars: { ...state.shared.vars, [binding.name]: value } } }
