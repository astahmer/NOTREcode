import { Effect, type FileSystem, type Path } from 'effect'
import type { ChildProcessSpawner } from 'effect/process'
import type { TreeRule } from './rule.ts'
import type { TreeReading } from './tree.ts'

/** One offence: the rule, the file to open and what is wrong there. */
export interface Red {
  readonly rule: string
  readonly file: string
  readonly message: string
}

export type Finding = Omit<Red, 'rule'>

export interface Judged {
  readonly root: string
  readonly tree: TreeReading
}

/**
 * One judgement over the reading: green is an empty list. The test file asserts each verdict and the command
 * (`main.ts`) prints them, so the two cannot disagree on what a rule refuses.
 */
export interface TreeVerdict {
  readonly id: string
  readonly title: string
  readonly judge: (
    options: Judged,
  ) => Effect.Effect<ReadonlyArray<Finding>, unknown, FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner>
}

/** A rule whose fact is already the offending lines (`file:line …`). */
export const lineVerdict = (rule: TreeRule<ReadonlyArray<string>>, title: string, advice = ''): TreeVerdict => ({
  id: rule.id,
  title,
  judge: ({ tree }) =>
    Effect.succeed([...tree.factsOf(rule)].flatMap(([file, lines]) => lines.map(line => ({ file, message: advice === '' ? line : `${line}: ${advice}` })))),
})
