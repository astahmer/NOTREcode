import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import type { MentionSuggestion, ReferenceSuggestion, WritingCompletion } from '../../../src/domain/writing-completion.ts'
import {
  caretAfterTextEdit,
  completionRowsOf,
  noWritingState,
  resetWritingField,
  withWritingMode,
  withoutWritingField,
  writingAfterTexts,
  writingCaretMoved,
  writingCompletionActivated,
  writingCompletionAnswered,
  writingCompletionBlurred,
  writingCompletionChosen,
  writingCompletionDismissed,
  writingCompletionHovered,
  writingCompletionMoved,
  writingCompletionPointerSeen,
  writingCompletionProbed,
  writingCompletionReady,
  writingFieldOf,
  writingModeOf,
} from '../../../src/ui/pull-request-review/writing-state.ts'
import type { WritingAsk, WritingCompletionRequest, WritingState, WritingStep } from '../../../src/ui/pull-request-review/writing-state.ts'

const key = 'comment'
const grace: MentionSuggestion = { login: 'grace', name: 'Grace Hopper' }
const ada: MentionSuggestion = { login: 'ada', name: null }
const forgeMention = (login: string, name: string | null = null): MentionSuggestion => ({ login, name })
const ref = (number: number, overrides: Partial<ReferenceSuggestion> = {}): ReferenceSuggestion => ({
  number,
  title: `Issue ${number}`,
  state: 'open',
  ...overrides,
})

const mentionAnswer = (query: string, candidates: ReadonlyArray<MentionSuggestion>, truncated = false): WritingCompletion => ({
  _tag: 'Mention',
  candidates,
  truncated,
})
const referenceAnswer = (query: string, candidates: ReadonlyArray<ReferenceSuggestion>, truncated = false): WritingCompletion => ({
  _tag: 'Reference',
  candidates,
  truncated,
})

const typed = (state: WritingState, text: string, caret = text.length, people: ReadonlyArray<MentionSuggestion> = []) =>
  writingCaretMoved(state, key, { text, caret, people })

const asksOfTag = (asks: ReadonlyArray<WritingAsk>, tag: WritingAsk['_tag']) => asks.filter(ask => ask._tag === tag)
const waitOf = (step: WritingStep): WritingCompletionRequest => {
  const wait = asksOfTag(step.asks, 'WaitWritingCompletion')[0]
  if (wait === undefined || wait._tag !== 'WaitWritingCompletion') {
    throw new Error('expected WaitWritingCompletion')
  }
  return wait.request
}
const findOf = (step: WritingStep): WritingCompletionRequest => {
  const find = asksOfTag(step.asks, 'FindWritingCompletion')[0]
  if (find === undefined || find._tag !== 'FindWritingCompletion') {
    throw new Error('expected FindWritingCompletion')
  }
  return find.request
}

const openMention = (text = '@') => {
  const first = typed(noWritingState, text, text.length, [grace])
  const wait = waitOf(first)
  const ready = writingCompletionReady(first.writing, key, wait)
  const request = findOf(ready)
  return { state: ready.writing, request }
}

const answer = (state: WritingState, request: WritingCompletionRequest, completion: WritingCompletion | null) =>
  writingCompletionAnswered(state, key, request, completion)

