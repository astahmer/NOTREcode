import { textDiff } from './text-diff.ts'

/**
 * One person's draft edited on two devices since both last agreed: `base` is the text this device last had in common
 * with the server, `local` what its field holds, `kept` what the server holds now. Edits in different places are both
 * applied; where both rewrote the same place, both wordings stay, so no typed word is ever dropped.
 */
export interface KeptMerge {
  readonly text: string
  /** Both sides had changed: the person is told the text joins two devices. */
  readonly merged: boolean
}

type Edit = ReturnType<typeof textDiff>

const isUnchanged = (edit: Edit) => edit.remove === 0 && edit.insert === ''
const endOf = (edit: Edit) => edit.index + edit.remove

/** Both touch the same characters, or both insert at the same place. */
const overlaps = (one: Edit, other: Edit) =>
  (one.index < endOf(other) && other.index < endOf(one)) || (one.index === other.index && one.remove === 0 && other.remove === 0)

/** What `edit` leaves of `base` between `start` and `end`, a span that holds the edit whole. */
const regionOf = (base: string, edit: Edit, start: number, end: number) => base.slice(start, edit.index) + edit.insert + base.slice(endOf(edit), end)

/** Two wordings of one place: the longer when it holds the other, else the server's then this device's. */
const join = (kept: string, local: string) => {
  if (local.includes(kept)) return local
  if (kept.includes(local)) return kept
  if (/\s$/.test(kept) || /^\s/.test(local)) return kept + local
  return kept + (kept.includes('\n') || local.includes('\n') ? '\n' : ' ') + local
}

export const mergeKept = (input: {
  readonly base: string
  readonly local: string
  readonly kept: string
  /** The server's draft is empty because its words were sent. */
  readonly sent: boolean
}): KeptMerge => {
  const { base, local, kept } = input
  if (local === kept || local === base) return { text: kept, merged: false }
  if (kept === base) return { text: local, merged: false }
  // The words were sent: only what was typed after them is still a draft. A text that no longer starts with them was
  // begun anew (or edited inside), and stays whole.
  if (input.sent) return { text: base !== '' && local.startsWith(base) ? local.slice(base.length).trimStart() : local, merged: false }
  const mine = textDiff(base, local)
  const theirs = textDiff(base, kept)
  if (isUnchanged(mine)) return { text: kept, merged: false }
  if (isUnchanged(theirs)) return { text: local, merged: false }
  if (overlaps(mine, theirs)) {
    const start = Math.min(mine.index, theirs.index)
    const end = Math.max(endOf(mine), endOf(theirs))
    const region = join(regionOf(base, theirs, start, end), regionOf(base, mine, start, end))
    return { text: base.slice(0, start) + region + base.slice(end), merged: true }
  }
  const [first, second] = mine.index < theirs.index || (mine.index === theirs.index && mine.remove === 0) ? [mine, theirs] : [theirs, mine]
  const text = base.slice(0, first.index) + first.insert + base.slice(endOf(first), second.index) + second.insert + base.slice(endOf(second))
  return { text, merged: true }
}
