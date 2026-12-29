import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { Context, Effect, Option } from 'effect'
import type { MentionSuggestion } from '../../../src/domain/writing-completion.ts'
import { afterEach, vi } from 'vitest'
import { InsertWritingCompletion, ReadWritingCaret, WaitWritingCompletion } from '../../../src/ui/pull-request-review/writing-completion-commands.ts'
import {
  ReviewFieldRef,
  WRITING_COMPLETION_MAX_HEIGHT,
  writingCompletionPlacementOf,
  writingListScrollTopForRow,
} from '../../../src/ui/pull-request-review/writing-field.ts'

afterEach(() => {
  vi.unstubAllGlobals()
})

interface FakeTextarea {
  value: string
  selectionStart: number
  selectionEnd: number
  readonly events: Array<Event>
  focus(): void
  setSelectionRange(start: number, end: number): void
  setRangeText(replacement: string, start: number, end: number, selectionMode?: string): void
  dispatchEvent(event: Event): boolean
}

const fakeField = (value: string, selectionStart = value.length, selectionEnd = selectionStart): FakeTextarea => ({
  value,
  selectionStart,
  selectionEnd,
  events: [],
  focus() {},
  setSelectionRange(start, end) {
    this.selectionStart = start
    this.selectionEnd = end
  },
  setRangeText(replacement, start, end) {
    this.value = `${this.value.slice(0, start)}${replacement}${this.value.slice(end)}`
    this.selectionStart = start + replacement.length
    this.selectionEnd = this.selectionStart
  },
  dispatchEvent(event) {
    this.events.push(event)
    return true
  },
})

interface RefsShape {
  readonly lookup: (ref: { readonly key: string }) => Effect.Effect<Option.Option<FakeTextarea>>
}

const FakeRefs = Context.Service<RefsShape>('@effect/ui/Renderer/Refs')

const refsOf = (nodes: ReadonlyMap<string, FakeTextarea>): RefsShape => ({
  lookup: ref => Effect.succeed(Option.fromUndefinedOr(nodes.get(ref.key))),
})

interface InsertArgs {
  readonly fieldKey: string
  readonly start: number
  readonly end: number
  readonly replacement: string
  readonly expected: string
  readonly composing?: boolean
}
interface CaretArgs {
  readonly fieldKey: string
  readonly localPeople: ReadonlyArray<MentionSuggestion>
}

const runInsert = (args: InsertArgs, refs: RefsShape) =>
  InsertWritingCompletion.make(args).effect.pipe(Effect.provide(InsertWritingCompletion.layer), Effect.provideService(FakeRefs, refs))

const runReadCaret = (args: CaretArgs, refs: RefsShape) =>
  ReadWritingCaret.make(args).effect.pipe(Effect.provide(ReadWritingCaret.layer), Effect.provideService(FakeRefs, refs))

