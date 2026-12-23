import { Config, Effect, FileSystem, Option, Path, Schema } from 'effect'

/**
 * The default scrubbers of a recorded transcript (golden rule 9): what changes between two runs of the same session
 * becomes a placeholder before the file is written, so two recordings come out byte-identical. Callers still pass
 * their scenario's own replacements (a thread id, a project path); these apply after them, to what a caller cannot
 * know: random ids, temp paths, timestamps, the padding a shorter placeholder would shift.
 */

export interface Recording {
  readonly text: string
  /** The caller's own `[from, to]` pairs, applied first: a scenario knows its thread id, its home, its project. */
  readonly replace?: ReadonlyArray<readonly [string, string]>
  /** `$HOME` of the recorded process, when the caller did not already replace it. */
  readonly home?: string | undefined
}

/** A UUID, a prefixed id (`trg_…`, `ckp_…`) or the note hash `n:…`: numbers are assigned by first appearance. */
const identityPattern =
  /\b(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|(trg|fire|env|cp|ckp|scan|rpt|report)_[0-9A-Za-z_-]{3,}|n:[0-9a-z-]{6,})\b/gu

const kindOf = (token: string): string => {
  if (token.startsWith('n:')) return 'note'
  const separator = token.indexOf('_')
  return separator === -1 ? 'id' : token.slice(0, separator)
}

const isoTime = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/gu
const epochMillis = /\b1\d{12}\b/gu
/** A followed run stamps each line with this machine's clock (`18:29:27`), which no recording can pin down. */
const localClock = /(?<!\d)\d{2}:\d{2}:\d{2}(?!\d)/gu
/** And it says how long the run took, as `TextKit.duration` writes it: `in 412ms`, `in 5.7s`, `in 2m 05s`, `in 1h 02m`. */
const tookMillis = /\bin (?:\d+h \d{2}m|\d+m \d{2}s|\d+(?:\.\d+)? ?(?:ms|s))\b/gu
/**
 * The scratch roots a test or a by-hand recording boots in; the files under them keep their own words. macOS names a
 * temp directory under `/var`, which is a link to `/private/var`, so a command that prints a canonical path prints
 * `/private/var/folders/…` where its input said `/var/folders/…`; both forms are the same root here. Any child counts,
 * whatever a caller prefixed it with (`notrecode-…`, `notre-config-…`), because the leak check below rejects every absolute
 * temp path that survives, and its own `/tmp` stands for `/private/tmp` too.
 */
const tempRoot = /(?<![\w.-])(?:\/(?:private\/)?(?:var\/folders\/(?:[^\s/]+\/)+T|tmp))(?:\/[A-Za-z0-9._-]+)?/gu

