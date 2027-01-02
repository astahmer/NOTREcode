import { UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { classes } from '@notrecode/web-plugin/design'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { Schema } from 'effect'

/**
 * The thread header's toggles (t3code's `apps/web/src/components/chat/PanelLayoutControls.tsx` at `4ecc20bc`): three ghost icon
 * buttons, each a binding to a page command the shell already runs from its key and the palette. Nothing here holds
 * state: the column, the drawer and the panel say themselves whether they are open.
 */

/** One toggle: its accessible name, its glyph and the page command it runs (without the `page.` prefix). */
export const toggles = [
  { part: 'details', label: 'Toggle thread details panel', icon: 'squareMenu', command: 'context.toggle', input: {} },
  { part: 'terminal', label: 'Toggle terminal drawer', icon: 'panelBottom', command: 'layout.bottom.toggle', input: {} },
  { part: 'right', label: 'Toggle right panel', icon: 'panelRight', command: 'sidebar.collapse', input: { side: 'right' } },
] as const

export const TogglesMessage = UiSchema.TaggedEnum({
  Pressed: { index: Schema.Int },
})

const styles = {
  /** t3code's toggles sit 32 px apart (30 px squares 2 px from each other), the last one's glyph 27 px from the edge. */
  row: css.class({ display: 'inline-flex', alignItems: 'center', gap: 0.25, flex: 'none', marginLeft: 'auto', $raw: { marginRight: '-4px' } }),
  icon: css.class({ width: '16px', height: '16px' }),
  /** t3code draws these at the foreground colour, brighter than a muted header icon. */
  button: css.class({ '[data-part="notret3-header-toggles"] > &': { color: 'fg' } }),
  /** t3code's `data-pressed:bg-input/64`: the details toggle looks pressed while the details card shows. */
  pressed: css.class({
    ':root:has([data-part="context-host"][data-context-slot="column"] [data-part="notret3-details"]:not([hidden])) [data-part="notret3-header-toggles"] > &': {
      backgroundColor: 'bg-hover',
    },
  }),
  /** With the right dock open, its own header carries the terminal and panel toggles, as t3code's diff panel does. */
  docked: css.class({ ':root:has([data-wb-dock-splitter="right"]) &': { display: 'none' } }),
}

export const HeaderToggles = Html.component({
  name: 'Notret3HeaderToggles',
  model: Schema.Null,
  message: TogglesMessage,
  events: IslandEvents,
}).make({
  init: $ => $.set(null),
  update: {
    Pressed: ($, { index }) => {
      const toggle = toggles[index]
      return toggle === undefined ? $ : $.emit(IslandEvents.RunCommand({ command: toggle.command, input: toggle.input }))
    },
  },
  view: h =>
    h.span
      .class(styles.row)
      .attr('data-part', 'notret3-header-toggles')
      .children(
        ...toggles.map((toggle, index) =>
          h.button
            .attr('type', 'button')
            .class(classes(buttonClasses.iconHeader, styles.button, toggle.part === 'details' ? styles.pressed : styles.docked))
            .attr('data-part', `notret3-toggle-${toggle.part}`)
            .attr('aria-label', toggle.label)
            .attr('data-tip', toggle.label)
            .on('click', TogglesMessage.Pressed({ index }))
            .children(h.span.class(classes(iconMasks[toggle.icon], styles.icon)).attr('aria-hidden', 'true')),
        ),
      ),
})

export default {
  component: HeaderToggles,
  events: IslandEvents,
} satisfies IslandModule
