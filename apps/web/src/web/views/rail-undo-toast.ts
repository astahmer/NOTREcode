import { UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Schema } from 'effect'
import { css } from '@notrecode/design/css'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { toastClasses } from '../ui/toast-classes.ts'
import { isApple } from './shortcuts-list.ts'

/**
 * The toast a view hidden from the rail leaves (dogfood 2026-12-04 #13): the rail's × sits one pixel from the icon, so a
 * mis-click hid Usage with no way back but Organize rail. The page's undo toast (`toast-classes.ts`); Undo runs
 * `page.rail.hide { hidden: false }`. The last view of a side folds that side away: the toast then says the side is
 * hidden and names the key that brings it back (VS Code's "Activity bar hidden" notice), in the keyboard's own glyphs.
 * Loaded with the first hide, never with the page.
 */
const styles = {
  key: css.class({ flex: 'none', color: 'fg-muted', fontFamily: 'mono', fontSize: 'xs', touch: { display: 'none' } }),
}

/** Ctrl+Alt+B (Ctrl+Alt+Shift+B on the right), as the keyboard prints it: ⌃⌥B on a Mac. */
const sideKey = (side: 'left' | 'right', apple: boolean) => (apple ? `⌃⌥${side === 'right' ? '⇧' : ''}B` : `Ctrl+Alt+${side === 'right' ? 'Shift+' : ''}B`)

const RailUndoMessage = UiSchema.TaggedEnum({ PressedUndo: {} })
const RailUndoEvents = UiSchema.TaggedEnum({ Undo: {} })

const RailUndoDef = Html.component({
  name: 'RailUndo',
  props: Schema.Struct({ title: Schema.String, last: Schema.NullOr(Schema.Literals(['left', 'right'])) }),
  model: Schema.Null,
  message: RailUndoMessage,
  events: RailUndoEvents,
})

export const RailUndo = RailUndoDef.make({
  init: $ => $.set(null),
  update: { PressedUndo: $ => $.emit(RailUndoEvents.Undo()) },
  view: h =>
    h.div
      .attr('id', 'rail-undo')
      .attr('role', 'status')
      .class(toastClasses.toast)
      .children(
        h.span
          .class(toastClasses.message)
          .children(h.props.last === null ? `${h.props.title} hidden from rail` : `${h.props.last === 'left' ? 'Left' : 'Right'} side hidden`),
        h.button.attr('type', 'button').attr('data-rail-undo', '').class(buttonClasses.ghostSm).on('click', RailUndoMessage.PressedUndo()).children('Undo'),
        h.props.last !== null && h.kbd.class(styles.key).attr('data-rail-undo-key', h.props.last).children(sideKey(h.props.last, isApple())),
      ),
})
