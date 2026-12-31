import type { RewindResult } from './contracts.ts'

/**
 * What `checkpoints.rewind` did, one line per half: the files it restored and the thread it forked. Its own module so the
 * REPL loop can print it without importing the command module, which reaches this process's runtime (chunk E2: a thin
 * client must not).
 */
export const rewindLines = (result: RewindResult): ReadonlyArray<string> => [
  ...(result.files === null
    ? []
    : [
        `files restored in ${result.files.workspacePath}: ${result.files.restored} restored, ${result.files.removed} removed${result.files.conflicted ? ' (conflicted: run `jj st` there)' : ''}`,
      ]),
  ...(result.conversation === null
    ? []
    : [
        `messages forked at seq ${result.conversation.messageSeq}: continue in thread ${result.conversation.threadId} (${result.conversation.sourceThreadId} keeps its history)`,
      ]),
]
