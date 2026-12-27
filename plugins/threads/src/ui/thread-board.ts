import { Schema } from 'effect'
import type { ThreadSection } from '../thread-sections.ts'

/**
 * The thread list as a board: its columns are the state groups the list already draws (its sections, gathered), and a
 * card carried from one column to another runs a command the list already has, never a new one (ask00060, b:v8fn).
 * Pure: the view draws these columns and the list's own rows inside them, and reads what a drop does from here.
 */

/** The state groups: each gathers the sections `threads.counts` counts (`thread-sections.ts`). */
export const StateGroup = Schema.Literals(['needs-you', 'pinned', 'running', 'waiting', 'earlier', 'archived'])
export type StateGroup = typeof StateGroup.Type

/**
 * The list's state groups, in the order both the rows and the board's columns draw them (the design's NEEDS YOU,
 * RUNNING, EARLIER): a failed last turn asks for the person like a question does; a thread that only waits stands under
 * Waiting (owner 2026-12-23: two such threads read as running); finished and done rows are Earlier. Pinned keeps its own
 * group, and Archived is the Archived view's own.
 */
const stateGroups: ReadonlyArray<{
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

/** The group a row's section belongs to. */
const groupOfSection = (section: ThreadSection): StateGroup => stateGroups.find(group => group.sections.includes(section))?.key ?? 'earlier'

/**
 * The columns a board draws, in the list's order: Archived joins them when the list shows archived threads (its own
 * Archived view, or the state ticked), as its Archived section does among the rows.
 */
const columnsOf = (input: { readonly archived: boolean }): ReadonlyArray<StateGroup> =>
  stateGroups.flatMap(group => (group.key === 'archived' && !input.archived ? [] : [group.key]))

/**
 * Whether a command the list already runs sets a column: pin and unpin (Pinned, Earlier) and the archive (Archived). The
 * others are what a run does right now, so nothing drags a card into them.
 */
const settable = (key: StateGroup): boolean => key === 'pinned' || key === 'earlier' || key === 'archived'

/** What a drop runs: a command the list already has, never a new one. */
type BoardCommand = 'pin' | 'unpin' | 'archive' | 'unarchive'

/** What dropping a card onto a column does: one command, or nothing and the words that say why. */
export type BoardMove = { readonly _tag: 'Move'; readonly command: BoardCommand } | { readonly _tag: 'Refused'; readonly why: string }

/**
 * What a column says while a card it would take is carried: the command's own word, so a person reads what the drop does
 * rather than where the card is guessed to land (a pinned thread that runs goes back to Running from Earlier, for one).
 */
const doing = (command: BoardCommand): string => ({ pin: 'Pin', unpin: 'Unpin', archive: 'Archive', unarchive: 'Unarchive' })[command]

/**
 * The one rule a drop follows: onto Pinned pins, onto Earlier unpins (nothing else sets it), onto Archived archives, and a
 * card carried out of Archived unarchives. A column whose rows are what a run does takes no drop, and neither does a card
 * dropped on the column it already stands in. `from` is the group the card was drawn in, `pinned` and `archived` its own
 * facts.
 */
const moveFor = (input: { readonly from: StateGroup; readonly to: StateGroup; readonly pinned: boolean; readonly archived: boolean }): BoardMove => {
  const { from, to, pinned, archived } = input
  if (!settable(to)) return { _tag: 'Refused', why: 'A run sets this, not a drag' }
  if (from === to) return { _tag: 'Refused', why: archived ? 'Already archived' : pinned ? 'Already pinned' : 'Already here' }
  // One drop is one command, so an archived card can leave Archived and nothing more: dropped on Pinned it would stay where
  // the pin leaves it, never where the person dropped it. No command unarchives and pins at once, so this one is refused.
  if (archived && to === 'pinned') return { _tag: 'Refused', why: 'Unarchive it first' }
  if (archived) return { _tag: 'Move', command: 'unarchive' }
  if (to === 'archived') return { _tag: 'Move', command: 'archive' }
  if (to === 'pinned') return pinned ? { _tag: 'Refused', why: 'Already pinned' } : { _tag: 'Move', command: 'pin' }
  return pinned ? { _tag: 'Move', command: 'unpin' } : { _tag: 'Refused', why: 'Nothing to unpin' }
}

export const ThreadBoard = {
  stateGroups,
  groupOfSection,
  columnsOf,
  settable,
  moveFor,
  doing,
} as const
