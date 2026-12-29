// @vitest-environment happy-dom
import '../src/code-view-cm.ts'
import { Mount } from '@effect/ui'
import { BrowserHost, Html } from '@effect/ui/html'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Schema } from 'effect'
import { CodeView } from '../src/code-view.ts'

/**
 * A redraw of the same file keeps the reader's place. The Review panel draws a file from its hunks first and from its real
 * texts once they are read; `n` moves the cursor in between, and the redraw starts a new editor with the cursor at the top
 * unless the place is carried over. The host below is the real `CodeView` mount: its args change as the panel's do.
 */

const lines = Array.from({ length: 24 }, (_, index) => `line ${index + 1}`)
const changed = (index: number) => index === 1 || index === 21
const full = { base: lines.join('\n'), head: lines.map((line, index) => (changed(index) ? `${line} changed` : line)).join('\n') }
/** The file as its hunks give it: the lines near a change keep their text, the others are blank, the numbers stay. */
const near = (index: number) => Math.abs(index - 1) <= 3 || Math.abs(index - 21) <= 3
const hunks = {
  base: lines.map((line, index) => (near(index) ? line : '')).join('\n'),
  head: lines.map((line, index) => (near(index) ? (changed(index) ? `${line} changed` : line) : '')).join('\n'),
}

const Model = Schema.Struct({ path: Schema.String, texts: Schema.Literals(['hunks', 'read']), chunk: Schema.Int, line: Schema.Int })
const Message = Schema.Union([
  Schema.TaggedStruct('Next', {}),
  Schema.TaggedStruct('Read', {}),
  Schema.TaggedStruct('ReadNext', {}),
  Schema.TaggedStruct('ReadLine', {}),
  Schema.TaggedStruct('Other', {}),
  Schema.TaggedStruct('Ignored', {}),
])

const CodeHost = Html.component({ name: 'CodeViewPlaceHost', model: Model, message: Message }).make({
  init: () => ({ path: 'src/a.ts', texts: 'hunks', chunk: 0, line: 0 }),
  update: ($, message) => {
    const model = $.model
    if (message._tag === 'Next') return $.set({ ...model, chunk: model.chunk + 1 })
    if (message._tag === 'Read') return $.set({ ...model, texts: 'read' })
    if (message._tag === 'ReadNext') return $.set({ ...model, texts: 'read', chunk: model.chunk + 1 })
    // The caller asks for another line in the same change as the texts: that line is the place to show.
    if (message._tag === 'ReadLine') return $.set({ ...model, texts: 'read', line: 3 })
    if (message._tag === 'Other') return $.set({ ...model, path: 'src/other.ts', texts: 'read' })
    return $.set(model)
  },
  view: (h, model) => {
    const texts = model.texts === 'read' ? full : hunks
    return h.div.children(
      h.button.attr('id', 'next').attr('type', 'button').on('click', { _tag: 'Next' }).children('next'),
      h.button.attr('id', 'read').attr('type', 'button').on('click', { _tag: 'Read' }).children('read'),
      h.button.attr('id', 'read-next').attr('type', 'button').on('click', { _tag: 'ReadNext' }).children('read and next'),
      h.button.attr('id', 'read-line').attr('type', 'button').on('click', { _tag: 'ReadLine' }).children('read and line'),
      h.button.attr('id', 'other').attr('type', 'button').on('click', { _tag: 'Other' }).children('other'),
      h.div.key('code').onMount(
        CodeView({
          path: model.path,
          base: texts.base,
          head: texts.head,
          layout: 'unified',
          side: 'head',
          line: model.line,
          reveal: 0,
          chunk: { count: model.chunk, delta: 1 },
          search: 0,
          collapse: true,
          marks: [],
          highlightMax: 0,
          narrow: false,
        }).pipe(Mount.map(() => ({ _tag: 'Ignored' as const }))),
      ),
    )
  },
})

/**
 * Waits until `holds` is true: it checks now, then after each change in the page. No time budget: the test's own time
 * limit ends a wait that never holds, and the assertion after a wait that does hold says what the view shows.
 */
