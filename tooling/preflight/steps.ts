/**
 * The static steps `node --run preflight` runs, apart from their runner so the stamp's plan hash (`stamp.ts`) can name
 * them without loading it.
 */
export const preflightSteps: ReadonlyArray<{ readonly name: string; readonly command: ReadonlyArray<string> }> = [
  { name: 'typecheck', command: ['node', 'tooling/typecheck/main.ts'] },
  { name: 'lint', command: ['node', 'tooling/lint-all/main.ts'] },
  { name: 'fmt', command: ['node', '--run', 'fmt:check'] },
  { name: 'regen', command: ['node', '--run', 'regen', '--', '--check'] },
  { name: 'map', command: ['node', 'verification/src/scratch/main.ts', 'map', '--check'] },
  { name: 'features', command: ['node', '--run', 'features:check'] },
  { name: 'agents', command: ['node', 'tooling/agents-md/main.ts'] },
  { name: 'guards', command: ['node', 'tooling/composition/guards.ts'] },
]
