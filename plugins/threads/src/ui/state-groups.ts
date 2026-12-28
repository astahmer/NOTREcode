import type { ThreadSection } from '../thread-sections.ts'

/** The state groups: each gathers the sections `threads.counts` counts (`thread-sections.ts`). */
export type StateGroup = 'needs-you' | 'pinned' | 'running' | 'waiting' | 'earlier' | 'archived'

/**
 * The list's state groups, in the order the rows draw them (the design's NEEDS YOU, RUNNING, EARLIER): a failed last turn
 * asks for the person like a question does; a thread that only waits stands under Waiting (owner 2026-12-23: two such
 * threads read as running); finished and done rows are Earlier. Pinned keeps its own group, and Archived is the Archived
 * view's own.
 */
export const stateGroups: ReadonlyArray<{
  readonly key: StateGroup
  readonly title: string
  readonly sections: ReadonlyArray<ThreadSection>
}> = [
  { key: 'needs-you', title: 'Needs you', sections: ['needs-you', 'failed'] },
  { key: 'pinned', title: 'Pinned', sections: ['pinned'] },
  { key: 'running', title: 'Running', sections: ['active'] },
  { key: 'waiting', title: 'Waiting', sections: ['waiting'] },
  { key: 'earlier', title: 'Earlier', sections: ['idle', 'done'] },
  { key: 'archived', title: 'Archived', sections: ['archived'] },
]
