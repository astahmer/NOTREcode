import type { Note, ProposedChange } from './contracts.ts'
import { MemoryScoring } from './scoring.ts'
import { Utf8 } from './utf8.ts'

/** A note longer than this is offered a shorter version; the version keeps whole sentences up to `shortBytes`. */
const longBytes = 400
const shortBytes = 240

/** Two notes of one scope and kind sharing this share of their words likely say the same thing: a proposal, so a person decides. */
const sameThreshold = 0.55

const normalized = (text: string): string =>
  text
    .toLowerCase()
    .replace(/\s+/gu, ' ')
    .trim()
    .replace(/[.!?;:]+$/u, '')

const overlap = (left: ReadonlySet<string>, right: ReadonlySet<string>): number => {
  if (left.size < 3 || right.size < 3) return 0
  const shared = [...left].filter(term => right.has(term)).length
  return shared / (left.size + right.size - shared)
}

/** The leading sentences that fit `shortBytes`; `undefined` when no shorter whole-sentence version exists. */
const shortened = (text: string): string | undefined => {
  const sentences = text.match(/[^.!?]+[.!?]+(\s+|$)|[^.!?]+$/gu) ?? [text]
  const kept = sentences.reduce<string>((sum, sentence) => (Utf8.byteLength(sum + sentence) <= shortBytes ? sum + sentence : sum), '')
  const result = kept.trim()
  if (result === '' || Utf8.byteLength(result) > Utf8.byteLength(text) * 0.7) return undefined
  return result
}

/** A merge item for two notes of one scope and kind that say nearly the same thing; the longer text is kept. */
const mergeChange = (note: Note, twin: Note): ProposedChange => ({
  action: 'merge',
  notes: [note.id, twin.id],
  text: Utf8.byteLength(twin.text) > Utf8.byteLength(note.text) ? twin.text : note.text,
  reason: 'The two notes say nearly the same thing.',
})

/**
 * The deterministic clean-up rules behind `memory.clean` and `memory.purify`'s duplicate check: two notes of one scope
 * and kind that share at least 55% of their words are a merge a person decides. Notes already taken (busy, pinned or
 * proposed already) are left alone, and each note lands in one change at most.
 */
export class Review {
  /**
   * The deterministic clean-up pass behind `memory.clean`: archive a note a newer one replaced and the older copies of
   * the same text, merge two notes of one scope and kind that share most of their words, and shorten a very long note
   * to its leading sentences. Notes come newest first; a note already in a pending item (`busy`) is left alone, and
   * each note lands in one change at most. A proposal, never a write: a person applies the items they pick.
   */
  static readonly cleanChanges = (notes: ReadonlyArray<Note>, busy: ReadonlySet<string>): ReadonlyArray<ProposedChange> => {
    const taken = new Set(busy)
    const changes: Array<ProposedChange> = []
    const free = () => notes.filter(note => !taken.has(note.id))
    for (const note of free())
      if (note.supersededBy !== undefined) {
        taken.add(note.id)
        changes.push({ action: 'archive', notes: [note.id], reason: 'A newer note replaced it.' })
      }
    const seen = new Map<string, Note>()
    for (const note of free()) {
      const key = `${note.scope}\u0000${normalized(note.text)}`
      const newer = seen.get(key)
      if (newer === undefined) {
        seen.set(key, note)
        continue
      }
      taken.add(note.id)
      changes.push({ action: 'archive', notes: [note.id], reason: 'Same text as a newer note.' })
    }
    changes.push(...Review.mergeChanges({ notes, taken }))
    for (const note of free()) {
      if (Utf8.byteLength(note.text) <= longBytes) continue
      const text = shortened(note.text)
      if (text === undefined) continue
      taken.add(note.id)
      changes.push({ action: 'shorten', notes: [note.id], text, reason: 'Long; its first sentences carry it.' })
    }
    return changes
  }

  /** Merge items for near-duplicate pairs among the notes not in `taken`; adds both notes of each pair to `taken`. */
  static readonly mergeChanges = (input: { readonly notes: ReadonlyArray<Note>; readonly taken: Set<string> }): ReadonlyArray<ProposedChange> => {
    const changes: Array<ProposedChange> = []
    const free = () => input.notes.filter(note => !input.taken.has(note.id))
    const terms = new Map(free().map(note => [note.id, new Set(MemoryScoring.queryTerms(note.text))] as const))
    for (const note of free()) {
      if (input.taken.has(note.id)) continue
      const twin = free().find(
        other =>
          other.id !== note.id &&
          !input.taken.has(other.id) &&
          other.scope === note.scope &&
          other.kind === note.kind &&
          overlap(terms.get(note.id) ?? new Set(), terms.get(other.id) ?? new Set()) >= sameThreshold,
      )
      if (twin === undefined) continue
      input.taken.add(note.id)
      input.taken.add(twin.id)
      changes.push(mergeChange(note, twin))
    }
    return changes
  }
}
