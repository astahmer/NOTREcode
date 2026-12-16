import type { View } from '@effect/ui'
import type { Html } from '@effect/ui/html'
import { classes, phoneTargets } from '@notrecode/web-plugin/design'
import type { KernelClient } from '../kernel-client.ts'
import { ShellChrome, shellStyles } from './chrome.ts'
import { ShellMessage, type ShellModel } from './shell-model.ts'

/**
 * The phone's More sheet, opened from the bottom bar's More (`phone-nav.ts`): what the bar does not hold, on one
 * scrolling sheet as Slack's You tab and GitHub's Home list it. `panels` is the layout's search, open panels and the
 * rail's views (`part: 'phone-more'`), `foot` the rail foot's items as rows (`shell.rail-foot`: Notifications, theme,
 * Settings…), `projects` the rail's projects (`shell.rail-projects`), `views` the other views to open
 * (`part: 'phone-more-views'`), and `status` the status bar's items, which a phone draws here instead of a bar along
 * its bottom. The app's own rows come before the long list of views, so they never sink under it.
 */
export const sidebarView = (
  h: Html.H<ShellMessage>,
  model: ShellModel,
  parts: {
    readonly panels: View.Content<ShellMessage, KernelClient> | null
    readonly views: View.Content<ShellMessage, KernelClient> | null
    readonly foot: View.Content<ShellMessage, KernelClient>
    readonly projects: View.Content<ShellMessage, KernelClient> | null
    readonly status: View.Content<ShellMessage, KernelClient>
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
          parts.panels,
          h.div.attr('data-sheet-group', 'app').children(h.p.class(shellStyles.sheetHeading).attr('aria-hidden', 'true').children('App'), parts.foot),
          parts.projects,
          parts.views,
          parts.status,
        ),
    )
