import { Match } from 'effect'
import type { PullRequestFileStatus } from './pull-request-files.ts'
import { PATCH_CHARACTERS_LIMIT } from './pull-request-files.ts'
import type { ShownDiff } from './shown-diff.ts'
import { parseUnifiedPatch } from './unified-patch.ts'

export const FILE_DIFF_RESPONSE_BYTE_LIMIT = 32 * 1024 * 1024
export const FILE_PATCH_CHARACTER_LIMIT = PATCH_CHARACTERS_LIMIT
export const DIFF_LINE_DISPLAY_CHARACTER_LIMIT = 1000
export const DIFF_LINES_PER_REVEAL = 2000

export const FileDiffUnavailableReason = [
  'too-large',
  'no-diff',
  'refused',
  'absent',
  'type-change',
  'not-text',
  'missing',
  'time',
  'failed',
  'merge-base',
  'revision',
] as const
export type FileDiffUnavailableReason = (typeof FileDiffUnavailableReason)[number]

export interface PullRequestFileDiffRequest {
  readonly shownDiff: ShownDiff
  readonly path: string
  readonly previousPath: string | null
  readonly status: PullRequestFileStatus
  readonly additions: number
  readonly deletions: number
}

export interface PullRequestFileDiffFile {
  readonly path: string
  readonly previousPath: string | null
  readonly status: PullRequestFileStatus
  readonly additions: number
  readonly deletions: number
}

export type PullRequestFileDiff =
  | { readonly _tag: 'Found'; readonly patch: string }
  | { readonly _tag: 'Unavailable'; readonly reason: FileDiffUnavailableReason }

export type FilePatchCheck = { readonly _tag: 'Ok'; readonly patch: string } | { readonly _tag: 'TooLarge' } | { readonly _tag: 'Refused' }

const decodeBytes = (bytes: ReadonlyArray<number>): string => new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(bytes))

const escapeBytesOf = (raw: string): ReadonlyArray<number> => {
  const bytes: Array<number> = []
  const chars = Array.from(raw)
  for (let index = 0; index < chars.length; index += 1) {
    const char = chars[index] ?? ''
    if (char !== '\\') {
      bytes.push(...new TextEncoder().encode(char))
      continue
    }
    const next = chars[index + 1]
    if (next === undefined) {
      bytes.push(0x5c)
      continue
    }
    if (/^[0-7]$/u.test(next)) {
      let digits = next
      let cursor = index + 1
      while (digits.length < 3) {
        const following = chars[cursor + 1]
        if (following === undefined || !/^[0-7]$/u.test(following)) {
          break
        }
        digits += following
        cursor += 1
      }
      bytes.push(Number.parseInt(digits, 8))
      index = cursor
      continue
    }
    index += 1
    switch (next) {
      case 'a':
        bytes.push(0x07)
        break
      case 'b':
        bytes.push(0x08)
        break
      case 'f':
        bytes.push(0x0c)
        break
      case 'n':
        bytes.push(0x0a)
        break
      case 'r':
        bytes.push(0x0d)
        break
      case 't':
        bytes.push(0x09)
        break
      case 'v':
        bytes.push(0x0b)
        break
      case '\\':
        bytes.push(0x5c)
        break
      case '"':
        bytes.push(0x22)
        break
      default:
        bytes.push(...new TextEncoder().encode(next))
        break
    }
  }
  return bytes
}

// oxlint-disable-next-line antislop/no-export-bag -- the file diff rules: contracts, forge readers, the detail panel and diff tests share limits, path tokens, patch counts, validation and line cutting helpers
export const gitPathToken = (raw: string): string | null => {
  const trimmed = raw.trimStart()
  if (trimmed.startsWith('"')) {
    let content = ''
    let closed = false
    for (let index = 1; index < trimmed.length; index += 1) {
      const char = trimmed[index]
      if (char === '\\') {
        content += char
        const next = trimmed[index + 1]
        if (next !== undefined) {
          content += next
          index += 1
        }
        continue
      }
      if (char === '"') {
        closed = true
        break
      }
      content += char
    }
    if (!closed) {
      return null
    }
    try {
      return decodeBytes(escapeBytesOf(content))
    } catch {
      return null
    }
  }
  const tab = trimmed.indexOf('\t')
  const token = (tab === -1 ? trimmed : trimmed.slice(0, tab)).trimEnd()
  return token === '' ? null : token
}