describe('writing completion state', () => {
  it('opens on the sign with local people at once and schedules one request after the wait', () => {
    const step = typed(noWritingState, '@', 1, [grace, ada])
    expect(waitOf(step)).toEqual({ id: 1, kind: 'mention', query: '' })
    const field = writingFieldOf(step.writing, key)
    expect(field.completion).toEqual({ word: { kind: 'mention', start: 0, wordEnd: 1, queryBeforeCaret: '' }, selected: 0, status: 'searching' })
    expect(field.answers).toEqual([])
    expect(completionRowsOf(field, field.completion!)).toEqual([
      { _tag: 'Mention', mention: grace },
      { _tag: 'Mention', mention: ada },
    ])
  })

  it('does not ask the forge when eight local people already fill the list', () => {
    const people = Array.from({ length: 8 }, (_, index) => forgeMention(`person-${index}`))
    const step = typed(noWritingState, '@person', 7, people)
    expect(step.asks).toEqual([])
    const field = writingFieldOf(step.writing, key)
    expect(field.completion?.status).toBe('idle')
    expect(completionRowsOf(field, field.completion!)).toHaveLength(8)
  })

  it('ignores stale waits, keeps at most one request in flight, and sends the queued one when the old answer returns', () => {
    const first = typed(noWritingState, '@g', 2, [])
    const firstRequest = waitOf(first)
    const second = typed(first.writing, '@gr', 3, [])
    const secondRequest = waitOf(second)
    expect(secondRequest.id).not.toBe(firstRequest.id)

    const stale = writingCompletionReady(second.writing, key, firstRequest)
    expect(stale.writing).toBe(second.writing)
    expect(stale.asks).toEqual([])

    const ready = writingCompletionReady(second.writing, key, secondRequest)
    expect(findOf(ready)).toEqual(secondRequest)

    const third = typed(ready.writing, '@gra', 4, [])
    const thirdRequest = waitOf(third)
    const queued = writingCompletionReady(third.writing, key, thirdRequest)
    expect(queued.asks).toEqual([])
    expect(writingFieldOf(queued.writing, key).queued).toEqual(thirdRequest)
    expect(writingFieldOf(queued.writing, key).inFlight).toEqual(secondRequest)

    const oldAnswer = answer(queued.writing, secondRequest, mentionAnswer('gr', [grace]))
    const sent = findOf(oldAnswer)
    expect(sent).toEqual(thirdRequest)
    const field = writingFieldOf(oldAnswer.writing, key)
    expect(field.inFlight).toEqual(thirdRequest)
    expect(field.completion?.status).toBe('searching')
    expect(field.answers).toEqual([{ _tag: 'Mention', query: 'gr', candidates: [grace], truncated: false }])

    const late = answer(oldAnswer.writing, secondRequest, mentionAnswer('gr', [ada]))
    expect(late.writing).toBe(oldAnswer.writing)
    expect(late.asks).toEqual([])
  })

  it('ignores an answer that arrived while the next word was waiting instead of changing that word’s status', () => {
    const opened = openMention('@g')
    const changed = typed(opened.state, '@gr', 3, [])
    const wait = waitOf(changed)
    expect(wait.query).toBe('gr')
    const answered = answer(changed.writing, opened.request, mentionAnswer('g', [grace]))
    const field = writingFieldOf(answered.writing, key)
    expect(field.wait).toEqual(wait)
    expect(field.inFlight).toBeNull()
    expect(field.completion?.word.queryBeforeCaret).toBe('gr')
    expect(field.completion?.status).toBe('searching')
    expect(answered.asks).toEqual([])

    const ready = writingCompletionReady(answered.writing, key, wait)
    expect(findOf(ready)).toEqual(wait)
  })

  it('narrows locally from a complete answer and asks again only for a longer query past a truncated one', () => {
    const opened = openMention('@g')
    const complete = answer(opened.state, opened.request, mentionAnswer('g', [grace, forgeMention('gina')]))
    expect(writingFieldOf(complete.writing, key).completion?.status).toBe('idle')

    const longer = typed(complete.writing, '@gr', 3, [])
    expect(longer.asks).toEqual([])
    const field = writingFieldOf(longer.writing, key)
    expect(field.completion?.status).toBe('idle')
    expect(completionRowsOf(field, field.completion!)).toEqual([{ _tag: 'Mention', mention: grace }])

    const truncated = openMention('@g')
    const truncatedAnswer = answer(truncated.state, truncated.request, mentionAnswer('g', [grace], true))
    const next = typed(truncatedAnswer.writing, '@gr', 3, [])
    expect(waitOf(next).query).toBe('gr')
  })

  it('does not narrow a reference from an empty recent answer or a numeric answer', () => {
    const colon = typed(noWritingState, '#', 1, [])
    const emptyWait = waitOf(colon)
    const emptyReady = writingCompletionReady(colon.writing, key, emptyWait)
    const request = findOf(emptyReady)
    const recent = answer(emptyReady.writing, request, referenceAnswer('', [ref(1), ref(2)]))
    const words = typed(recent.writing, '#ret', 4, [])
    expect(waitOf(words).query).toBe('ret')

    const digit = typed(noWritingState, '#1', 2, [])
    const digitWait = waitOf(digit)
    const digitReady = writingCompletionReady(digit.writing, key, digitWait)
    const digitRequest = findOf(digitReady)
    const numeric = answer(digitReady.writing, digitRequest, referenceAnswer('1', [ref(1)]))
    const longer = typed(numeric.writing, '#12', 3, [])
    expect(waitOf(longer).query).toBe('12')
  })

  it('asks the forge again for a longer reference title query instead of narrowing locally', () => {
    const first = typed(noWritingState, '#log', 4, [])
    const logReady = writingCompletionReady(first.writing, key, waitOf(first))
    const logRequest = findOf(logReady)
    const empty = answer(logReady.writing, logRequest, referenceAnswer('log', []))
    const longer = typed(empty.writing, '#login', 6, [])
    const loginWait = waitOf(longer)
    expect(loginWait).toMatchObject({ kind: 'reference', query: 'login' })
    const loginReady = writingCompletionReady(longer.writing, key, loginWait)
    const loginRequest = findOf(loginReady)
    const found = answer(loginReady.writing, loginRequest, referenceAnswer('login', [ref(42, { title: 'Login screen' })]))
    const field = writingFieldOf(found.writing, key)
    expect(completionRowsOf(field, field.completion!)).toEqual([{ _tag: 'Reference', reference: ref(42, { title: 'Login screen' }) }])
  })

  it('puts local people before forge people and shows each login once', () => {
    const first = typed(noWritingState, '@', 1, [grace, ada])
    const ready = writingCompletionReady(first.writing, key, waitOf(first))
    const request = findOf(ready)
    const answered = answer(ready.writing, request, mentionAnswer('', [forgeMention('ADA'), grace, forgeMention('linus'), forgeMention('margaret')]))
    const field = writingFieldOf(answered.writing, key)
    expect(completionRowsOf(field, field.completion!).map(row => (row._tag === 'Mention' ? row.mention.login : ''))).toEqual([
      'grace',
      'ada',
      'linus',
      'margaret',
    ])
  })

  it('shows the local rows when the forge fails, closes on an empty failure, and does not loop on the same word', () => {
    const opened = openMention('@zz')
    const failed = answer(opened.state, opened.request, null)
    const field = writingFieldOf(failed.writing, key)
    expect(field.completion?.status).toBe('failed')
    expect(completionRowsOf(field, field.completion!)).toHaveLength(0)
    const again = typed(failed.writing, '@zz', 3, [grace])
    expect(again.asks).toEqual([])
    expect(again.writing).toBe(failed.writing)

    const withLocal = openMention('@gr')
    const localFailed = answer(withLocal.state, withLocal.request, null)
    const localField = writingFieldOf(localFailed.writing, key)
    expect(localField.completion?.status).toBe('failed')
    expect(completionRowsOf(localField, localField.completion!)).toEqual([{ _tag: 'Mention', mention: grace }])
  })

  it('dismisses the list for that word until the word changes', () => {
    const opened = openMention('@gr')
    const dismissed = writingCompletionDismissed(opened.state, key)
    const field = writingFieldOf(dismissed, key)
    expect(field.completion).toBeNull()
    expect(field.dismissed).toBe('mention:0')
    const same = typed(dismissed, '@gra', 4, [])
    expect(same.asks).toEqual([])
    expect(writingFieldOf(same.writing, key).completion).toBeNull()
    const moved = typed(dismissed, 'hi @g', 5, [])
    expect(waitOf(moved).kind).toBe('mention')
    expect(writingFieldOf(moved.writing, key).completion).not.toBeNull()
  })

  it('moves the selected row around the list and inserts the selected replacement', () => {
    const opened = openMention('@')
    const answered = answer(opened.state, opened.request, mentionAnswer('', [forgeMention('linus'), forgeMention('margaret')]))
    const state = answered.writing
    expect(writingFieldOf(writingCompletionMoved(state, key, 1), key).completion?.selected).toBe(1)
    expect(writingFieldOf(writingCompletionMoved(state, key, -1), key).completion?.selected).toBe(2)
    const wrapped = writingCompletionMoved(writingCompletionMoved(state, key, -1), key, 1)
    expect(writingFieldOf(wrapped, key).completion?.selected).toBe(0)
    const last = writingCompletionMoved(writingCompletionMoved(wrapped, key, 1), key, 1)
    expect(writingFieldOf(last, key).completion?.selected).toBe(2)

    const chosen = writingCompletionChosen(state, key, null, '@')
    expect(asksOfTag(chosen.asks, 'InsertWritingCompletion')).toEqual([
      { _tag: 'InsertWritingCompletion', fieldKey: key, start: 0, end: 1, replacement: '@grace ', expected: '@' },
    ])
    expect(writingFieldOf(chosen.writing, key).completion).toBeNull()

    const second = writingCompletionChosen(state, key, 1, '@')
    expect(asksOfTag(second.asks, 'InsertWritingCompletion')).toEqual([
      { _tag: 'InsertWritingCompletion', fieldKey: key, start: 0, end: 1, replacement: '@linus ', expected: '@' },
    ])
  })

  it('inserts a reference number with its trailing space and replaces the whole word at the caret', () => {
    const text = 'say #12 now'
    const first = typed(noWritingState, text, 7, [])
    const ready = writingCompletionReady(first.writing, key, waitOf(first))
    const request = findOf(ready)
    const answered = answer(ready.writing, request, referenceAnswer('12', [ref(21, { title: 'Retry storm' })]))
    const chosen = writingCompletionChosen(answered.writing, key, null, text)
    expect(asksOfTag(chosen.asks, 'InsertWritingCompletion')).toEqual([
      { _tag: 'InsertWritingCompletion', fieldKey: key, start: 4, end: 7, replacement: '#21 ', expected: '#12' },
    ])
  })

  it('probes the caret and resets or closes the writing field without dropping answers', () => {
    const probed = writingCompletionProbed(noWritingState, key, [grace])
    expect(probed.asks).toEqual([{ _tag: 'ReadWritingCaret', fieldKey: key, localPeople: [grace] }])

    const opened = openMention('@gr')
    const answered = answer(opened.state, opened.request, mentionAnswer('gr', [grace]))
    expect(withWritingMode(answered.writing, key, 'preview')).toMatchObject({
      [key]: { mode: 'preview', completion: null, wait: null, queued: null, answers: [{ _tag: 'Mention', query: 'gr' }] },
    })
    expect(writingModeOf(withWritingMode(answered.writing, key, 'preview'), key)).toBe('preview')
    expect(withWritingMode(withWritingMode(answered.writing, key, 'preview'), key, 'write')).toMatchObject({
      [key]: { mode: 'write', answers: [{ _tag: 'Mention', query: 'gr' }] },
    })
    const reset = resetWritingField(answered.writing, key)
    expect(writingFieldOf(reset, key)).toMatchObject({ completion: null, wait: null, queued: null, dismissed: null })
    expect(writingFieldOf(reset, key).answers).toHaveLength(1)
    expect(withoutWritingField(reset, key)).toEqual({})
  })

  it('closes the list when the caret leaves the word', () => {
    const opened = openMention('@gr')
    const left = writingCaretMoved(opened.state, key, { text: '@gr ', caret: 4, people: [grace] })
    expect(left.asks).toEqual([])
    expect(writingFieldOf(left.writing, key)).toMatchObject({ completion: null, wait: null, queued: null })
  })

  it('follows the text and filters the list while an input method composes', () => {
    const opened = openMention('@g')
    const composing = writingCaretMoved(opened.state, key, { text: '@gr', caret: 3, people: [grace], composing: true })
    expect(waitOf(composing).query).toBe('gr')
    expect(writingFieldOf(composing.writing, key).completion?.word.queryBeforeCaret).toBe('gr')
    expect(writingFieldOf(composing.writing, key).completion).not.toBeNull()
    expect(writingFieldOf(composing.writing, key).composing).toBe(true)
    const chosen = writingCompletionChosen(composing.writing, key, null, '@gr')
    expect(asksOfTag(chosen.asks, 'InsertWritingCompletion')).toEqual([
      { _tag: 'InsertWritingCompletion', fieldKey: key, start: 0, end: 3, replacement: '@grace ', expected: '@gr', composing: true },
    ])
    expect(writingFieldOf(chosen.writing, key).composing).toBe(false)
  })

  it('keeps a local-only completion idle when no request is needed', () => {
    const people = Array.from({ length: 8 }, (_, index) => forgeMention(`person-${index}`))
    const local = typed(noWritingState, '@person', 7, people)
    expect(writingFieldOf(local.writing, key).completion?.status).toBe('idle')
  })

  it('closes the list on blur and when another field opens its list, dropping the waiting request', () => {
    const waiting = typed(noWritingState, '@gr', 3, [grace])
    expect(writingFieldOf(waiting.writing, key).wait).not.toBeNull()
    const blurredWaiting = writingCompletionBlurred(waiting.writing, key)
    expect(writingFieldOf(blurredWaiting, key)).toMatchObject({ completion: null, wait: null, queued: null })

    const opened = openMention('@gr')
    const blurred = writingCompletionBlurred(opened.state, key)
    expect(writingFieldOf(blurred, key)).toMatchObject({ completion: null, wait: null, queued: null })

    const second = 'summary'
    const inSecond = writingCaretMoved(blurred, second, { text: '@gr', caret: 3, people: [grace] })
    expect(writingFieldOf(inSecond.writing, second).wait).not.toBeNull()
    expect(writingFieldOf(inSecond.writing, second).completion).not.toBeNull()

    const backInFirst = writingCaretMoved(inSecond.writing, key, { text: '@gr', caret: 3, people: [grace] })
    expect(writingFieldOf(backInFirst.writing, second)).toMatchObject({ completion: null, wait: null, queued: null })
    expect(writingFieldOf(backInFirst.writing, key).completion).not.toBeNull()
  })

  it('accepts an answer only when its id, kind and query all match the request in flight', () => {
    const opened = openMention('@gr')
    const wrongId: WritingCompletionRequest = { ...opened.request, id: opened.request.id + 1 }
    const wrongKind: WritingCompletionRequest = { ...opened.request, kind: 'reference' }
    const wrongQuery: WritingCompletionRequest = { ...opened.request, query: 'g' }
    for (const wrong of [wrongId, wrongKind, wrongQuery]) {
      const missed = answer(opened.state, wrong, mentionAnswer('gr', [grace]))
      expect(missed.writing).toBe(opened.state)
      expect(missed.asks).toEqual([])
    }
    const accepted = answer(opened.state, opened.request, mentionAnswer('gr', [grace]))
    expect(writingFieldOf(accepted.writing, key).answers).toEqual([{ _tag: 'Mention', query: 'gr', candidates: [grace], truncated: false }])
  })

  it('closes the list and drops the waiting request when another window changes the text, not for own typing', () => {
    const waiting = typed(noWritingState, '@gr', 3, [grace])
    expect(writingFieldOf(waiting.writing, key).wait).not.toBeNull()
    const external = writingAfterTexts(waiting.writing, [{ fieldKey: key, text: '@gr' }], [{ fieldKey: key, text: 'hello @gr world' }])
    expect(writingFieldOf(external, key)).toMatchObject({ completion: null, wait: null, queued: null })
    const own = writingAfterTexts(waiting.writing, [{ fieldKey: key, text: '@gr' }], [{ fieldKey: key, text: '@grx' }], key)
    expect(writingFieldOf(own, key).completion).not.toBeNull()
    expect(writingFieldOf(own, key).wait).not.toBeNull()
  })

  it('closes the list when a non-empty selection replaces the caret', () => {
    const opened = openMention('@gr')
    const selected = writingCaretMoved(opened.state, key, { text: '@gr', caret: 0, selectionEnd: 3, people: [grace] })
    expect(writingFieldOf(selected.writing, key)).toMatchObject({ completion: null, wait: null, queued: null })
  })

  it('treats the first pointer position as a reference and only selects after a real move', () => {
    const first = typed(noWritingState, '@', 1, [grace, ada])
    const ready = writingCompletionReady(first.writing, key, waitOf(first))
    const request = findOf(ready)
    const reference = writingCompletionHovered(ready.writing, key, 1, 10, 20)
    expect(writingFieldOf(reference, key).completion?.selected).toBe(0)
    expect(writingFieldOf(reference, key).hoverPointer).toEqual({ x: 10, y: 20 })
    expect(writingCompletionHovered(reference, key, 0, 10, 20)).toBe(reference)
    expect(writingCompletionPointerSeen(reference, key, 10, 20)).toBe(reference)

    const moved = writingCompletionHovered(reference, key, 1, 12, 20)
    expect(writingFieldOf(moved, key).completion?.selected).toBe(1)
    expect(writingFieldOf(moved, key).hoverPointer).toEqual({ x: 12, y: 20 })
    const activated = writingCompletionActivated(moved, key, 0)
    expect(writingFieldOf(activated, key).completion?.selected).toBe(0)

    const arrived = answer(activated, request, mentionAnswer('', [forgeMention('linus')]))
    expect(writingFieldOf(arrived.writing, key).completion?.selected).toBe(0)
    expect(writingFieldOf(arrived.writing, key).hoverPointer).toBeNull()
    const afterReference = writingCompletionHovered(arrived.writing, key, 1, 10, 20)
    expect(writingFieldOf(afterReference, key).completion?.selected).toBe(0)
    expect(writingFieldOf(afterReference, key).hoverPointer).toEqual({ x: 10, y: 20 })
    const afterMove = writingCompletionHovered(afterReference, key, 1, 11, 20)
    expect(writingFieldOf(afterMove, key).completion?.selected).toBe(1)

    const pointerOnEmpty = writingCompletionPointerSeen(first.writing, key, 5, 6)
    expect(writingFieldOf(pointerOnEmpty, key).hoverPointer).toEqual({ x: 5, y: 6 })
  })
})

describe('caretAfterTextEdit', () => {
  const cases: ReadonlyArray<readonly [string, string, string, number]> = [
    ['insertion at the end', 'hello', 'hello!', 6],
    ['insertion in the middle', 'ab', 'aXb', 2],
    ['deletion in the middle', 'hello world', 'hello orld', 6],
    ['deletion at the end', 'hello', 'hell', 4],
    ['replacing a selection in the middle', 'abcd', 'aXYd', 3],
    ['undo of a middle insertion', 'aXb', 'ab', 1],
    ['unchanged text', 'same', 'same', 4],
  ]
  it('finds the caret after the browser edit when the input payload names no selection', () => {
    for (const [label, before, after, expected] of cases) {
      expect(caretAfterTextEdit(before, after), label).toBe(expected)
    }
  })
})
