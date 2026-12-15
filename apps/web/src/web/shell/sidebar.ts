import type { View } from '@effect/ui'
import { viewer } from '@notrecode/web-plugin/viewer'
import type { Html } from '@effect/ui/html'
import { classes, phoneTargets, settingsNote, truncate } from '@notrecode/web-plugin/design'
import type { KernelClient } from '../kernel-client.ts'
import { ShellChrome, shellStyles } from './chrome.ts'
import { pageCommandId } from '@notrecode/web-plugin/palette-command'
import { ShellMessage, type ShellModel } from './shell-model.ts'
import { ShellRead } from './shell-read.ts'

/**
 * The drawer's thread list: the first eight of the same threads the Threads panel lists (`model.threadTitles`), drawn
 * as rows of their own. A second draw of the panel's own view would repeat its ids (`#thread-list`, `#new-thread`), so
 * these rows carry their own, and picking one runs `page.thread.open`, which closes the drawer and opens the thread.
 */
const drawerThreads = (h: Html.H<ShellMessage>, model: ShellModel) => {
  const active = ShellRead.currentThreadId(model)
  const threads = model.threadTitles.slice(0, 8)
  return h.div
    .attr('id', 'drawer-threads')
    .class(shellStyles.drawerThreads)
    .attr('aria-label', 'Threads')
    .children(
      ...(threads.length === 0
        ? [h.p.class(classes(settingsNote, shellStyles.drawerEmpty)).children('No thread yet.')]
        : threads.map(thread =>
            h.button
              .key(thread.threadId)
              .attr('id', `drawer-thread-${thread.threadId}`)
              .class(shellStyles.drawerThread)
              .attr('data-drawer-row', thread.threadId)
              .attr('data-active', String(thread.threadId === active))
              .attr('data-tip', thread.title)
              .attr('data-tip-when', 'cut')
              .on(
                'click',
                ShellMessage.PressedCommand({ command: { id: pageCommandId('thread.open'), input: { threadId: thread.threadId, title: thread.title } } }),
              )
              .children(h.span.class(truncate).children(thread.title)),
          )),
    )
}

/**
 * One of the drawer's section headings (Linear's and Slack's phone menus): a quiet label, and the count its rows stand
 * for when it has one.
 */
const sectionHeading = (h: Html.H<ShellMessage>, section: { readonly id: string; readonly label: string; readonly count?: number | undefined }) =>
  h.div
    .class(shellStyles.drawerSection)
    .attr('data-drawer-section', section.id)
    .attr('role', 'heading')
    .attr('aria-level', '2')
    .children(h.span.children(section.label), section.count !== undefined && h.span.class(shellStyles.drawerSectionCount).children(String(section.count)))

/**
 * The phone's app menu: a drawer from the left, since a phone draws no rail. Its head (the brand, New thread and the
 * palette) and its foot (the shell's own controls: Settings and the theme) stay put while the sections between them
 * scroll on their own: Threads, then Projects (`shell.rail-projects` as rows), then Panels (the plugins' launchers of
 * the rail foot, `shell.rail-foot`, as rows). A section nothing fills draws no heading.
 */
export const sidebarView = (
  h: Html.H<ShellMessage>,
  model: ShellModel,
  parts: {
    readonly projects: { readonly content: View.Content<ShellMessage, KernelClient>; readonly count: number } | null
    readonly panels: View.Content<ShellMessage, KernelClient> | null
    readonly foot: View.Content<ShellMessage, KernelClient>
  },
) =>
  h.aside
    .attr('id', 'sidebar')
    .class(classes(shellStyles.sidebar, phoneTargets))
    .attr('aria-label', 'Menu')
    .on('keydown', ({ key }) => (key === 'Escape' && model.sidebarOpen ? ShellMessage.ClosedSidebar() : undefined), { preventDefault: true })
    .children(
      h.div.class(shellStyles.sidebarHead).children(
        h.span.class(shellStyles.brand).children('NOTREcode'),
        ShellChrome.button(h, {
          label: 'Close menu',
          icon: 'close',
          variant: 'icon',
          onClick: ShellMessage.ClosedSidebar(),
          className: shellStyles.drawerOnly,
        }),
      ),
      h.div.class(shellStyles.menuList).children(
        // A phone user looks for threads and a new thread in the menu, not behind the top strip's Threads tab.
        !viewer.guest() &&
          ShellChrome.button(h, {
            label: 'New thread',
            icon: 'plus',
            variant: 'ghost',
            onClick: ShellMessage.PaletteRan({ action: { _tag: 'NewThread' } }),
            id: 'drawer-new-thread',
            className: shellStyles.settingsButton,
          }).attr('data-drawer-row', 'new-thread'),
        // A phone has no ⌘K and no sidebar head: the palette's way in is a menu row, as Linear's phone app keeps search in its menu.
        ShellChrome.button(h, {
          label: 'Command palette',
          icon: 'command',
          variant: 'ghost',
          onClick: ShellMessage.OpenedPalette({ from: '' }),
          id: 'drawer-palette',
          className: shellStyles.settingsButton,
        }).attr('data-drawer-row', 'palette'),
      ),
      h.div
        .class(shellStyles.drawerBody)
        .attr('data-drawer-body', '')
        .children(
          sectionHeading(h, { id: 'threads', label: 'Threads', count: model.threadTitles.length }),
          drawerThreads(h, model),
          parts.projects !== null && sectionHeading(h, { id: 'projects', label: 'Projects', count: parts.projects.count }),
          parts.projects !== null && parts.projects.content,
          parts.panels !== null && sectionHeading(h, { id: 'panels', label: 'Panels' }),
          parts.panels !== null && h.div.class(shellStyles.drawerRows).children(parts.panels),
        ),
      h.div.class(shellStyles.drawerFoot).attr('data-drawer-foot', '').children(parts.foot),
    )
