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
  row: css.class({ display: 'inline-flex', alignItems: 'center', gap: 0.5, flex: 'none', marginLeft: 'auto', phoneLayout: { display: 'none' } }),
  icon: css.class({ width: '16px', height: '16px' }),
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
            .class(buttonClasses.iconHeader)
            .attr('data-part', `notret3-toggle-${toggle.part}`)
            .attr('aria-label', toggle.label)
            .attr('title', toggle.label)
            .on('click', TogglesMessage.Pressed({ index }))
            .children(h.span.class(classes(iconMasks[toggle.icon], styles.icon)).attr('aria-hidden', 'true')),
        ),
      ),
})

export default {
  component: HeaderToggles,
  events: IslandEvents,
} satisfies IslandModule