const settle = (holds: () => boolean) =>
  Effect.callback<void>(resume => {
    if (holds()) {
      resume(Effect.void)
      return
    }
    const observer = new MutationObserver(() => {
      if (holds()) {
        observer.disconnect()
        resume(Effect.void)
      }
    })
    observer.observe(document.body, { attributes: true, childList: true, subtree: true })
    return Effect.sync(() => observer.disconnect())
  })

const press = (id: string) => document.querySelector<HTMLButtonElement>(`#${id}`)?.click()
const editorNow = () => document.querySelector('.cm-editor')
/** The hunks whose header the view marks active, by index: the cursor's hunk, one at a time. */
const activeHunks = () => [...document.querySelectorAll('[data-hunk][data-active="true"]')].map(header => header.getAttribute('data-hunk'))
/** A new editor, drawn with its hunk marked active: the redraw is finished when this holds. */
const redrawn = (before: Element | null) => () => {
  const editor = editorNow()
  return editor !== null && editor !== before && editor.querySelector('[data-hunk][data-active="true"]') !== null
}

/** Draws the host and waits for its first hunk to be active. */
const mounted = Effect.gen(function* () {
  const element = yield* Effect.acquireRelease(
    Effect.sync(() => {
      const created = document.createElement('div')
      document.body.append(created)
      return created
    }),
    created => Effect.sync(() => created.remove()),
  )
  yield* BrowserHost.mountEffect(CodeHost, {}, element, { head: false })
  yield* settle(() => activeHunks().length === 1)
})

describe('the code view keeps the reader’s place on a redraw', () => {
  it.effect(
    'n keeps its hunk when the file’s full texts arrive after it',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* mounted
          assert.deepStrictEqual(activeHunks(), ['0'], 'the first hunk is active before any key')
          press('next')
          yield* settle(() => activeHunks().join() === '1')
          assert.deepStrictEqual(activeHunks(), ['1'], 'n moves to the second hunk')

          const before = editorNow()
          press('read')
          yield* settle(redrawn(before))
          assert.notStrictEqual(editorNow(), before, 'the full texts redraw the file into a new editor')
          assert.deepStrictEqual(activeHunks(), ['1'], 'the redraw keeps the second hunk active, it does not start at the first')
        }),
      ),
    10_000,
  )

  it.effect(
    'a different file starts at its first hunk',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* mounted
          press('next')
          yield* settle(() => activeHunks().join() === '1')
          assert.deepStrictEqual(activeHunks(), ['1'], 'n moves to the second hunk')

          const before = editorNow()
          press('other')
          yield* settle(redrawn(before))
          assert.notStrictEqual(editorNow(), before, 'another path is drawn into a new editor')
          assert.deepStrictEqual(activeHunks(), ['0'], 'another file starts at its first hunk, not at the place n left')
        }),
      ),
    10_000,
  )

  it.effect(
    'a key that arrives together with new texts is applied after the redraw',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* mounted
          assert.deepStrictEqual(activeHunks(), ['0'], 'the first hunk is active before any key')

          const before = editorNow()
          press('read-next')
          yield* settle(redrawn(before))
          assert.notStrictEqual(editorNow(), before, 'the full texts redraw the file into a new editor')
          assert.deepStrictEqual(activeHunks(), ['1'], 'the n that came with the texts moves to the second hunk, it is not dropped')
        }),
      ),
    10_000,
  )

  it.effect(
    'a line the caller asks for in the same change as new texts wins over the kept place',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* mounted
          press('next')
          yield* settle(() => activeHunks().join() === '1')
          assert.deepStrictEqual(activeHunks(), ['1'], 'n moves to the second hunk')

          const before = editorNow()
          press('read-line')
          yield* settle(redrawn(before))
          assert.notStrictEqual(editorNow(), before, 'the full texts redraw the file into a new editor')
          assert.deepStrictEqual(activeHunks(), ['0'], 'the line asked for (3, the first hunk) is shown, not the place n left')
        }),
      ),
    10_000,
  )
})