const residue = [
  { category: 'ISO date', pattern: /(?<!\d)\d{4}-\d{2}-\d{2}(?!\d)/u },
  { category: 'UUID', pattern: /(?<![0-9a-f])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![0-9a-f])/iu },
  // A leading slash in a URL, or in `<home>/...` and `<tmp>/...`, is not an absolute filesystem path.
  {
    category: 'absolute home/tmp path',
    pattern:
      /(?<![\w/>])(?:(?:\/(?:private\/)?(?:tmp|var\/(?:tmp|folders)|home|Users|root)|[a-z]:[\\/]+(?:Users|Temp|Windows[\\/]+Temp))(?=[\\/\s'"`,;:)\]}]|$))/iu,
  },
]

class UnscrubbedRecording extends Schema.TaggedError<UnscrubbedRecording>()('UnscrubbedRecording', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** Validate the exact bytes about to be written, including the command header and caller replacements. */
export const writeRecording = Effect.fn('recording write')(function* (input: { readonly file: string; readonly text: string }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const roots = yield* Effect.all(['HOME', 'TMPDIR', 'TEMP', 'TMP'].map(key => Config.option(Config.String(key))))
  const absoluteRoots = roots.flatMap(root =>
    Option.isSome(root) && path.isAbsolute(root.value) && root.value !== '/' ? [root.value.replace(/[\\/]+$/u, '')] : [],
  )
  const lines = input.text.split('\n')
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] ?? ''
    const category =
      residue.find(entry => entry.pattern.test(line))?.category ?? (absoluteRoots.some(root => line.includes(root)) ? 'absolute home/tmp path' : undefined)
    if (category !== undefined) {
      return yield* new UnscrubbedRecording({
        message: `Recording ${path.basename(input.file)}:${index + 1} contains an unscrubbed ${category}.`,
        hint: `Add a placeholder for that ${category} to the recording's replace pairs and record again (\`NOTRECODE_SCREENSHOTS=1\`).`,
      })
    }
  }
  yield* fs.writeFileString(input.file, input.text)
})

/** A gap of two spaces or more separates two columns; tabs are alignment the terminal does, not us. */
const columnGap = /\s{2,}/u

const isBlank = (line: string): boolean => line.trim().length === 0

/** A column of counts or durations reads right-aligned; every other column keeps the generator's left alignment. */
const numericColumn = /^[+-]?[\d.,]+%?$/u

/**
 * Recompute a block's column padding after scrubbing, so a column's width never depends on the id that sat in it. A
 * block keeps its first line's gaps (the generator's alignment), pads every cell to its column's widest value, keeps a
 * numeric column right-aligned, and drops the trailing padding a shorter placeholder left.
 */
const alignBlock = (block: ReadonlyArray<string>, changed: ReadonlyArray<boolean>): ReadonlyArray<string> => {
  if (block.length < 2 || !changed.some(Boolean)) return block
  if (block.some(line => line.includes('\t'))) return block
  const rows = block.map(line => line.split(columnGap))
  const width = rows[0]?.length ?? 0
  if (width < 2 || rows.some(row => row.length !== width)) return block
  const gaps = block[0]?.match(columnGap) ?? []
  const columns = Array.from({ length: width }, (_unused, index) => rows.map(row => row[index] ?? ''))
  const widest = columns.map(cells => Math.max(...cells.map(cell => cell.length)))
  // The first row is the header (a word); the body decides whether a column is numeric.
  const rightAligned = columns.map(cells => cells.length > 1 && cells.slice(1).every(cell => numericColumn.test(cell.trim())))
  return rows.map(row =>
    row
      .map((cell, index) => {
        // The last column carries no trailing padding; a numeric one keeps its leading padding (its alignment).
        if (index === width - 1) return rightAligned[index] === true ? cell.padStart(widest[index] ?? cell.length) : cell.trimEnd()
        const padded = rightAligned[index] === true ? cell.padStart(widest[index] ?? cell.length) : cell.padEnd(widest[index] ?? cell.length)
        return `${padded}${gaps[index] ?? '  '}`
      })
      .join(''),
  )
}

/**
 * Blocks of consecutive non-blank lines are tables when every line splits on a two-space gap into the same number of
 * columns; a block is only rebuilt when scrubbing changed the width of one of its lines, so pristine output keeps the
 * generator's own spacing.
 */
const realign = (lines: ReadonlyArray<string>, changed: ReadonlyArray<boolean>): string => {
  const output: Array<string> = []
  let index = 0
  while (index < lines.length) {
    if (isBlank(lines[index] ?? '')) {
      output.push(lines[index] ?? '')
      index += 1
      continue
    }
    let end = index
    while (end + 1 < lines.length && !isBlank(lines[end + 1] ?? '')) end += 1
    output.push(...alignBlock(lines.slice(index, end + 1), changed.slice(index, end + 1)))
    index = end + 1
  }
  return output.join('\n')
}

/** A recorded transcript with every run-dependent value replaced; the same session recorded twice is the same text. */
export const scrub = (recording: Recording): string => {
  const replaced = (recording.replace ?? []).reduce((text, [from, to]) => (from.length === 0 ? text : text.replaceAll(from, to)), recording.text)
  const homeScrubbed = recording.home === undefined || recording.home.length === 0 ? replaced : replaced.replaceAll(recording.home, '<home>')
  const placeholders = new Map<string, string>()
  const counts = new Map<string, number>()
  const scrubbed = homeScrubbed
    .replace(tempRoot, '<tmp>')
    .replace(isoTime, '<time>')
    .replace(localClock, '<clock>')
    .replace(tookMillis, 'in <took>')
    .replace(epochMillis, '<ms>')
    .replace(identityPattern, token => {
      const known = placeholders.get(token)
      if (known !== undefined) return known
      const kind = kindOf(token)
      const next = (counts.get(kind) ?? 0) + 1
      counts.set(kind, next)
      const placeholder = `<${kind}-${String(next)}>`
      placeholders.set(token, placeholder)
      return placeholder
    })
  const lines = scrubbed.split('\n')
  const original = homeScrubbed.split('\n')
  return realign(
    lines,
    lines.map((line, index) => line.length !== (original[index]?.length ?? 0)),
  )
}
