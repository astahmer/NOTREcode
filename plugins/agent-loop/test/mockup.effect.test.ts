import { HtmlCommand } from '@effect/ui/html'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, it } from '@effect/vitest'
import type { AnswerFile } from '@notrecode/threads/contracts/answer-files'
import { fileInput, UploadAnswer } from '@notrecode/threads/web/answer-files'
import type { PageBridge } from '@notrecode/web-plugin/page-bridge'
import { SandboxedPage } from '@notrecode/web-plugin/sandboxed-page'
import { Effect } from 'effect'
import { type MockupAnswer, type MockupDecision, Mockups } from '../src/mockup-contracts.ts'
import { MockupEvents, MockupMessage, MockupSetNoDeps, SaveMockupMark, SaveMockupSoon, SendMockup, SidewaysTogether } from '../src/ui/mockup.ts'

/**
 * A mockup set without a browser: where Choose goes next, what is saved and when, and that no answer is lost when a save
 * fails or another window answered first. The page, its pins and the keyboard are `mockup.system.test.ts`.
 */

const decision = (id: string, over: Partial<MockupDecision> = {}): MockupDecision => ({
  id,
  title: `Decision ${id}`,
  task: '',
  options: [
    { id: 'one', label: 'One', description: '', page: null },
    { id: 'two', label: 'Two', description: '', page: null },
  ],
  recommended: { option: 'two', reason: 'It is calmer.' },
  mark: null,
  earlier: null,
  ...over,
})
const noFiles: ReadonlyArray<AnswerFile> = []
const props = {
  id: 'q-1',
  title: 'Which page?',
  threadId: 't-1',
  callId: null,
  page: '<p>page</p>',
  decisions: [decision('a'), decision('b')],
  comment: '',
  attachments: noFiles,
  open: true,
}
const none: MockupAnswer = { option: null, change: false, note: '', comments: [], attachments: [] }
/** The large page as the window asks for it. */
const large = (picks: Readonly<Record<string, string>>, id: string) =>
  SandboxedPage.live({
    label: 'mockup',
    html: props.page,
    state: { picks, decision: id, thumbnail: false, aim: false, pins: [], parts: false, marks: [] },
  })
const opened = (over: Partial<typeof props> = {}) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(MockupSetNoDeps, { ...props, ...over })
    const decisions = over.decisions ?? props.decisions
    // The page follows every pick, so its frame runs for as long as the window does.
    s.expectMount(large(Mockups.picks(decisions), decisions.find(each => each.mark === null)?.id ?? ''))
    if (over.open !== false) s.expectMount(fileInput({}))

    return s
  })
const saved = (name: string, answer: Partial<MockupAnswer>, at: number) => MockupMessage.Saved({ decision: name, mark: { ...none, ...answer, at } })
const marked = (id: string, option: string, at: number) => decision(id, { mark: { ...none, option, by: 'me', at } })

const choose = Locator.attr('data-mockup-choose')
const change = Locator.attr('data-mockup-change')
const send = Locator.attr('data-mockup-send')
const note = Locator.attr('data-mockup-note')
const message = Locator.attr('data-mockup-message')
const noteSaved = Locator.attr('data-mockup-note-saved')
const anywhere = Locator.attr('data-review-viewport')
const close = Locator.attr('aria-label', 'Close, and go on later')
const row = (id: string) => Locator.attr('data-mockup-decision', id)
const option = (id: string) => Locator.attr('data-mockup-option', id)
/** The words under a decision's name: its mark beside them says the same to the eye only. */
const here = (id: string): Locator.Locator => {
  const said = Locator.inside(row(id), Locator.attr('data-state'))

  return { description: `the state of ${id}`, all: root => said.all(root).filter(node => node.attrs?.['aria-hidden'] === undefined) }
}

/** Node has no screen: this one is wide. */
const onWideScreen = <A, E, R>(test: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const before = Object.getOwnPropertyDescriptor(globalThis, 'matchMedia')
      Object.defineProperty(globalThis, 'matchMedia', { configurable: true, value: () => ({ matches: true }) })

      return before
    }),
    () => test,
    before =>
      Effect.sync(() => {
        if (before === undefined) Reflect.deleteProperty(globalThis, 'matchMedia')
        else Object.defineProperty(globalThis, 'matchMedia', before)
      }),
  )

