/** One file of the tree, with its repository-relative path. */
export interface TreeFile {
  readonly path: string
  readonly text: string
}

/**
 * One rule over the tree, in two halves. `scan` reads one file alone and answers a fact, or nothing; the judgement over
 * every fact (allow lists, frozen lists, edges between files) is the rule's verdict (`verdicts.ts`) or guard.
 */
export interface TreeRule<Fact = unknown> {
  readonly id: string
  /** Whether the rule reads this file at all. */
  readonly reads: (path: string) => boolean
  readonly scan: (file: TreeFile) => Fact | undefined
}

export const treeRule = <Fact>(rule: TreeRule<Fact>): TreeRule<Fact> => rule
