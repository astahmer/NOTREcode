import { Schema } from 'effect'
import { COMPLETION_LIMIT, CompletionKind, CompletionWord, completionWordAt, matchesMention } from '../../domain/writing-completion.ts'
import type { MentionSuggestion, ReferenceSuggestion, WritingCompletion } from '../../domain/writing-completion.ts'

export const WritingMode = Schema.Literals(['write', 'preview'])
export type WritingMode = typeof WritingMode.Type

const WritingCompletionAnswer = Schema.TaggedUnion({
  Mention: {
    query: Schema.String,
    candidates: Schema.Array(Schema.Struct({ login: Schema.NonEmptyString, name: Schema.NullOr(Schema.String) })),
    truncated: Schema.Boolean,
  },
  Reference: {
    query: Schema.String,
    candidates: Schema.Array(Schema.Struct({ number: Schema.Int, title: Schema.String, state: Schema.Literals(['open', 'closed', 'merged']) })),
    truncated: Schema.Boolean,
  },
})
type WritingCompletionAnswer = typeof WritingCompletionAnswer.Type

export const WritingCompletionRequest = Schema.Struct({
  id: Schema.Int,
  kind: CompletionKind,
  query: Schema.String,
})
export type WritingCompletionRequest = typeof WritingCompletionRequest.Type

const WritingCompletionStatus = Schema.Literals(['idle', 'searching', 'failed'])
type WritingCompletionStatus = typeof WritingCompletionStatus.Type

export const WritingCompletionState = Schema.Struct({
  word: CompletionWord,
  selected: Schema.Int,
  status: WritingCompletionStatus,
})
export type WritingCompletionState = typeof WritingCompletionState.Type

export const WritingFieldState = Schema.Struct({
  mode: WritingMode,
  dismissed: Schema.NullOr(Schema.String),
  completion: Schema.NullOr(WritingCompletionState),
  answers: Schema.Array(WritingCompletionAnswer),
  nextRequestId: Schema.Int,
  wait: Schema.NullOr(WritingCompletionRequest),
  inFlight: Schema.NullOr(WritingCompletionRequest),
  queued: Schema.NullOr(WritingCompletionRequest),
  hoverPointer: Schema.NullOr(Schema.Struct({ x: Schema.Finite, y: Schema.Finite })),
  composing: Schema.Boolean,
  localPeople: Schema.Array(Schema.Struct({ login: Schema.NonEmptyString, name: Schema.NullOr(Schema.String) })),
})
export type WritingFieldState = typeof WritingFieldState.Type

export const WritingState = Schema.Record(Schema.String, WritingFieldState)
export type WritingState = typeof WritingState.Type

const emptyField: WritingFieldState = {
  mode: 'write',
  dismissed: null,
  completion: null,
  answers: [],
  nextRequestId: 0,
  wait: null,
  inFlight: null,
  queued: null,
  hoverPointer: null,
  composing: false,
  localPeople: [],
}

export const noWritingState: WritingState = {}

// oxlint-disable-next-line antislop/no-export-bag -- the writing state seam: the description and review editors and their tests share modes, field state, caret and completion transitions plus completion query helpers
export const writingFieldOf = (writing: WritingState, fieldKey: string): WritingFieldState => writing[fieldKey] ?? emptyField

const isEmpty = (field: WritingFieldState): boolean =>
  field.mode === 'write' &&
  field.dismissed === null &&
  field.completion === null &&
  field.answers.length === 0 &&
  field.wait === null &&
  field.inFlight === null &&
  field.queued === null &&
  field.hoverPointer === null &&
  !field.composing &&
  field.localPeople.length === 0

const setWritingField = (writing: WritingState, fieldKey: string, next: WritingFieldState): WritingState => {
  if (isEmpty(next)) {
    if (!Object.hasOwn(writing, fieldKey)) {
      return writing
    }
    const { [fieldKey]: _gone, ...rest } = writing
    return rest
  }
  const current = writing[fieldKey]
  return current !== undefined && JSON.stringify(current) === JSON.stringify(next) ? writing : { ...writing, [fieldKey]: next }
}

export const writingModeOf = (writing: WritingState, fieldKey: string): WritingMode => writing[fieldKey]?.mode ?? 'write'

