import { assert, describe, it } from '@effect/vitest'
import { liveTimeout, openLiveSession, pairedTools, platform, type Viewport } from '@notrecode/web-plugin/testing'
import { Effect, Schema } from 'effect'

const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }

/**
 * An agent drives one of the page's typed commands and reads the frame it produced (golden rule 12; chunk 5 of
 * [ui-control](../../../packages/ui-control/README.md)): `page.<name>` is a WebMCP tool whose call runs through the
 * page's `UiController`, and the answer carries the resulting `UiSnapshot` -- place, overlays, focus, rows,
 * `composerLength` and the revision it moved to -- as data, never a scan of the DOM and never the draft.
 *
 * The frame is also how a command the current frame does not permit answers: a typed refusal that names the command and
 * what to read instead, so a driver has a next step rather than a silent no-op.
 */

const Frame = Schema.Struct({
  revision: Schema.Number,
  surface: Schema.Literal('web'),
  place: Schema.Struct({ _tag: Schema.Literal('web'), url: Schema.String, route: Schema.String }),
  overlays: Schema.Array(Schema.Struct({ id: Schema.String })),
  focus: Schema.NullOr(Schema.String),
  items: Schema.Array(Schema.Struct({ id: Schema.String, list: Schema.String, selected: Schema.optionalKey(Schema.Boolean) })),
  composerLength: Schema.Number,
})
const Answer = Schema.Struct({ frame: Frame })
type Frame = typeof Frame.Type

const frameOf = (answer: { readonly structuredContent?: unknown }): Frame => Schema.decodeUnknownSync(Answer)(answer.structuredContent).frame
const overlaysOf = (frame: Frame) => frame.overlays.map(overlay => overlay.id)

describe('webmcp: an agent drives a typed page command and reads the frame as data', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'runs a catalogue command through the page controller, answers with the frame, and refuses a command the frame forbids',
      () =>
        Effect.gen(function* () {
          const { open, pageErrors } = yield* openLiveSession(JSON.stringify([{ text: ['Noted.'] }]))
          const page = yield* open(desktop)
          // The tab pairs, and the agent reaches its tools through the pairing: `page.tools` lists them, `page.call`
          // runs one exactly as a click would.
          const { call, list } = yield* pairedTools(page, desktop)
          const names = (yield* list).map(tool => tool.name)
          for (const expected of ['page.state', 'page.palette.open', 'page.overlays.dismiss']) assert.include(names, expected)

          // The first frame before anything ran: a revision the command below must move past, and nothing open.
          const before = frameOf(yield* call('page.state'))
          assert.strictEqual(before.surface, 'web')
          assert.match(before.place.url, /^\//u, 'the place is the route a link restores, never the host that served it')
          assert.deepEqual(overlaysOf(before), [], 'nothing is open yet')
          assert.strictEqual(typeof before.composerLength, 'number', 'the frame says how much the composer holds, never the draft')

          // One command, driven the way an agent drives it. The query is the palette's own draft, never frame data.
          const opened = frameOf(yield* call('page.palette.open', { query: 'zzpalette' }))
          assert.include(overlaysOf(opened), 'palette', 'the palette the command opened is in the frame it answered with')
          assert.isAbove(opened.revision, before.revision, 'an applied command raises the frame revision')
          if (opened.focus !== null)
            assert.isTrue(
              opened.items.some(item => item.list === 'tabs' && item.id === opened.focus && item.selected === true),
              'the focused tab is a selected row of `items.tabs`',
            )
          assert.notInclude(JSON.stringify(opened), 'zzpalette', 'the palette query is a draft: the frame carries no text')

          // The read agrees with the call: `page.state` is the same frame, not a second opinion.
          const read = frameOf(yield* call('page.state'))
          assert.strictEqual(read.revision, opened.revision)
          assert.deepEqual(read.overlays, opened.overlays)
          assert.deepEqual(read.items, opened.items)

          // The next command moves it again, and the overlay is gone.
          const closed = frameOf(yield* call('page.overlays.dismiss'))
          assert.deepEqual(overlaysOf(closed), [])
          assert.isAbove(closed.revision, opened.revision)

          // What the frame does not permit is refused with the recovery, not run into a no-op.
          const refused = yield* call('page.overlays.dismiss')
          assert.isTrue(refused.isError, 'closing what is already closed is a refusal: the frame has no overlay')
          const text = refused.content.map(part => part.text).join('\n')
          assert.include(text, 'page.overlays.dismiss', 'the refusal names the command')
          assert.include(text, 'commands()', 'the refusal names what to read for what this frame permits')

          assert.deepStrictEqual(pageErrors, [], 'no page errors')
          yield* Effect.promise(() => page.close())
        }),
      liveTimeout,
    )
  })
})
