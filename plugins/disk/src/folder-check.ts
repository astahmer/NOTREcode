import type { Leftover } from '@notrecode/leftovers/contracts'
import { Reasons } from '@notrecode/leftovers/reason'
import { TextKit } from '@notrecode/runtime-contracts/text'

const minute = 60_000
const hour = 60 * minute
const day = 24 * hour

/** How long nothing was written, in whole units a sentence can carry. */
const quietFor = (millis: number): string => {
  if (millis >= day) return TextKit.plural({ count: Math.floor(millis / day), one: 'day' })
  if (millis >= hour) return TextKit.plural({ count: Math.floor(millis / hour), one: 'hour' })
  return TextKit.plural({ count: Math.max(1, Math.floor(millis / minute)), one: 'minute' })
}

/** What the walk and the process list say about a folder, and nothing they did not look at. */
const activityOf = (input: {
  readonly running: string | null
  readonly lastWriteAt: number | null
  readonly recent: boolean
  readonly now: number
}): string => {
  if (input.running !== null) return `${input.running} is running in this workspace`
  if (input.lastWriteAt === null) return 'last write unknown'
  const elapsed = quietFor(input.now - input.lastWriteAt)
  return input.recent ? `written ${elapsed} ago` : `no file written for ${elapsed}`
}

/** What Leftovers found in a folder, in the words of its clean-up dialog. A folder it did not list or could not answer for says so: never "nothing to lose". */
const holdsOf = (item: Leftover | undefined): string => {
  if (item === undefined) return 'changes and files not checked'
  const held = [
    ...((item.commits ?? 0) > 0 ? [TextKit.plural({ count: item.commits ?? 0, one: 'unlanded change' })] : []),
    ...((item.ignoredFiles ?? 0) > 0 ? [TextKit.plural({ count: item.ignoredFiles ?? 0, one: 'uncommitted file' })] : []),
  ]
  if (held.length > 0) return held.join(', ')
  if (Reasons.of(item).includes('unreadable')) return 'changes and files could not be read'
  if (item.commits === undefined || item.ignoredFiles === undefined) return 'changes and files not checked'
  return 'no unlanded change, no uncommitted file'
}

/** The words a Storage row says instead of a verdict: what was checked, and what it found. */
export class FolderCheck {
  static readonly activity = activityOf
  static readonly holds = holdsOf
}