export const withWritingMode = (writing: WritingState, fieldKey: string, mode: WritingMode): WritingState => {
  const field = writingFieldOf(writing, fieldKey)
  if (field.mode === mode) {
    return writing
  }
  if (mode === 'write') {
    return setWritingField(writing, fieldKey, { ...field, mode })
  }
  return setWritingField(writing, fieldKey, {
    ...field,
    mode,
    dismissed: null,
    completion: null,
    wait: null,
    queued: null,
    hoverPointer: null,
    composing: false,
  })
}

export const withoutWritingField = (writing: WritingState, fieldKey: string): WritingState => {
  if (!Object.hasOwn(writing, fieldKey)) {
    return writing
  }
  const { [fieldKey]: _gone, ...rest } = writing
  return rest
}

export const writingAfterTexts = (
  writing: WritingState,
  before: ReadonlyArray<{ readonly fieldKey: string; readonly text: string }>,
  after: ReadonlyArray<{ readonly fieldKey: string; readonly text: string }>,
  ownTypedField: string | null = null,
): WritingState => {
  const afterTexts = new Map(after.map(entry => [entry.fieldKey, entry.text]))
  let next = writing
  for (const entry of before) {
    const text = afterTexts.get(entry.fieldKey)
    if (text === undefined || (text === '' && entry.text !== '')) {
      next = withoutWritingField(next, entry.fieldKey)
    } else if (text !== entry.text && entry.fieldKey !== ownTypedField) {
      const field = writingFieldOf(next, entry.fieldKey)
      if (
        field.completion !== null ||
        field.wait !== null ||
        field.inFlight !== null ||
        field.queued !== null ||
        field.dismissed !== null ||
        field.hoverPointer !== null ||
        field.composing
      ) {
        next = setWritingField(next, entry.fieldKey, {
          ...field,
          dismissed: null,
          completion: null,
          wait: null,
          inFlight: null,
          queued: null,
          hoverPointer: null,
          composing: false,
        })
      }
    }
  }
  return next
}

const writingOnlyOpenList = (writing: WritingState, fieldKey: string): WritingState => {
  let next = writing
  for (const [key, field] of Object.entries(writing)) {
    if (key !== fieldKey && (field.completion !== null || field.wait !== null || field.queued !== null || field.hoverPointer !== null || field.composing)) {
      next = setWritingField(next, key, { ...field, completion: null, wait: null, queued: null, hoverPointer: null, composing: false })
    }
  }
  return next
}

export const writingCompletionBlurred = (writing: WritingState, fieldKey: string): WritingState => {
  const field = writingFieldOf(writing, fieldKey)
  if (field.completion === null && field.wait === null && field.queued === null && field.hoverPointer === null && !field.composing) {
    return writing
  }
  return setWritingField(writing, fieldKey, { ...field, completion: null, wait: null, queued: null, hoverPointer: null, composing: false })
}

export const writingCompletionActivated = (writing: WritingState, fieldKey: string, index: number): WritingState => {
  const field = writingFieldOf(writing, fieldKey)
  const completion = field.completion
  if (completion === null) {
    return writing
  }
  const rows = completionRowsOf(field, completion)
  const selected = Math.max(0, Math.min(rows.length - 1, index))
  return rows.length === 0 || selected === completion.selected
    ? writing
    : setWritingField(writing, fieldKey, { ...field, completion: { ...completion, selected } })
}

export const writingCompletionPointerSeen = (writing: WritingState, fieldKey: string, x: number, y: number): WritingState => {
  const field = writingFieldOf(writing, fieldKey)
  if (field.completion === null || (field.hoverPointer?.x === x && field.hoverPointer?.y === y)) {
    return writing
  }
  return setWritingField(writing, fieldKey, { ...field, hoverPointer: { x, y } })
}

export const writingCompletionHovered = (writing: WritingState, fieldKey: string, index: number, x: number, y: number): WritingState => {
  const field = writingFieldOf(writing, fieldKey)
  const completion = field.completion
  if (completion === null) {
    return writing
  }
  if (field.hoverPointer === null) {
    return setWritingField(writing, fieldKey, { ...field, hoverPointer: { x, y } })
  }
  if (field.hoverPointer.x === x && field.hoverPointer.y === y) {
    return writing
  }
  const rows = completionRowsOf(field, completion)
  if (rows.length === 0) {
    return setWritingField(writing, fieldKey, { ...field, hoverPointer: { x, y } })
  }
  const selected = Math.max(0, Math.min(rows.length - 1, index))
  return setWritingField(writing, fieldKey, {
    ...field,
    hoverPointer: { x, y },
    completion: selected === completion.selected ? completion : { ...completion, selected },
  })
}