const pathAfterPrefix = (token: string | null, prefix: 'a/' | 'b/'): string | null => {
  if (token === null || !token.startsWith(prefix)) {
    return null
  }
  return token.slice(prefix.length)
}

const hunkStartOf = (section: string): number => {
  const match = /\n@@/u.exec(section)
  return match === null ? section.length : match.index
}

const sectionPathsOf = (section: string) => {
  const header = section.slice(0, hunkStartOf(section))
  let oldPath: string | null = null
  let newPath: string | null = null
  for (const rawLine of header.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    const renamed = /^(?:rename|copy) (?<direction>from|to) /u.exec(line)
    if (renamed !== null) {
      const token = gitPathToken(line.slice(renamed[0].length))
      if (renamed.groups?.direction === 'to') {
        newPath = token
      } else {
        oldPath = token
      }
    } else if (line.startsWith('--- ')) {
      const token = gitPathToken(line.slice(4))
      oldPath = token === '/dev/null' ? null : pathAfterPrefix(token, 'a/')
    } else if (line.startsWith('+++ ')) {
      const token = gitPathToken(line.slice(4))
      newPath = token === '/dev/null' ? null : pathAfterPrefix(token, 'b/')
    }
  }
  return { oldPath, newPath }
}

const pathsMatchFile = (paths: { readonly oldPath: string | null; readonly newPath: string | null }, path: string): boolean =>
  paths.newPath === path || (paths.newPath === null && paths.oldPath === path)

export type DiffFileSectionOutcome =
  | { readonly _tag: 'Found'; readonly section: string }
  | { readonly _tag: 'Unavailable'; readonly reason: 'absent' | 'type-change' | 'refused' }

const outcomeOfSections = (
  paths: ReadonlyArray<{ readonly oldPath: string | null; readonly newPath: string | null }>,
  sections: ReadonlyArray<string>,
): DiffFileSectionOutcome => {
  if (sections.length === 0) {
    return { _tag: 'Unavailable', reason: 'absent' }
  }
  if (sections.length === 1) {
    return { _tag: 'Found', section: sections[0] ?? '' }
  }
  const deletionAndCreation =
    sections.length === 2 &&
    paths.some(each => each.newPath === null && each.oldPath !== null) &&
    paths.some(each => each.oldPath === null && each.newPath !== null)
  return deletionAndCreation ? { _tag: 'Unavailable', reason: 'type-change' } : { _tag: 'Unavailable', reason: 'refused' }
}

const diffBytesMarker = new TextEncoder().encode('diff --git ')
const newlineBytes = [0x0a] as const

const startsWithBytes = (bytes: Uint8Array, start: number, pattern: Uint8Array): boolean => {
  if (start + pattern.length > bytes.length) {
    return false
  }
  for (let index = 0; index < pattern.length; index += 1) {
    if (bytes[start + index] !== pattern[index]) {
      return false
    }
  }
  return true
}

const sectionByteRanges = (bytes: Uint8Array): ReadonlyArray<{ readonly start: number; readonly end: number }> => {
  const starts: Array<number> = []
  for (let index = 0; index < bytes.length; index += 1) {
    if ((index === 0 || bytes[index - 1] === newlineBytes[0]) && startsWithBytes(bytes, index, diffBytesMarker)) {
      starts.push(index)
      index += diffBytesMarker.length - 1
    }
  }
  if (starts.length === 0) {
    return [{ start: 0, end: bytes.length }]
  }
  return starts.map((start, position) => ({ start, end: starts[position + 1] ?? bytes.length }))
}

const headerBytesEnd = (bytes: Uint8Array, start: number, end: number): number => {
  for (let index = start; index + 2 < end; index += 1) {
    if (bytes[index] === 0x0a && bytes[index + 1] === 0x40 && bytes[index + 2] === 0x40) {
      return index
    }
  }
  return end
}

