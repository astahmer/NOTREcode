/**
 * The one edit that turns `before` into `after`: a common prefix and suffix around one replaced span. A client diffs its
 * field against the document it holds and applies the result as a CRDT transaction, and a server-side text operation
 * (`spaces` page writes) sends its own edit as the same delta, so both go through one diff.
 *
 * The offsets are UTF-16 ones because `Y.Text` inserts and deletes by UTF-16 index, but an edit boundary never splits a
 * surrogate pair: Yjs encodes text as UTF-8, and half a code point reaches the other replica as U+FFFD, leaving the two
 * replicas with different bodies that no later edit reconciles. So the scan stops on the code point it straddles.
 */

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff
const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff

/** `index` falls between the two units of one code point: an edit placed there would carry or remove half of it. */
const splitsPair = (text: string, index: number) =>
  index > 0 && index < text.length && isHighSurrogate(text.charCodeAt(index - 1)) && isLowSurrogate(text.charCodeAt(index))

/** Characters compared at once: the engine compares two slices far faster than a loop reads them one by one. */
const sliceLength = 4096

/** Characters `one` and `other` start with alike, `limit` at most. */
const commonStart = (one: string, other: string, limit: number) => {
  let count = 0
  while (count + sliceLength <= limit && one.slice(count, count + sliceLength) === other.slice(count, count + sliceLength)) count += sliceLength
  while (count < limit && one.charCodeAt(count) === other.charCodeAt(count)) count += 1
  return count
}

/** Characters `one` and `other` end with alike, `limit` at most. */
const commonEnd = (one: string, other: string, limit: number) => {
  let count = 0
  while (
    count + sliceLength <= limit &&
    one.slice(one.length - count - sliceLength, one.length - count) === other.slice(other.length - count - sliceLength, other.length - count)
  )
    count += sliceLength
  while (count < limit && one.charCodeAt(one.length - 1 - count) === other.charCodeAt(other.length - 1 - count)) count += 1
  return count
}

export const textDiff = (before: string, after: string) => {
  const shorter = Math.min(before.length, after.length)
  let start = commonStart(before, after, shorter)
  let end = commonEnd(before, after, shorter - start)
  // Both scans only ever move outward from an equal run, so moving each boundary back onto its code point keeps the prefix
  // and the suffix apart: the replaced span grows, never inverts.
  if (splitsPair(before, start)) start -= 1
  if (splitsPair(before, before.length - end) || splitsPair(after, after.length - end)) end -= 1
  return { index: start, remove: before.length - start - end, insert: after.slice(start, after.length - end) }
}

/** `text` in pieces of at most `limit` characters (two at least, so a pair always fits), none ending inside a surrogate pair. */
const textPieces = (text: string, limit: number): ReadonlyArray<string> => {
  const pieces: Array<string> = []
  for (let from = 0; from < text.length;) {
    const to = Math.min(text.length, from + Math.max(2, limit))
    const end = splitsPair(text, to) ? to - 1 : to
    pieces.push(text.slice(from, end))
    from = end
  }
  return pieces
}

/** Characters of the sample that finds a stretch two texts share. */
const sampleLength = 32
/** Where in a text the samples are taken, the middle first. */
const sampleAt = [1 / 2, 1 / 4, 3 / 4, 1 / 8, 3 / 8, 5 / 8, 7 / 8]
/** How many times a stretch is looked for on each side of the one found before. */
const sharedDepth = 12

/** The longest stretch `held` and `other` share around one of the samples, never cut inside a surrogate pair. */
const sharedStretch = (held: string, other: string) => {
  let best = { held: 0, other: 0, length: 0 }
  for (const share of sampleAt) {
    const at = Math.floor((other.length - sampleLength) * share)
    if (at < 0) break
    const sample = other.slice(at, at + sampleLength)
    for (const found of new Set([held.indexOf(sample), held.lastIndexOf(sample)])) {
      if (found === -1) continue
      const before = commonEnd(held.slice(0, found), other.slice(0, at), Math.min(found, at))
      const after = commonStart(held.slice(found), other.slice(at), Math.min(held.length - found, other.length - at))
      let from = -before
      let to = after
      if (splitsPair(held, found + from) || splitsPair(other, at + from)) from += 1
      if (splitsPair(held, found + to) || splitsPair(other, at + to)) to -= 1
      if (to - from > best.length) best = { held: found + from, other: at + from, length: to - from }
    }
    if (best.length > other.length / 2) break
  }
  return best.length === 0 ? undefined : best
}

/**
 * What `other` has that `held` does not, as insertions into `held` in order, and how many characters the two share. Two
 * versions of one text, each edited since they were equal, join this way with nothing deleted and the shared text once.
 */
const textMissing = (held: string, other: string) => {
  const inserts: Array<{ readonly index: number; readonly remove: 0; readonly insert: string }> = []
  let common = 0
  const walk = (base: number, held: string, other: string, depth: number): void => {
    const { index, remove, insert } = textDiff(held, other)
    common += held.length - remove
    if (insert === '') return
    const rest = held.slice(index, index + remove)
    const shared = depth === 0 ? undefined : sharedStretch(rest, insert)
    if (shared === undefined) {
      inserts.push({ index: base + index + remove, remove: 0, insert })
      return
    }
    walk(base + index, rest.slice(0, shared.held), insert.slice(0, shared.other), depth - 1)
    common += shared.length
    const after = shared.held + shared.length
    walk(base + index + after, rest.slice(after), insert.slice(shared.other + shared.length), depth - 1)
  }
  walk(0, held, other, sharedDepth)
  return { common, inserts }
}

/** How a large text is written and joined, beside the one edit `textDiff` finds. */
export const LargeText = { pieces: textPieces, missing: textMissing } as const
