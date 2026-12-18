import type { View } from '@effect/ui'
import { css } from '@notrecode/design/css'
import type { Html } from '@effect/ui/html'
import { classes, phoneTargets } from '@notrecode/web-plugin/design'
import type { KernelClient } from '../kernel-client.ts'
import { ShellChrome, shellStyles } from './chrome.ts'
import { ShellMessage, type ShellModel } from './shell-model.ts'

type Part = View.Content<ShellMessage, KernelClient>

const styles = {
  // A plugin's part at the sheet's top (the views, the projects, the project's apps): a part whose item draws nothing
  // (views off, project scope off) takes no room.
  part: css.class({ flex: 'none', minWidth: 0, '&:not(:has(:is(button, a, input, [role])))': { display: 'none' } }),
}

/**
 * The phone's More sheet, opened from the bottom bar's More (`phone-nav.ts`): what the bar does not hold, on one
 * scrolling sheet as Slack's You tab and GitHub's Home list it. At its top the plugins' place pickers (VP11, Slack's
 * workspace switcher in its phone menu): `viewBar` the views (`shell.view-bar` drawn with `placement: 'drawer'`),
 * `projects` the rail's projects (`shell.rail-projects`) and `apps` the scoped project's apps
 * (`shell.rail-project-apps`), each absent with its plugin off. Then `panels`, the layout's search, open panels and the
 * rail's views (`part: 'phone-more'`), `foot` the rail foot's items as rows (`shell.rail-foot`: Notifications, theme,
 * Settings…), `views` the other views to open (`part: 'phone-more-views'`), and `status` the status bar's items, which a
 * phone draws here instead of a bar along its bottom. The app's own rows come before the long list of views, so they
 * never sink under it.
 */
export const sidebarView = (
  h: Html.H<ShellMessage>,
  model: ShellModel,
  parts: {
    readonly viewBar: Part | null
    readonly projects: Part | null
    readonly apps: Part | null
    readonly panels: Part | null
    readonly views: Part | null
    readonly foot: Part
    readonly status: Part
  },
) =>
  h.aside
    .attr('id', 'sidebar')
    .class(classes(shellStyles.sidebar, phoneTargets))
    .attr('role', 'dialog')
    .attr('aria-label', 'More')
    .on('keydown', ({ key }) => (key === 'Escape' && model.sidebarOpen ? ShellMessage.ClosedSidebar() : undefined), { preventDefault: true })
    .children(
      h.div.class(shellStyles.sidebarHead).children(
        h.span.class(shellStyles.brand).children('More'),
        ShellChrome.button(h, {
          label: 'Close',
          icon: 'close',
          variant: 'icon',
          onClick: ShellMessage.ClosedSidebar(),
          className: shellStyles.drawerOnly,
        }),
      ),
      h.div
        .class(shellStyles.menuList)
        .children(
          parts.viewBar !== null && h.div.class(styles.part).attr('data-drawer-part', 'views').children(parts.viewBar),
          parts.projects !== null && h.div.class(styles.part).attr('data-drawer-part', 'projects').children(parts.projects),
          parts.apps !== null && h.div.class(styles.part).attr('data-drawer-part', 'apps').children(parts.apps),
          parts.panels,
          h.div.attr('data-sheet-group', 'app').children(h.p.class(shellStyles.sheetHeading).attr('aria-hidden', 'true').children('App'), parts.foot),
          parts.views,
          parts.status,
        ),
    )