describe('writing completion commands use the field ref', () => {
  it.effect('inserts into the field named by the command, never the focused second field, and reads that field’s whole selection', () =>
    Effect.gen(function* () {
      const first = fakeField('say @gr now', 7, 7)
      const second = fakeField('second @zz', 8, 8)
      const document = {
        activeElement: second,
        execCommand: (command: string, _ui: boolean, replacement: string) => {
          if (command !== 'insertText') {
            return false
          }
          const target = document.activeElement
          const before = target.value.slice(0, target.selectionStart)
          const after = target.value.slice(target.selectionEnd)
          target.value = `${before}${replacement}${after}`
          const caret = before.length + replacement.length
          target.selectionStart = caret
          target.selectionEnd = caret
          return true
        },
      }
      second.focus = () => {
        document.activeElement = second
      }
      first.focus = () => {
        document.activeElement = first
      }
      vi.stubGlobal('document', document)
      const firstKey = ReviewFieldRef.at('comment').key
      const secondKey = ReviewFieldRef.at('summary').key
      const nodes = new Map([
        [firstKey, first],
        [secondKey, second],
      ])
      const refs = refsOf(nodes)

      const inserted = yield* runInsert({ fieldKey: 'comment', start: 4, end: 7, replacement: '@grace ', expected: '@gr' }, refs)
      expect(inserted).toMatchObject({ _tag: 'GotReviewMessage', message: { _tag: 'CompletedWritingInsertion', fieldKey: 'comment' } })
      expect(first.value).toBe('say @grace  now')
      expect(second.value).toBe('second @zz')
      expect(document.activeElement).toBe(first)

      const stale = yield* runInsert({ fieldKey: 'comment', start: 4, end: 7, replacement: '@linus ', expected: '@nope' }, refs)
      expect(stale).toMatchObject({ _tag: 'GotReviewMessage', message: { _tag: 'CompletedWritingInsertion' } })
      expect(first.value).toBe('say @grace  now')
      expect(second.value).toBe('second @zz')

      const missing = yield* runInsert({ fieldKey: 'reply:gone', start: 0, end: 1, replacement: '@x ', expected: '@' }, refs)
      expect(missing).toMatchObject({ _tag: 'GotReviewMessage', message: { _tag: 'CompletedWritingInsertion' } })
      expect(second.value).toBe('second @zz')

      const ranged = fakeField('say @gr now', 2, 5)
      const rangedNodes = new Map([[firstKey, ranged]])
      const read = yield* runReadCaret({ fieldKey: 'comment', localPeople: [] }, refsOf(rangedNodes))
      expect(read).toMatchObject({
        _tag: 'GotReviewMessage',
        message: { _tag: 'WritingCaretMoved', fieldKey: 'comment', caret: 2, selectionEnd: 5 },
      })
    }),
  )

  it.effect('replaces the composed word with a native range edit and input event instead of execCommand', () =>
    Effect.gen(function* () {
      const field = fakeField('@al', 3, 3)
      const execCommand = vi.fn(() => true)
      vi.stubGlobal('document', { activeElement: field, execCommand })
      const key = ReviewFieldRef.at('comment').key
      const refs = refsOf(new Map([[key, field]]))
      const inserted = yield* runInsert({ fieldKey: 'comment', start: 0, end: 3, replacement: '@alice ', expected: '@al', composing: true }, refs)
      expect(inserted).toMatchObject({ _tag: 'GotReviewMessage', message: { _tag: 'CompletedWritingInsertion', fieldKey: 'comment' } })
      expect(field.value).toBe('@alice ')
      expect(field.selectionStart).toBe(7)
      expect(field.selectionEnd).toBe(7)
      expect(execCommand).not.toHaveBeenCalled()
      expect(field.events).toHaveLength(1)
      expect(field.events[0]?.type).toBe('input')
    }),
  )

  it('chooses the list side once against its maximum height so results arriving do not flip it', () => {
    expect(writingCompletionPlacementOf({ fieldTop: 100, fieldBottom: 200, viewportHeight: 600 })).toEqual({
      side: 'below',
      maxHeight: WRITING_COMPLETION_MAX_HEIGHT,
    })
    expect(writingCompletionPlacementOf({ fieldTop: 500, fieldBottom: 540, viewportHeight: 600 })).toEqual({
      side: 'above',
      maxHeight: WRITING_COMPLETION_MAX_HEIGHT,
    })
    expect(writingCompletionPlacementOf({ fieldTop: 300, fieldBottom: 350, viewportHeight: 600 })).toEqual({
      side: 'above',
      maxHeight: 296,
    })
  })

  it('keeps the selected row visible by scrolling only the list', () => {
    const list = { listTop: 100, listBottom: 200, scrollTop: 30 }
    expect(writingListScrollTopForRow({ ...list, rowTop: 210, rowBottom: 240 })).toBe(70)
    expect(writingListScrollTopForRow({ ...list, rowTop: 80, rowBottom: 95 })).toBe(10)
    expect(writingListScrollTopForRow({ ...list, rowTop: 120, rowBottom: 150 })).toBe(30)
  })

  it('waits per field so a second field does not replace the first field’s wait', () => {
    const first = WaitWritingCompletion.make({
      fieldKey: 'comment',
      request: { id: 1, kind: 'mention', query: 'a' },
    })
    const second = WaitWritingCompletion.make({
      fieldKey: 'summary',
      request: { id: 2, kind: 'mention', query: 'b' },
    })
    expect(first.groupKey).toBeDefined()
    expect(second.groupKey).toBeDefined()
    expect(first.groupKey).not.toBe(second.groupKey)
  })
})
