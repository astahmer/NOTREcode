import type { ActionOutcome, ActionValue, BindingValue, Json, Program, ProgramState } from './types.ts'

/**
 * STUB — the `lang` swarm task replaces this file with the port of the actions of `rune-betterui` (`set`, `reset`,
 * `toggle`, `push`, `toggleIn`, `remove`, `reply`, `open`, `copy`, `seq`). Keep the exported signatures.
 */

/** Runs one action against the program's state: the next state and the effects the host carries out. Never throws. */
export const runAction = (_program: Program, state: ProgramState, _action: ActionValue): ActionOutcome => ({ state, effects: [] })

/** Writes an input's value through its binding (`$x` into the card scope, `@x` into the shared one). */
export const writeBinding = (state: ProgramState, binding: BindingValue, value: Json): ProgramState =>
  binding.scope === 'card'
    ? { ...state, card: { ...state.card, vars: { ...state.card.vars, [binding.name]: value } } }
    : { ...state, shared: { ...state.shared, vars: { ...state.shared.vars, [binding.name]: value } } }
