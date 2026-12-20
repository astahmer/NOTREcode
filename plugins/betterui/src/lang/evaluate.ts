import { type Evaluation, type Program, type ProgramState } from './types.ts'

/**
 * STUB — the `lang` swarm task replaces this file with the port of `rune-betterui` `lang.js` (`HELPERS`, `evalAst`,
 * `evaluateProgram`). Keep the exported signatures.
 */

/** Evaluates `root` against a state: declarations take their initial value once, existing values are kept. Never throws. */
export const evaluateProgram = (program: Program, state: ProgramState): Evaluation => ({
  root: null,
  state,
  diagnostics: program.diagnostics,
})
