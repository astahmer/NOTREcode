import type { DiffFile, DiffHunk, DiffLine } from './contracts.ts'

const hunkHeader = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/

const stripPrefix = (value: string) => (value.startsWith('a/') || value.startsWith('b/') ? value.slice(2) : value)

const quotedEscapes = new Map([
  ['\\', 0x5c],
  ['"', 0x22],
  ['a', 0x07],
  ['b', 0x08],
  ['t', 0x09],
  ['n', 0x0a],
  ['v', 0x0b],
  ['f', 0x0c],
  ['r', 0x0d],
])

/** Decodes a git C-quoted path (`"a/caf\303\251.md"`): its escapes name bytes, not characters. */
const unquote = (rest: string): string => {
  const encoder = new TextEncoder()
  const bytes: Array<number> = []
  let index = 1
  while (index < rest.length) {
    const char = rest.charAt(index)
    if (char === '"') break
    const octal = char === '\\' ? /^[0-7]{1,3}/.exec(rest.slice(index + 1)) : null
    if (octal !== null) {
      bytes.push(Number.parseInt(octal[0], 8) & 0xff)
      index += 1 + octal[0].length
      continue
    }
    const escape = char === '\\' ? quotedEscapes.get(rest.charAt(index + 1)) : undefined
    if (escape !== undefined) {
      bytes.push(escape)
      index += 2
      continue
    }
    if (char === '\\') {
      bytes.push(...encoder.encode(rest.charAt(index + 1)))
      index += 2
      continue
    }
    bytes.push(...encoder.encode(char))
    index += 1
  }
  return new TextDecoder().decode(new Uint8Array(bytes))
}

/** A `--- ` or `+++ ` path: git quotes a path with a space, and appends a tab after one it left bare. */
const markerPath = (rest: string): string | null => {
  const tab = rest.indexOf('\t')
  const raw = rest.startsWith('"') ? unquote(rest) : rest.slice(0, tab === -1 ? rest.length : tab)
  return raw === '/dev/null' ? null : stripPrefix(raw)
}

/** A path as git prints it alone: C-quoted, or bare. */
const plainPath = (raw: string): string => (raw.startsWith('"') ? unquote(raw) : raw)

/**
 * The two paths of a `diff --git` line, all a binary change says of its name. A name with spaces is found by its length:
 * the two are the same but for their one-letter prefix (a rename, where they differ, names both again on its own lines).
 */
const headerPaths = (rest: string) => {
  const middle = Math.floor(rest.length / 2)
  const [, a = '', b = ''] = /^(\S+) (\S+)$/.exec(rest) ?? ['', rest.slice(0, middle), rest.slice(middle + 1)]
  return { a: stripPrefix(plainPath(a)), b: stripPrefix(plainPath(b)) }
}

interface Draft {
  path: string
  oldPath: string | null
  status: DiffFile['status']
  binary: boolean
  hunks: Array<DiffHunk>
}

const finish = (draft: Draft): DiffFile => {
  const lines = draft.hunks.flatMap(hunk => hunk.lines)
  return {
    path: draft.path,
    oldPath: draft.status === 'renamed' ? draft.oldPath : null,
    status: draft.status,
    additions: lines.filter(line => line.kind === 'add').length,
    deletions: lines.filter(line => line.kind === 'delete').length,
    binary: draft.binary,
    hunks: draft.hunks,
  }
}

/** Parses a `--git` patch (what `jj diff --git` and `git diff` print) into files, hunks and numbered lines. */
export const parseGitPatch = (patch: string): ReadonlyArray<DiffFile> => {
  const files: Array<DiffFile> = []
  let current: Draft | undefined
  let hunk: { header: DiffHunk; lines: Array<DiffLine>; oldLine: number; newLine: number } | undefined
  const closeHunk = () => {
    if (current !== undefined && hunk !== undefined) current.hunks.push({ ...hunk.header, lines: hunk.lines })
    hunk = undefined
  }
  const closeFile = () => {
    closeHunk()
    if (current !== undefined) files.push(finish(current))
    current = undefined
  }
  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git ')) {
      closeFile()
      const { a, b } = headerPaths(line.slice('diff --git '.length))
      current = { path: b, oldPath: a, status: 'modified', binary: false, hunks: [] }
      continue
    }
    if (current === undefined) continue
    const header = hunkHeader.exec(line)
    if (header !== null) {
      closeHunk()
      const oldStart = Number(header[1])
      const newStart = Number(header[3])
      hunk = {
        header: {
          header: line,
          oldStart,
          oldLines: header[2] === undefined ? 1 : Number(header[2]),
          newStart,
          newLines: header[4] === undefined ? 1 : Number(header[4]),
          lines: [],
        },
        lines: [],
        oldLine: oldStart,
        newLine: newStart,
      }
      continue
    }
    if (hunk !== undefined) {
      if (line.startsWith('+')) hunk.lines.push({ kind: 'add', text: line.slice(1), oldLine: null, newLine: hunk.newLine++ })
      else if (line.startsWith('-')) hunk.lines.push({ kind: 'delete', text: line.slice(1), oldLine: hunk.oldLine++, newLine: null })
      else if (line.startsWith(' ')) hunk.lines.push({ kind: 'context', text: line.slice(1), oldLine: hunk.oldLine++, newLine: hunk.newLine++ })
      continue
    }
    if (line.startsWith('--- ')) {
      const path = markerPath(line.slice(4))
      if (path !== null) {
        current.oldPath = path
        current.path = path
      }
      continue
    }
    if (line.startsWith('+++ ')) {
      const path = markerPath(line.slice(4))
      if (path !== null) current.path = path
      continue
    }
    if (line.startsWith('new file mode')) current.status = 'added'
    else if (line.startsWith('deleted file mode')) current.status = 'deleted'
    else if (line.startsWith('rename from ')) {
      current.status = 'renamed'
      current.oldPath = plainPath(line.slice('rename from '.length))
    } else if (line.startsWith('rename to ')) current.path = plainPath(line.slice('rename to '.length))
    else if (line.startsWith('Binary files ')) current.binary = true
  }
  closeFile()
  return files
}

/** True when `line` on `side` is a line the diff shows (context, added or deleted), so a comment there has an anchor. */
export const anchorExists = (file: DiffFile, line: number, side: 'new' | 'old') =>
  file.hunks.some(hunk => hunk.lines.some(entry => (side === 'new' ? entry.newLine === line : entry.oldLine === line)))
