/**
 * What each named cache miss cause means, in the reader's words. The Usage page and the cache alert read it, so one
 * cause has one name everywhere.
 */
export const missCauses = [
  ['newText', 'New text', 'Messages, tool results and files'],
  ['compaction', 'After compaction', 'Shortened prompt, written again'],
  ['expired', 'Cache expired', 'Paused longer than the cache lasts'],
  ['rewritten', 'Prompt changed', 'Different tools or instructions'],
  ['firstCall', 'First request', 'Start of a session'],
  ['switched', 'Account or model switched', 'Each has its own cache'],
] as const

export type MissCauseKey = (typeof missCauses)[number][0]

/** The label of a named cause, lower-cased for a sentence. */
export const causeLabel = (key: MissCauseKey): string => missCauses.find(([cause]) => cause === key)?.[1].toLowerCase() ?? key