const decodeUtf8Strict = (bytes: Uint8Array): string | null => {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return null
  }
}

export const diffFileSectionBytes = (
  bytes: Uint8Array,
  file: Pick<PullRequestFileDiffFile, 'path' | 'previousPath' | 'status'>,
): DiffFileSectionOutcome | { readonly _tag: 'Unavailable'; readonly reason: 'not-text' } => {
  const ranges = sectionByteRanges(bytes)
  const matchedPaths: Array<{ readonly oldPath: string | null; readonly newPath: string | null }> = []
  const matchedRanges: Array<{ readonly start: number; readonly end: number }> = []
  const hasMarker = startsWithBytes(bytes, 0, diffBytesMarker)
  for (const range of ranges) {
    const headerBytes = bytes.slice(range.start, headerBytesEnd(bytes, range.start, range.end))
    const header = decodeUtf8Strict(headerBytes)
    if (header === null) {
      if (!hasMarker) {
        return { _tag: 'Unavailable', reason: 'not-text' }
      }
      continue
    }
    const paths = sectionPathsOf(header)
    if (pathsMatchFile(paths, file.path)) {
      matchedPaths.push(paths)
      matchedRanges.push(range)
    }
  }
  if (matchedRanges.length === 0) {
    return { _tag: 'Unavailable', reason: 'absent' }
  }
  const structural = outcomeOfSections(
    matchedPaths,
    matchedRanges.map(() => ''),
  )
  if (structural._tag === 'Unavailable') {
    return structural
  }
  const range = matchedRanges[0]
  if (range === undefined) {
    return { _tag: 'Unavailable', reason: 'absent' }
  }
  const section = decodeUtf8Strict(bytes.slice(range.start, range.end))
  return section === null ? { _tag: 'Unavailable', reason: 'not-text' } : { _tag: 'Found', section }
}

export const countsOfPatch = (patch: string) => {
  const hunks = parseUnifiedPatch(patch)
  let additions = 0
  let deletions = 0
  for (const hunk of hunks) {
    for (const line of hunk.lines) {
      if (line.kind === 'added') {
        additions += 1
      } else if (line.kind === 'removed') {
        deletions += 1
      }
    }
  }
  return { additions, deletions, hunks: hunks.length }
}

export const validateFilePatch = (patch: string, expected: { readonly additions: number; readonly deletions: number }): FilePatchCheck => {
  if (patch.length > FILE_PATCH_CHARACTER_LIMIT) {
    return { _tag: 'TooLarge' }
  }
  const counts = countsOfPatch(patch)
  if (counts.hunks === 0 || counts.additions !== expected.additions || counts.deletions !== expected.deletions) {
    return { _tag: 'Refused' }
  }
  return { _tag: 'Ok', patch }
}

export const validateFileDiffPatch = (patch: string, file: Pick<PullRequestFileDiffFile, 'additions' | 'deletions'>): PullRequestFileDiff => {
  const checked = validateFilePatch(patch, file)
  return Match.valueTags(checked, {
    Ok: checked => ({ _tag: 'Found', patch: checked.patch }) satisfies PullRequestFileDiff,
    TooLarge: () => ({ _tag: 'Unavailable', reason: 'too-large' }) satisfies PullRequestFileDiff,
    Refused: () => ({ _tag: 'Unavailable', reason: 'refused' }) satisfies PullRequestFileDiff,
  })
}

export const groupThousands = (value: number): string => String(value).replaceAll(/\B(?=(\d{3})+(?!\d))/gu, ',')

export const cutDiffLineText = (text: string, limit: number = DIFF_LINE_DISPLAY_CHARACTER_LIMIT) => {
  if (text.length <= limit) {
    return { displayed: text, omitted: 0 }
  }
  const characters = Array.from(text)
  if (characters.length <= limit) {
    return { displayed: text, omitted: 0 }
  }
  const omitted = characters.length - limit
  return { displayed: `${characters.slice(0, limit).join('')} … ${groupThousands(omitted)} more characters`, omitted }
}

export const cutDiffLineNote = (omitted: number): string => ` … ${groupThousands(omitted)} more characters`
