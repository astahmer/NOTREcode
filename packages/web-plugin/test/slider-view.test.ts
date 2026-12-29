// @vitest-environment happy-dom
import { type View } from '@effect/ui'
import { BrowserHost, Html } from '@effect/ui/html'
import { assert, describe, it } from '@effect/vitest'
import { Schema } from 'effect'
import { Effect } from 'effect'
import { bandSlider } from '../src/slider.ts'

const Pair = Schema.Tuple([Schema.Number, Schema.NullOr(Schema.Number)])
const Message = Schema.Union([
  Schema.TaggedStruct('Moved', { values: Pair }),
  Schema.TaggedStruct('Committed', {
    write: Schema.Struct({ low: Schema.optionalKey(Schema.Number), high: Schema.optionalKey(Schema.NullOr(Schema.Number)) }),
  }),
])
type Event = typeof Message.Type
const stored = [2, 8] as const
const Host = Html.component({
  name: 'BandHost',
  model: Schema.Struct({ values: Pair, commits: Schema.Array(Schema.String) }),
  message: Message,
}).make({
  init: () => ({ values: stored, commits: [] }),
  update: ($, event: Event) =>
    event._tag === 'Moved' ? $.set({ ...$.model, values: event.values }) : $.set({ ...$.model, commits: [...$.model.commits, JSON.stringify(event.write)] }),
  view: (h, model): View.Content<Event> =>
    h.div.children(
      bandSlider<Event>(h, {
        key: 'band',
        values: model.values,
        stored,
        onMove: values => ({ _tag: 'Moved', values }),
        onCommit: write => ({ _tag: 'Committed', write }),
      }),
      h.output.children(model.commits.join(',')),
    ),
})

const waitFor = (holds: () => boolean): Effect.Effect<void> =>
  Effect.callback<void>(resume => {
    let frame = 0
    const tick = () => {
      if (holds()) {
        resume(Effect.void)
        return
      }
      frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
    return Effect.sync(() => cancelAnimationFrame(frame))
  })

const mount = Effect.gen(function* () {
  const element = yield* Effect.acquireRelease(
    Effect.sync(() => {
      const created = document.createElement('div')
      document.body.append(created)
      return created
    }),
    created => Effect.sync(() => created.remove()),
  )
  yield* BrowserHost.mountEffect(Host, {}, element, { head: false })
  const right = () => element.querySelector<HTMLInputElement>('input[aria-label="Maximum"]')
  yield* waitFor(() => !!right())
  const input = right()!
  const thumb = input.parentElement!
  const control = thumb.parentElement!
  control.getBoundingClientRect = () => new DOMRect(0, 0, 210, 44)
  thumb.getBoundingClientRect = () => new DOMRect(70, 0, 20, 44)
  const pointer = (type: string, clientX: number) =>
    thumb.dispatchEvent(new PointerEvent(type, { bubbles: true, clientX, pointerId: 1, buttons: type === 'pointerup' ? 0 : 1 }))

  return { input, pointer, commits: () => element.querySelector('output')?.textContent }
})

describe('band slider', () => {
  it.effect('one key commits only the maximum once', () =>
    Effect.gen(function* () {
      const { input, commits } = yield* mount
      input.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowRight' }))
      yield* waitFor(() => !!commits())

      assert.equal(commits(), '{"high":9}')
    }).pipe(Effect.scoped),
  )

  for (const back of [false, true]) {
    it.effect(back ? 'returning to the start leaves no fields to write' : 'draws before committing on release', () =>
      Effect.gen(function* () {
        const { input, pointer, commits } = yield* mount
        pointer('pointerdown', 80)
        pointer('pointermove', 120)
        yield* waitFor(() => input.value === '12')
        if (back) {
          pointer('pointermove', 80)
          yield* waitFor(() => input.value === '8')
        }

        assert.equal(commits(), '')
        pointer('pointerup', back ? 80 : 120)
        yield* waitFor(() => !!commits())

        assert.equal(commits(), back ? '{}' : '{"high":12}')
      }).pipe(Effect.scoped),
    )
  }
})