describe('a mockup set', () => {
  it.effect('a recommendation is drawn, never taken: the decision stays open until Choose, which goes to the next open one', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.expect(option('two'))
        .toHaveAttribute('aria-checked', 'true')
        .expect(here('a'))
        .toHaveText('Not chosen.')
        .click(option('one'))
        .expect(choose)
        .toHaveText('Choose A')
        .click(choose)
        .expectHas(SaveMockupMark.make({ id: 'q-1', decision: 'a', answer: { ...none, option: 'one' }, seen: null }))
        .expect(row('b'))
        .toHaveAttribute('aria-current', 'true')
        .resolve(HtmlCommand.Focus, { found: true })
        .resolve(SaveMockupMark, saved('a', { option: 'one' }, 10))
        .expect(Locator.attr('data-mockup-progress'))
        .toHaveText('1 chosen, 1 open')
    }),
  )

  it.effect('Send carries open decisions as open, after the last typed words are saved', () =>
    Effect.gen(function* () {
      const s = yield* opened({ decisions: [marked('a', 'one', 5), decision('b')] })
      s.click(change)
        .resolve(HtmlCommand.Focus, { found: true })
        .resolve(SaveMockupMark, saved('b', { option: 'two', change: true }, 10))
        .fire(note, 'input', { value: 'Quieter' })
        .click(send)
        .expectHas(SaveMockupMark.make({ id: 'q-1', decision: 'b', answer: { ...none, option: 'two', change: true, note: 'Quieter' }, seen: 10 }))
        .resolve(SaveMockupMark, saved('b', { option: 'two', change: true, note: 'Quieter' }, 11))
        .expectHas(
          SendMockup.make({
            id: 'q-1',
            threadId: 't-1',
            callId: null,
            seen: [5, 11],
            selected: 'Feedback',
            custom: '1. Decision a (a): chosen A · One\n2. Decision b (b): change it, closest is B · Two\n   Note: Quieter',
            comment: '',
            attachments: [],
            files: [],
          }),
        )
        .resolve(SaveMockupSoon, MockupMessage.SaveNow())
        .resolve(SendMockup, MockupMessage.Sent())
        .emitted(MockupEvents.Changed({ sent: true }), MockupEvents.Closed())
    }),
  )

  it.effect('Send with nothing answered says what to do and sends nothing', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.click(send)
        .expect(message)
        .toHaveText(/^Nothing is answered yet/u)
    }),
  )

  it.effect('an answer another window changed first is not written over: the person keeps theirs or the saved one', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      const refused = { decision: 'a', answer: { ...none, option: 'two' }, message: 'It was answered elsewhere.' }
      s.click(choose)
        .resolve(HtmlCommand.Focus, { found: true })
        .resolve(SaveMockupMark, MockupMessage.Refused(refused))
        .emitted(MockupEvents.Changed({ sent: false }))
        .expect(message)
        .toHaveText(/^Decision a: It was answered elsewhere/u)
        .click(Locator.attr('data-mockup-mine'))
        .expectHas(SaveMockupMark.make({ id: 'q-1', decision: 'a', answer: refused.answer, seen: null }))
        .resolve(SaveMockupMark, saved('a', { option: 'two' }, 20))
        .expect(message)
        .toBeAbsent()
    }),
  )

  it.effect('a save that fails keeps the answer on screen and offers another try', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.click(choose)
        .resolve(HtmlCommand.Focus, { found: true })
        .resolve(SaveMockupMark, MockupMessage.SaveFailed({ message: 'No connection.' }))
        .expect(here('a'))
        .toHaveText('B · Two')
        .click(Locator.attr('data-mockup-retry'))
        .resolve(SaveMockupMark, saved('a', { option: 'two' }, 30))
        .expect(message)
        .toBeAbsent()
    }),
  )

  it.effect('files go to the decision on screen or to the whole set, Send waits for them, and the agent gets each once', () =>
    Effect.gen(function* () {
      const s = yield* opened({ decisions: [marked('a', 'one', 5), decision('b')] })
      const picked = new File(['x'], 'image.png', { type: 'image/png' })
      const stored = (digit: string): AnswerFile => ({
        _tag: 'AttachmentRef',
        uri: `artifact:sha256:${digit.repeat(64)}`,
        mediaType: 'image/png',
        name: 'image.png',
        size: 1,
      })
      const landed = (digit: string) => ({
        stored: [{ file: picked, attachment: stored(digit), preview: { name: 'image.png', mediaType: 'image/png', size: 1, dataUrl: 'data:,' } }],
        failed: [],
        notice: '',
      })
      const bare = { ...none, attachments: [stored('1')] }
      s.fire(anywhere, 'drop', { files: [picked], data: {} })
        .expectHas(UploadAnswer.make({ files: [picked], threadId: 't-1' }))
        .keepPending(UploadAnswer)
        .expect(noteSaved)
        .toHaveText('Saving…')
        .click(send)
        .expect(message)
        .toHaveText('Decision b: Files are still uploading. Send when they are done.')
        .resolve(UploadAnswer, landed('1'))
        .expectHas(SaveMockupMark.make({ id: 'q-1', decision: 'b', answer: bare, seen: null }))
        .resolve(SaveMockupMark, saved('b', bare, 11))
        .expect(message)
        .toBeAbsent()
        .expect(here('b'))
        .toHaveText('Not chosen. 1 file')
        .click(row('together'))
        .resolve(HtmlCommand.Focus, { found: true })
        .fire(anywhere, 'drop', { files: [picked], data: {} })
        .resolve(UploadAnswer, landed('2'))
        .click(send)
        .expectHas(
          SendMockup.make({
            id: 'q-1',
            threadId: 't-1',
            callId: null,
            seen: [5, 11],
            selected: 'Feedback',
            custom: [
              '1. Decision a (a): chosen A · One',
              '2. Decision b (b): open, not chosen',
              '   Files: image.png (file 1)',
              'Files for the whole set: image.png (file 2)',
              'Do not build what depends on an open decision; ask it again when you need it.',
            ].join('\n'),
            comment: '',
            attachments: [stored('2')],
            files: [stored('1'), stored('2')],
          }),
        )
        .resolve(SendMockup, MockupMessage.Sent())
        .emitted(MockupEvents.Changed({ sent: true }), MockupEvents.Closed())
    }),
  )

  it.effect('closing while a file uploads says so first, and closes when asked again', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      const picked = new File(['x'], 'image.png', { type: 'image/png' })
      s.fire(anywhere, 'drop', { files: [picked], data: {} })
        .keepPending(UploadAnswer)
        .click(close)
        .expect(message)
        .toHaveText(/Close again to leave them out/u)
        .click(close)
        .emitted(MockupEvents.Closed())
        .resolve(UploadAnswer, { stored: [], failed: [], notice: '' })
    }),
  )

  it.effect('a sent set is shown with its answers and takes none', () =>
    Effect.gen(function* () {
      const s = yield* opened({ open: false, comment: 'Calm.', decisions: [marked('a', 'one', 5), marked('b', 'two', 6)] })
      s.expect(row('together'))
        .toHaveAttribute('aria-current', 'true')
        .expect(Locator.attr('data-mockup-comment-all'))
        .toHaveValue('Calm.')
        .expect(send)
        .toBeAbsent()
        .click(row('a'))
        .expect(choose)
        .toBeAbsent()
    }),
  )

  /** The window on a wide screen: its pages stand side by side, each a real one. */
  const beside = (decisions: ReadonlyArray<MockupDecision>) =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(MockupSetNoDeps, { ...props, decisions })
      s.expectMount(fileInput({}))
      /** The page of one side, as the window asks for it. */
      const side = (id: string, each: string, over: Partial<typeof PageBridge.State.Type> = {}) =>
        SandboxedPage.live({
          label: each,
          html: props.page,
          state: {
            picks: { ...Mockups.picks(decisions), [id]: each },
            decision: id,
            thumbnail: false,
            aim: false,
            pins: [],
            parts: false,
            marks: [],
            ...over,
          },
          together: 'mockup:q-1',
        })
      /** What the pages of a decision are asked to draw now. */
      const draws = (id: string, over: Partial<typeof PageBridge.State.Type> = {}) => {
        s.expectMount(SidewaysTogether({}))
        for (const each of ['one', 'two']) s.expectMount(side(id, each, over))
      }

      return { s, draws, side }
    })

  it.effect('on a wide screen every decision opens with its options side by side, also one with words on it, and one opens large', () =>
    Effect.gen(function* () {
      const noted = decision('b', { mark: { ...none, note: 'Quieter', by: 'me', at: 5 } })
      const { draws, s } = yield* beside([decision('a'), noted])
      draws('a')
      s.expect(note).toBeAbsent().click(row('b')).resolve(HtmlCommand.Focus, { found: true }).expect(note).toHaveValue('Quieter')
      draws('b')
      s.click(Locator.attr('data-mockup-large', 'one')).expect(option('one')).toHaveAttribute('aria-checked', 'true')
      s.expect(Locator.attr('data-mockup-side', 'one')).toBeAbsent().expect(note).toHaveValue('Quieter')
      s.expectMount(large({ a: 'two', b: 'one' }, 'b'))
    }).pipe(onWideScreen),
  )

  it.effect('side by side, a change is asked for on any option without leaving the others, and taken back on the same one', () =>
    Effect.gen(function* () {
      const { draws, s } = yield* beside([decision('a'), decision('b')])
      const changeTo = (id: string) => Locator.attr('data-mockup-change-to', id)
      draws('a')
      s.click(changeTo('one'))
        .resolve(HtmlCommand.Focus, { found: true })
        .expectHas(SaveMockupMark.make({ id: 'q-1', decision: 'a', answer: { ...none, option: 'one', change: true }, seen: null }))
        .resolve(SaveMockupMark, saved('a', { option: 'one', change: true }, 10))
        .expect(changeTo('one'))
        .toHaveAttribute('aria-pressed', 'true')
        .expect(note)
        .toHaveAttribute('aria-label', 'What should change in A?')
        .click(changeTo('one'))
        .resolve(SaveMockupMark, saved('a', {}, 11))
        .expect(note)
        .toBeAbsent()
      draws('a')
    }).pipe(onWideScreen),
  )

  it.effect('outlines are asked of the pages only when wanted, and mark on each page what differs', () =>
    Effect.gen(function* () {
      const { draws, s, side } = yield* beside([decision('a')])
      const parts = (row: string) => ({
        type: 'notre.page-parts' as const,
        parts: [
          { path: '0', sign: 'title', area: 0.1 },
          { path: '1', sign: row, area: 0.1 },
        ],
      })
      draws('a')
      s.click(Locator.attr('data-mockup-outlines'))
      draws('a', { parts: true })
      s.mounted(side('a', 'one', { parts: true }), parts('plain'))
        .expect(message)
        .toBeAbsent()
        .mounted(side('a', 'two', { parts: true }), parts('bold'))
        .expect(message)
        .toHaveText('Outlined: what differs from B · Two.')
      draws('a', { parts: true, marks: ['1'] })
      s.click(Locator.attr('data-mockup-outlines')).expect(message).toBeAbsent()
      draws('a')
    }).pipe(onWideScreen),
  )

  it.effect('a save that returns between two words leaves the space just typed', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.click(change)
        .resolve(HtmlCommand.Focus, { found: true })
        .resolve(SaveMockupMark, saved('a', { option: 'two', change: true }, 10))
        .fire(note, 'input', { value: 'Icons instead of ' })
        .resolve(SaveMockupSoon, MockupMessage.SaveNow())
        .resolve(SaveMockupMark, saved('a', { option: 'two', change: true, note: 'Icons instead of' }, 11))
        .expect(note)
        .toHaveValue('Icons instead of ')
    }),
  )

  it.effect('two sets on one page keep their own place and picks', () =>
    Effect.gen(function* () {
      const one = yield* opened()
      const other = yield* opened({ id: 'q-2' })
      one.click(row('b')).resolve(HtmlCommand.Focus, { found: true }).click(option('one'))
      one.expect(row('b')).toHaveAttribute('aria-current', 'true')
      other.expect(row('a')).toHaveAttribute('aria-current', 'true').expect(option('two')).toHaveAttribute('aria-checked', 'true')
    }),
  )
})
