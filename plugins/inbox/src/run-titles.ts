import type { AttentionKind } from './contracts.ts'

/**
 * A run notice's title in a person's words. An agent turn is what almost every run is, and the row already names its
 * thread, so it reads "Turn finished" rather than its operation id (`Run finished: agent.turn`); any other run keeps
 * its kind, which is the only name it has.
 */
export class RunTitles {
  /** A run nobody here may drive for its project's own settings: it waits for a command, not for an approval. */
  static readonly held = (runKind: string): string => (runKind === 'agent.turn' ? 'Turn waits for you' : `Waits for you: ${runKind}`)

  static readonly of = (kind: AttentionKind, runKind: string): string => {
    if (runKind === 'agent.turn') return kind === 'needsApproval' ? 'Needs you' : kind === 'failed' ? 'Turn failed' : 'Turn finished'
    return kind === 'needsApproval' ? `Needs you: ${runKind}` : kind === 'failed' ? `Run failed: ${runKind}` : `Run finished: ${runKind}`
  }
}