export type CompletionRow =
  | { readonly _tag: 'Mention'; readonly mention: MentionSuggestion }
  | { readonly _tag: 'Reference'; readonly reference: ReferenceSuggestion }

export type WritingAsk =
  | { readonly _tag: 'WaitWritingCompletion'; readonly fieldKey: string; readonly request: WritingCompletionRequest }
  | { readonly _tag: 'FindWritingCompletion'; readonly fieldKey: string; readonly request: WritingCompletionRequest }
  | { readonly _tag: 'ReadWritingCaret'; readonly fieldKey: string; readonly localPeople: ReadonlyArray<MentionSuggestion> }
  | {
      readonly _tag: 'InsertWritingCompletion'
      readonly fieldKey: string
      readonly start: number
      readonly end: number
      readonly replacement: string
      readonly expected: string
      readonly composing?: boolean
    }

export interface WritingStep {
  readonly writing: WritingState
  readonly asks: ReadonlyArray<WritingAsk>
}

const step = (writing: WritingState, ...asks: ReadonlyArray<WritingAsk>): WritingStep => ({ writing, asks })

interface ResolvedAnswer {
  readonly candidates: ReadonlyArray<MentionSuggestion | ReferenceSuggestion>
  readonly truncated: boolean
  readonly fromQuery: string
}

const resolvedAnswerOf = (field: WritingFieldState, kind: CompletionKind, query: string): ResolvedAnswer | null => {
  const exact = field.answers.find(answer => answer._tag === (kind === 'mention' ? 'Mention' : 'Reference') && answer.query === query)
  if (exact !== undefined) {
    return { candidates: exact.candidates, truncated: exact.truncated, fromQuery: query }
  }
  if (kind === 'reference') {
    return null
  }
  const complete = field.answers.find(answer => answer._tag === 'Mention' && !answer.truncated && query.startsWith(answer.query))
  if (complete === undefined || complete._tag !== 'Mention') {
    return null
  }
  return {
    candidates: complete.candidates.filter(candidate => matchesMention(candidate, query)),
    truncated: false,
    fromQuery: complete.query,
  }
}

export const completionRowsOf = (field: WritingFieldState, completion: WritingCompletionState): ReadonlyArray<CompletionRow> => {
  const { word } = completion
  if (word.kind === 'mention') {
    const local = field.localPeople.filter(candidate => matchesMention(candidate, word.queryBeforeCaret))
    const answer = resolvedAnswerOf(field, 'mention', word.queryBeforeCaret)
    const seen = new Set(local.map(candidate => candidate.login.toLowerCase()))
    const rows: Array<CompletionRow> = local.map(mention => ({ _tag: 'Mention', mention }))
    if (answer !== null) {
      for (const candidate of answer.candidates) {
        if (!('login' in candidate)) {
          continue
        }
        const login = candidate.login.toLowerCase()
        if (seen.has(login)) {
          continue
        }
        seen.add(login)
        rows.push({ _tag: 'Mention', mention: candidate })
      }
    }
    return rows.slice(0, COMPLETION_LIMIT)
  }
  const answer = resolvedAnswerOf(field, 'reference', word.queryBeforeCaret)
  const rows: Array<CompletionRow> = []
  if (answer !== null) {
    for (const candidate of answer.candidates) {
      if ('number' in candidate) {
        rows.push({ _tag: 'Reference', reference: candidate })
      }
    }
  }
  return rows.slice(0, COMPLETION_LIMIT)
}

const signatureOf = (word: CompletionWord): string => `${word.kind}:${word.start}`

const needsRequest = (field: WritingFieldState, word: CompletionWord): boolean => {
  const answer = resolvedAnswerOf(field, word.kind, word.queryBeforeCaret)
  if (answer !== null) {
    return false
  }
  if (field.inFlight !== null && field.inFlight.kind === word.kind && field.inFlight.query === word.queryBeforeCaret) {
    return false
  }
  if (word.kind === 'mention') {
    const local = field.localPeople.filter(candidate => matchesMention(candidate, word.queryBeforeCaret))
    return local.length < COMPLETION_LIMIT
  }
  return true
}

