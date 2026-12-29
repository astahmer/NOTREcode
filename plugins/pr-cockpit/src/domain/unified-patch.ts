import { Schema } from 'effect'

export const PatchLine = Schema.Struct({
  /** `note` is git's own remark on the line above, such as a missing newline at the end of the file. */
  kind: Schema.Literals(['added', 'removed', 'context', 'note']),
  text: Schema.String,
  oldLine: Schema.NullOr(Schema.Int),
  newLine: Schema.NullOr(Schema.Int),
})
export type PatchLine = typeof PatchLine.Type

export interface PatchHunk {
  readonly header: string
  readonly lines: ReadonlyArray<PatchLine>
}

const HUNK_HEADER = /^@@ -(?<oldStart>\d+)(?:,\d+)? \+(?<newStart>\d+)(?:,\d+)? @@/u

/** Reads the hunks of one file's unified diff, numbering each line on the sides it is on. */
export const parseUnifiedPatch = (patch: string): ReadonlyArray<PatchHunk> => {
  const hunks: Array<{ readonly header: string; readonly lines: Array<PatchLine> }> = []
  let oldLine = 0
  let newLine = 0
  for (const line of patch.split('\n')) {
    const start = HUNK_HEADER.exec(line)?.groups
    if (start !== undefined) {
      oldLine = Number(start.oldStart)
      newLine = Number(start.newStart)
      hunks.push({ header: line, lines: [] })
      continue
    }
    const lines = hunks.at(-1)?.lines
    if (lines === undefined) {
      continue
    }
    const text = line.slice(1)
    if (line.startsWith('+')) {
      lines.push({ kind: 'added', text, oldLine: null, newLine })
      newLine += 1
    } else if (line.startsWith('-')) {
      lines.push({ kind: 'removed', text, oldLine, newLine: null })
      oldLine += 1
    } else if (line.startsWith(' ')) {
      lines.push({ kind: 'context', text, oldLine, newLine })
      oldLine += 1
      newLine += 1
    } else if (line.startsWith('\\')) {
      lines.push({ kind: 'note', text: text.trim(), oldLine: null, newLine: null })
    }
  }
  return hunks
}
