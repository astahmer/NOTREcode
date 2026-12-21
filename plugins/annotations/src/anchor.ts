import { Hash } from 'effect'

/**
 * Where a line comment sits after the code under it changed (research/code-viewer-2026-12-20.md, slice 4). A comment
 * is anchored by the revision it was written on (a jj change id, which survives a rewrite, or a git commit id), its
 * path, line and side, and a hash of the line's text. Read against the file as it is now, the anchor is where it was
 * when the line there still hashes the same; otherwise the nearest line with that hash on the same side takes it
 * (lines added or removed above moved it); with no such line the comment is outdated, as GitHub marks one whose line
 * changed. Comments written before anchors were kept (no hash) stay where they were.
 */

/** The hash of one line's text, trailing whitespace ignored (an editor's trim never outdates a comment). */
export const lineHash = (text: string): string => {
  const line = (text.split('\n')[0] ?? '').trimEnd()
  return `${(Hash.string(line) >>> 0).toString(16)}${line.length.toString(16)}`
}

export interface Anchor {
  readonly line: number
  readonly lineHash: string
}

export type Placement =
  | { readonly _tag: 'Anchored'; readonly line: number }
  | { readonly _tag: 'Moved'; readonly line: number; readonly from: number }
  | { readonly _tag: 'Outdated'; readonly line: number }

/** Where `anchor` sits in `text`, the side's file as it is now. */
export const reanchor = (anchor: Anchor, text: string): Placement => {
  if (anchor.lineHash === '') return { _tag: 'Anchored', line: anchor.line }
  const lines = text.split('\n')
  const at = lines[anchor.line - 1]
  if (at !== undefined && lineHash(at) === anchor.lineHash) return { _tag: 'Anchored', line: anchor.line }
  let best: number | undefined
  for (const [index, line] of lines.entries()) {
    if (lineHash(line) !== anchor.lineHash) continue
    const candidate = index + 1
    if (best === undefined || Math.abs(candidate - anchor.line) < Math.abs(best - anchor.line)) best = candidate
  }
  return best === undefined ? { _tag: 'Outdated', line: anchor.line } : { _tag: 'Moved', line: best, from: anchor.line }
}
