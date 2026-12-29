import { Schema } from 'effect'

export const CompletionKind = Schema.Literals(['mention', 'reference'])
export type CompletionKind = typeof CompletionKind.Type

export const CompletionWord = Schema.Struct({
  kind: CompletionKind,
  start: Schema.Int,
  wordEnd: Schema.Int,
  queryBeforeCaret: Schema.String,
})
export type CompletionWord = typeof CompletionWord.Type

export const MentionSuggestion = Schema.Struct({
  login: Schema.NonEmptyString,
  name: Schema.NullOr(Schema.String),
})
export type MentionSuggestion = typeof MentionSuggestion.Type

const ReferenceState = Schema.Literals(['open', 'closed', 'merged'])
type ReferenceState = typeof ReferenceState.Type

export const ReferenceSuggestion = Schema.Struct({
  number: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  title: Schema.String,
  state: ReferenceState,
})
export type ReferenceSuggestion = typeof ReferenceSuggestion.Type

export const WritingCompletion = Schema.TaggedUnion({
  Mention: { candidates: Schema.Array(MentionSuggestion), truncated: Schema.Boolean },
  Reference: { candidates: Schema.Array(ReferenceSuggestion), truncated: Schema.Boolean },
})
export type WritingCompletion = typeof WritingCompletion.Type

export const COMPLETION_LIMIT = 8
export const COMPLETION_SEARCH_MAX_LENGTH = 100

const WORD_CHAR = /[\p{L}\p{N}_-]/u

const isWordChar = (character: string | undefined): boolean => character !== undefined && WORD_CHAR.test(character)

const fenceLineOf = (line: string): { readonly char: string; readonly length: number } | null => {
  const match = /^ {0,3}(`{3,}|~{3,})/u.exec(line)
  if (match?.[1] === undefined) {
    return null
  }
  return { char: match[1][0] ?? '`', length: match[1].length }
}

const fenceCloses = (line: string, fence: { readonly char: string; readonly length: number }): boolean => {
  const trimmed = line.trim()
  return trimmed.length >= fence.length && trimmed.replaceAll(fence.char, '').length === 0
}

const insideFencedBlock = (text: string, caret: number): boolean => {
  const lineStart = text.lastIndexOf('\n', caret - 1) + 1
  const earlier = lineStart === 0 ? [] : text.slice(0, lineStart - 1).split('\n')
  let fence: { readonly char: string; readonly length: number } | null = null
  for (const line of earlier) {
    if (fence === null) {
      fence = fenceLineOf(line)
    } else if (fenceCloses(line, fence)) {
      fence = null
    }
  }
  if (fence !== null) {
    return true
  }
  return fenceLineOf(text.slice(lineStart, caret)) !== null
}

const insideInlineCode = (text: string, caret: number): boolean => {
  const lineStart = text.lastIndexOf('\n', caret - 1) + 1
  const line = text.slice(lineStart, caret)
  let open = 0
  let index = 0
  while (index < line.length) {
    if (line[index] !== '`') {
      index += 1
      continue
    }
    let end = index + 1
    while (end < line.length && line[end] === '`') {
      end += 1
    }
    const run = end - index
    if (open === 0) {
      open = run
    } else if (run === open) {
      open = 0
    }
    index = end
  }
  return open > 0
}

const BOUNDARY_BEFORE = new Set([' ', '\t', '(', '[', '{', '<', '"', "'"])

const startsWord = (text: string, signIndex: number): boolean => {
  if (signIndex === 0) {
    return true
  }
  const before = text[signIndex - 1]
  return before === '\n' || (before !== undefined && BOUNDARY_BEFORE.has(before))
}

// oxlint-disable-next-line antislop/no-export-bag -- the writing completion domain: contracts, forge search, GitHub completion and the completion tests share completion types, triggers, reference searches and mention matching
export const completionWordAt = (text: string, caret: number): CompletionWord | null => {
  const at = Math.max(0, Math.min(text.length, caret))
  if (insideFencedBlock(text, at) || insideInlineCode(text, at)) {
    return null
  }
  let start = at
  while (start > 0 && isWordChar(text[start - 1])) {
    start -= 1
  }
  const signIndex = start - 1
  if (signIndex < 0) {
    return null
  }
  const sign = text[signIndex]
  if ((sign !== '@' && sign !== '#') || !startsWord(text, signIndex)) {
    return null
  }
  let wordEnd = at
  while (wordEnd < text.length && isWordChar(text[wordEnd])) {
    wordEnd += 1
  }
  return {
    kind: sign === '@' ? 'mention' : 'reference',
    start: signIndex,
    wordEnd,
    queryBeforeCaret: text.slice(signIndex + 1, at),
  }
}

export const withoutGitHubSearchSyntax = (search: string): string =>
  search
    .replaceAll(/[\p{Cc}"]/gu, ' ')
    .replaceAll('\\', ' ')
    .replaceAll(':', ' ')
    .replaceAll(/\s+/gu, ' ')
    .trim()

const isReferenceNumberQuery = (query: string): boolean => /^\d+$/u.test(query)

export const referenceNumberFor = (search: string): number | null => {
  const trimmed = search.trim()
  if (!isReferenceNumberQuery(trimmed)) {
    return null
  }
  const number = Number.parseInt(trimmed, 10)
  return Number.isSafeInteger(number) && number >= 1 && number <= 2_147_483_647 ? number : null
}

export const gitHubReferenceSearchQuery = (repository: string, search: string): string => {
  const safe = withoutGitHubSearchSyntax(search)
  return safe === '' ? `repo:${repository} sort:updated-desc` : `repo:${repository} in:title "${safe}"`
}

export const matchesMention = (candidate: MentionSuggestion, query: string): boolean => {
  const wanted = query.trim().toLowerCase()
  return wanted === '' || `${candidate.login} ${candidate.name ?? ''}`.toLowerCase().includes(wanted)
}

export const localMentionSuggestions = (
  author: { readonly login: string } | null,
  activity: {
    readonly comments: ReadonlyArray<{ readonly author: { readonly login: string } | null }>
    readonly reviews: ReadonlyArray<{ readonly author: { readonly login: string } | null }>
    readonly threads: ReadonlyArray<{ readonly comments: ReadonlyArray<{ readonly author: { readonly login: string } | null }> }>
  } | null,
): ReadonlyArray<MentionSuggestion> => {
  const found: Array<MentionSuggestion> = []
  const seen = new Set<string>()
  const add = (login: string | null | undefined) => {
    if (login === null || login === undefined || login === '' || seen.has(login.toLowerCase())) {
      return
    }
    seen.add(login.toLowerCase())
    found.push({ login, name: null })
  }
  add(author?.login)
  for (const comment of activity?.comments ?? []) {
    add(comment.author?.login)
  }
  for (const review of activity?.reviews ?? []) {
    add(review.author?.login)
  }
  for (const thread of activity?.threads ?? []) {
    for (const comment of thread.comments) {
      add(comment.author?.login)
    }
  }
  return found
}