export const writingCaretMoved = (
  writing: WritingState,
  fieldKey: string,
  input: {
    readonly text: string
    readonly caret: number
    readonly people: ReadonlyArray<MentionSuggestion>
    readonly composing?: boolean
    readonly selectionEnd?: number
    readonly requestId?: number
  },
): WritingStep => {
  const field = writingFieldOf(writing, fieldKey)
  if (field.mode === 'preview') {
    return step(writing)
  }
  const composing = input.composing ?? field.composing
  if (input.selectionEnd !== undefined && input.selectionEnd !== input.caret) {
    if (field.completion === null && field.wait === null && field.queued === null && field.hoverPointer === null && composing === field.composing) {
      return step(writing)
    }
    return step(setWritingField(writing, fieldKey, { ...field, completion: null, wait: null, queued: null, hoverPointer: null, composing }))
  }
  const word = completionWordAt(input.text, input.caret)
  const signature = word === null ? null : signatureOf(word)
  if (word === null) {
    const next: WritingFieldState = { ...field, dismissed: null, completion: null, wait: null, queued: null, hoverPointer: null, composing }
    return step(setWritingField(writing, fieldKey, next))
  }
  if (
    field.completion !== null &&
    field.completion.word.kind === word.kind &&
    field.completion.word.start === word.start &&
    field.completion.word.wordEnd === word.wordEnd &&
    field.completion.word.queryBeforeCaret === word.queryBeforeCaret
  ) {
    if (samePeople(field.localPeople, input.people) && composing === field.composing) {
      return step(writing)
    }
    return step(setWritingField(writing, fieldKey, { ...field, localPeople: [...input.people], composing, hoverPointer: null }))
  }
  if (field.dismissed === signature) {
    return step(setWritingField(writing, fieldKey, { ...field, completion: null, wait: null, queued: null, hoverPointer: null, composing }))
  }
  const base: WritingFieldState = {
    ...field,
    dismissed: null,
    localPeople: [...input.people],
    wait: null,
    queued: null,
    completion: null,
    hoverPointer: null,
    composing,
  }
  const opened = writingOnlyOpenList(writing, fieldKey)
  if (needsRequest(base, word)) {
    const request = { id: input.requestId ?? base.nextRequestId + 1, kind: word.kind, query: word.queryBeforeCaret }
    const next: WritingFieldState = {
      ...base,
      nextRequestId: request.id,
      wait: request,
      completion: { word, selected: 0, status: 'searching' },
    }
    return step(setWritingField(opened, fieldKey, next), { _tag: 'WaitWritingCompletion', fieldKey, request })
  }
  const answer = resolvedAnswerOf(base, word.kind, word.queryBeforeCaret)
  const waiting = field.inFlight !== null && field.inFlight.kind === word.kind && field.inFlight.query === word.queryBeforeCaret
  const next: WritingFieldState = {
    ...base,
    completion: { word, selected: 0, status: answer !== null ? 'idle' : waiting ? 'searching' : 'idle' },
  }
  return step(setWritingField(opened, fieldKey, next))
}

export const caretAfterTextEdit = (before: string, after: string): number => {
  const shared = Math.min(before.length, after.length)
  let prefix = 0
  while (prefix < shared && before.charCodeAt(prefix) === after.charCodeAt(prefix)) {
    prefix += 1
  }
  let suffix = 0
  while (suffix < shared - prefix && before.charCodeAt(before.length - 1 - suffix) === after.charCodeAt(after.length - 1 - suffix)) {
    suffix += 1
  }
  return prefix + (after.length - prefix - suffix)
}

const samePeople = (left: ReadonlyArray<MentionSuggestion>, right: ReadonlyArray<MentionSuggestion>): boolean =>
  left.length === right.length && left.every((person, index) => person.login === right[index]?.login && person.name === right[index]?.name)

export const writingCompletionMoved = (writing: WritingState, fieldKey: string, delta: number): WritingState => {
  const field = writingFieldOf(writing, fieldKey)
  const { completion } = field
  if (completion === null) {
    return writing
  }
  const rows = completionRowsOf(field, completion)
  if (rows.length === 0) {
    return writing
  }
  const count = rows.length
  const current = ((completion.selected % count) + count) % count
  const selected = (((current + delta) % count) + count) % count
  return setWritingField(writing, fieldKey, { ...field, completion: { ...completion, selected } })
}

export const writingCompletionDismissed = (writing: WritingState, fieldKey: string): WritingState => {
  const field = writingFieldOf(writing, fieldKey)
  if (field.completion === null) {
    return writing
  }
  return setWritingField(writing, fieldKey, {
    ...field,
    completion: null,
    wait: null,
    queued: null,
    hoverPointer: null,
    dismissed: signatureOf(field.completion.word),
  })
}

