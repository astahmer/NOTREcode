import type { Program } from './types.ts'

/**
 * STUB — the `lang` swarm task replaces this file with the port of `rune-betterui` `lang.js` (`tokenize`,
 * `parseExpression`, `parseProgram`, `cardIdOf`). Keep the exported signatures.
 */

/** Parses a program: one statement per line (a statement spans lines while a bracket is open). Never throws. */
export const parseProgram = (source: string): Program => ({
  statements: [],
  cardId: null,
  diagnostics: source.trim() === '' ? [] : [{ line: 1, message: 'the BetterUI parser is not implemented yet' }],
})
