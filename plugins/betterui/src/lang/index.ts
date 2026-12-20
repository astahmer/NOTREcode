/**
 * The BetterUI language: parse a program, evaluate it against a card's state, run an action. Pure and synchronous, so
 * the web island, `betterui.check` and the tests share one implementation (golden rule 15).
 */
export { parseProgram } from './parse.ts'
export { evaluateProgram } from './evaluate.ts'
export { runAction, writeBinding } from './actions.ts'
export * from './coerce.ts'
export * from './types.ts'