const replacementOf = (row: CompletionRow): string => (row._tag === 'Mention' ? `@${row.mention.login} ` : `#${row.reference.number} `)

export const writingCompletionChosen = (writing: WritingState, fieldKey: string, index: number | null, text = ''): WritingStep => {
  const field = writingFieldOf(writing, fieldKey)
  const { completion } = field
  if (completion === null) {
    return step(writing)
  }
  const rows = completionRowsOf(field, completion)
  const wanted = index ?? completion.selected
  const row = rows[Math.max(0, Math.min(rows.length - 1, wanted))]
  if (row === undefined) {
    return step(writing)
  }
  const next: WritingFieldState = { ...field, completion: null, wait: null, queued: null, dismissed: null, hoverPointer: null, composing: false }
  return step(setWritingField(writing, fieldKey, next), {
    _tag: 'InsertWritingCompletion',
    fieldKey,
    start: completion.word.start,
    end: completion.word.wordEnd,
    replacement: replacementOf(row),
    expected: text.slice(completion.word.start, completion.word.wordEnd),
    ...(field.composing ? { composing: true } : null),
  })
}

export const writingCompletionReady = (writing: WritingState, fieldKey: string, request: WritingCompletionRequest): WritingStep => {
  const field = writingFieldOf(writing, fieldKey)
  if (field.wait === null || field.wait.id !== request.id || field.wait.kind !== request.kind || field.wait.query !== request.query) {
    return step(writing)
  }
  if (field.inFlight !== null) {
    return step(setWritingField(writing, fieldKey, { ...field, wait: null, queued: request }))
  }
  const next: WritingFieldState = { ...field, wait: null, inFlight: request, queued: null }
  return step(setWritingField(writing, fieldKey, next), { _tag: 'FindWritingCompletion', fieldKey, request })
}

export const writingCompletionAnswered = (
  writing: WritingState,
  fieldKey: string,
  request: WritingCompletionRequest,
  completion: WritingCompletion | null,
): WritingStep => {
  const field = writingFieldOf(writing, fieldKey)
  if (field.inFlight === null || field.inFlight.id !== request.id || field.inFlight.kind !== request.kind || field.inFlight.query !== request.query) {
    return step(writing)
  }
  const answer: WritingCompletionAnswer | null =
    completion === null
      ? null
      : completion._tag === 'Mention'
        ? { _tag: 'Mention', query: request.query, candidates: completion.candidates, truncated: completion.truncated }
        : { _tag: 'Reference', query: request.query, candidates: completion.candidates, truncated: completion.truncated }
  const answers =
    answer === null ? field.answers : [...field.answers.filter(existing => existing._tag !== answer._tag || existing.query !== answer.query), answer].slice(-24)
  const base: WritingFieldState = { ...field, inFlight: null, answers, hoverPointer: null }
  if (field.queued !== null && field.completion !== null) {
    const queued = field.queued
    const next: WritingFieldState = { ...base, queued: null, inFlight: queued, completion: { ...field.completion, status: 'searching' } }
    return step(setWritingField(writing, fieldKey, next), { _tag: 'FindWritingCompletion', fieldKey, request: queued })
  }
  if (field.completion === null) {
    return step(setWritingField(writing, fieldKey, base))
  }
  if (field.completion.word.kind !== request.kind || field.completion.word.queryBeforeCaret !== request.query) {
    return step(setWritingField(writing, fieldKey, base))
  }
  const status: WritingCompletionStatus = answer === null ? 'failed' : 'idle'
  const next: WritingFieldState = { ...base, completion: { ...field.completion, status } }
  return step(setWritingField(writing, fieldKey, next))
}

export const writingCompletionProbed = (writing: WritingState, fieldKey: string, localPeople: ReadonlyArray<MentionSuggestion>): WritingStep =>
  step(writing, { _tag: 'ReadWritingCaret', fieldKey, localPeople })

export const resetWritingField = (writing: WritingState, fieldKey: string): WritingState => {
  const field = writingFieldOf(writing, fieldKey)
  return setWritingField(writing, fieldKey, {
    ...field,
    dismissed: null,
    completion: null,
    wait: null,
    inFlight: null,
    queued: null,
    hoverPointer: null,
    composing: false,
    localPeople: [],
  })
}
