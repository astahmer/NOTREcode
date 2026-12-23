import { Effect } from 'effect'

/**
 * The program checker, loaded by the first card somebody checks, saves or leaves unsent. It reads the component catalog,
 * and with it the whole browser UI library (216 modules on 2026-12-23), which a server that starts has no use for.
 */
export const programCheck = Effect.map(
  Effect.promise(() => import('./check.ts')),
  module => module.ProgramCheck,
)
