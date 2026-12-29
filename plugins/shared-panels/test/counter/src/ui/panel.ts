import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { HintActions } from '@notrecode/web-plugin/hint-actions'
import { panelClasses, PanelParts } from '@notrecode/web-plugin/panel'
import { openSharedPanel } from '@notrecode/web-plugin/shared-panel'
import { Effect, Schema, Stream } from 'effect'

const Message = UiSchema.TaggedEnum({
  NoThread: {},
  Counted: { loaded: Schema.Boolean, count: Schema.Int },
  Noticed: { text: Schema.String },
  Pressed: { count: Schema.Int },
})
type Message = typeof Message.Type

/** The counter of the thread this panel was opened from. Every copy of the panel in a page shares one connection to it. */
const openCounter = (thread: string) => openSharedPanel({ thread, kind: 'counter', id: 'seats' })

/** What to draw: the number, also after a press of one's own, and the one line to tell the person. */
const shown = Stream.unwrap(
  Effect.gen(function* () {
    const thread = (yield* IslandParams)['threadId'] ?? ''
    if (thread === '') return Stream.make(Message.NoThread()).pipe(Stream.map((message): Message => message))
    const panel = yield* openCounter(thread)

    return Stream.merge(
      panel.values.pipe(
        Stream.map(({ loaded, values }): Message => Message.Counted({ loaded, count: typeof values['count'] === 'number' ? values['count'] : 0 })),
      ),
      panel.notice.pipe(Stream.map((notice): Message => Message.Noticed({ text: notice?.text ?? '' }))),
    )
  }),
)

class Save extends Command.Service<Save>()('counter/Save', { args: { count: Schema.Int }, success: Schema.Void }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const panel = yield* openCounter((yield* IslandParams)['threadId'] ?? '')

      return ({ count }) => panel.set('count', count)
    }),
  )
}

const styles = {
  row: css.class({ display: 'flex', alignItems: 'center', gap: 1, '& button': { minWidth: '44px', minHeight: '44px' } }),
  count: css.class({ minWidth: '56px', textAlign: 'center', fontSize: 'xl', fontVariantNumeric: 'tabular-nums' }),
  notice: css.class({ display: 'grid', gap: 1, justifyItems: 'start', maxWidth: '72ch', color: 'fg-muted', fontSize: 'sm' }),
  line: css.class({ margin: 0, overflowWrap: 'anywhere' }),
}

const Model = Schema.Struct({ thread: Schema.Boolean, loaded: Schema.Boolean, count: Schema.Int, notice: Schema.String })

const Counter = Html.component({ name: 'Counter', model: Model, message: Message, events: IslandEvents })
  .make({
    init: $ => $.set({ thread: true, loaded: false, count: 0, notice: '' }),
    subscriptions: () => [Subscription.make('counter', shown)],
    update: {
      NoThread: $ => $.evolve({ thread: false }),
      Counted: ($, { loaded, count }) => $.evolve({ loaded, count }),
      Noticed: ($, { text }) => $.evolve({ notice: text }),
      Pressed: ($, { count }) => $.run(Save.make({ count }).pipe(Command.asNoop)),
    },
    view: (h, { thread, loaded, count, notice }) => {
      const button = (name: string, sign: string, next: number) =>
        h.button
          .attr('type', 'button')
          .attr('aria-label', name)
          .attr('disabled', !loaded || next < 0 ? '' : undefined)
          .class(buttonClasses.secondary)
          .on('click', Message.Pressed({ count: next }))
          .children(sign)

      return h.div.class(panelClasses.page).children(
        PanelParts.header(h, { title: 'Seats to book' }),
        thread
          ? h.div.class(styles.row).children(
              button('One seat less', '−', count - 1),
              h.output
                .attr('aria-label', 'Seats to book')
                .attr('aria-busy', String(!loaded))
                .class(styles.count)
                .children(loaded ? String(count) : '…'),
              button('One seat more', '+', count + 1),
            )
          : h.p.class(styles.line).children('Open this from a thread to count in it.'),
        notice !== '' &&
          h.div
            .attr('role', 'status')
            .class(styles.notice)
            .children(h.p.class(styles.line).children(...PanelParts.inlineCode(h, notice)), HintActions.buttons(h, notice)),
      )
    },
  })
  .pipe(Component.provide([Save.layer], { local: true }))

/**
 * The island module the test's `buildIslands` bundles by path; knip cannot see that build read the default export.
 * @public
 */
export default { component: Counter, events: IslandEvents } satisfies IslandModule
