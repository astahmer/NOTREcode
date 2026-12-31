import { UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Schema } from 'effect'
import { css } from '@notrecode/design/css'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { classes, phoneTargets } from '@notrecode/web-plugin/design'
import { iconMasks } from '@notrecode/web-plugin/icons'

/**
 * The Your messages button once it has left the row above the composer (owner, 2026-12-27: "it taking a whole row kinda
 * annoys me"): the list icon and how many messages it lists, in the message box's own row after its last item, or in the
 * free margin left of the box while that margin is wide enough. It is the box's own control (`buttonClasses`, the row's 32 px
 * and a finger's 44 px), never a second look, and the name it says to a screen reader and in its tip is the whole sentence.
 *
 * A place is a box, so the same markup serves both: `display: contents` in the row, and where the pane is at least 56rem
 * wide, a box of its own out in the margin, level with the box's last row, which keeps its width and its line with the
 * messages. Out there it is one narrow column — its icon over its number — because that margin is 44 px beside a 1280 px
 * window. Narrower (a small pane, a side chat, a phone) it is the row again, by itself.
 */

const YourMessagesMessage = UiSchema.TaggedEnum({ Pressed: {} })

/** What the button asks its panel for: the Messages list opens, or closes again. */
export const YourMessagesEvents = UiSchema.TaggedEnum({ Pressed: {} })

const styles = {
  /**
   * The button's seat in the row: it takes no place of its own, so the button is the row's item. Every place but
   * `left-of-the-box` keeps that, which is also the fallback wherever the margin is too narrow.
   */
  seat: css.class({
    display: 'contents',
    '&[data-beside]': {
      // Two conditions, both about room: the pane keeps a 56rem conversation (a 44 px margin beside the box), and the box
      // is at its 768 px width — its own row measures 702 px then, 472 px while the context column is open at 1280, which is
      // no margin at all. Neither met — a dock pane, a side chat, a phone, the column open on a small screen — the row takes
      // the button back.
      '@container thread-panel (inline-size >= 56rem)': {
        '@container composer-row (inline-size >= 43rem)': {
          display: 'block',
          position: 'absolute',
          // Out in the margin, past the box's own left edge, level with its last row (the card is the box that holds it).
          insetInlineEnd: 'calc(100% + 6px)',
          bottom: '10px',
        },
      },
    },
  }),
  button: css.class({
    gap: 0.5,
    paddingInline: 0.75,
    // Out in the margin, one narrow column: the icon over its number, 32 px wide, which is what a 44 px margin holds.
    '[data-beside] > &': {
      '@container thread-panel (inline-size >= 56rem)': {
        '@container composer-row (inline-size >= 43rem)': {
          flexDirection: 'column',
          gap: 0.25,
          width: '32px',
          minWidth: '32px',
          height: 'auto',
          paddingInline: 0.25,
          paddingBlock: 0.5,
        },
      },
    },
  }),
  icon: css.class({ flex: 'none', width: '16px', height: '16px' }),
  /** Three digits have their room whether the count is 9, 99 or 332: the row after it never shifts. */
  count: css.class({ minWidth: '3ch', fontFamily: 'mono', fontSize: '2xs', fontVariantNumeric: 'tabular-nums', textAlign: 'center' }),
}

export const YourMessages = Html.component({
  name: 'YourMessages',
  props: Schema.Struct({
    id: Schema.String,
    /** How many messages of the person the thread holds: the number the list opens with. */
    count: Schema.Number,
    open: Schema.Boolean,
    /** The free margin left of the box, while it is wide enough for this button: the row otherwise. */
    beside: Schema.Boolean,
  }),
  model: Schema.Null,
  message: YourMessagesMessage,
  events: YourMessagesEvents,
}).make({
  init: () => null,
  update: { Pressed: $ => $.emit(YourMessagesEvents.Pressed()) },
  view: h => {
    const { beside, count, id, open } = h.props
    return h.span
      .class(styles.seat)
      .attr('data-beside', beside ? '' : undefined)
      .children(
        h.button
          .attr('type', 'button')
          .attr('id', id)
          .attr('data-part', 'messages-open')
          // Whatever folds it away (⋯ on a full phone row) presses this one.
          .attr('data-messages-button', '')
          .attr('aria-label', `Sent: your messages, ${String(count)}`)
          .attr('aria-haspopup', 'dialog')
          .attr('aria-expanded', String(open))
          .attr('data-tip', 'What you wrote in this thread (G then M)')
          .attr('data-tip-side', 'top')
          .class(classes(buttonClasses.ghostSm, phoneTargets, styles.button))
          .on('click', YourMessagesMessage.Pressed())
          .children(
            h.span.class(classes(iconMasks.list, styles.icon)).attr('aria-hidden', 'true'),
            h.span.class(styles.count).attr('data-messages-count', '').children(String(count)),
          ),
      )
  },
})
