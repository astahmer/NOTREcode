import { UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { classes } from '@notrecode/web-plugin/design'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { Schema } from 'effect'

/**
 * t3code's phone header opens its thread sidebar from a button before the crumb. On a phone this button opens the
 * NOTREt3 sidebar panel (`page.panel.open`), which a phone draws over the whole page; a wide page has the sidebar docked
 * and its own toggle at the rail's top, so the button is not drawn there.
 */

/** The panel kind the button opens: the NOTREt3 sidebar (`@notrecode/notret3-sidebar`). */
export const sidebarKind = 'notret3-sidebar.threads'

export const DrawerMessage = UiSchema.TaggedEnum({ Pressed: {} })

const styles = {
  // Only a phone draws it; on a wide page the dock's own toggle stands at the rail's top.
  host: css.class({ display: 'none', flex: 'none', phoneLayout: { display: 'inline-flex' } }),
  icon: css.class({ width: '16px', height: '16px' }),
}

export const HeaderDrawer = Html.component({
  name: 'Notret3HeaderDrawer',
  model: Schema.Null,
  message: DrawerMessage,
  events: IslandEvents,
}).make({
  init: $ => $.set(null),
  update: { Pressed: $ => $.emit(IslandEvents.RunCommand({ command: 'panel.open', input: { kind: sidebarKind } })) },
  view: h =>
    h.span
      .class(styles.host)
      .children(
        h.button
          .attr('type', 'button')
          .class(buttonClasses.iconHeader)
          .attr('data-part', 'notret3-drawer')
          .attr('aria-label', 'Toggle sidebar')
          .attr('data-tip', 'Toggle sidebar')
          .on('click', DrawerMessage.Pressed())
          .children(h.span.class(classes(iconMasks.sidebar, styles.icon)).attr('aria-hidden', 'true')),
      ),
})

export default { component: HeaderDrawer, events: IslandEvents } satisfies IslandModule
