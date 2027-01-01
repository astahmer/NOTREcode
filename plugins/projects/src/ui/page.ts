import type { Html } from '@effect/ui/html'
import { IslandEvents } from '@notrecode/web-plugin'
import { classes } from '@notrecode/web-plugin/design'
import { headerChip } from '@notrecode/web-plugin/header-chip'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { Menu } from '@notrecode/web-plugin/menu'
import { PanelParts } from '@notrecode/web-plugin/panel'
import { pageOperations, pageSlots } from '@notrecode/web-plugin/page-sources'
import { slotItems } from '@notrecode/web-plugin/slot-items'
import { tabStrip } from '@notrecode/web-plugin/tab-strip'
import { ProjectImageSheet } from '@notrecode/threads/project-image'
import { ProjectMark } from '@notrecode/threads/project-mark'
import { panelId, tabRef } from './shared.ts'
import { styles } from './styles.ts'

/**
 * One project's page (zen mockup 32, calm 40): back, its picture and name, the `⋯` menu of existing project actions
 * (Change image… and Remove image, the shared picture sheet), then the tab strip drawn from the `project.tabs` slot and
 * the selected tab's body. A tab whose plugin is off has no slot item and is simply absent; an unknown tab falls back to
 * the first. Everything a tab emits beyond the panel's own tab change bubbles up to the page (`SectionAsked`).
 */

export interface ProjectsPageInput<M> {
  readonly project: string
  readonly name: string
  readonly image: string | null
  readonly imageSource: 'set' | 'detected' | null
  readonly tab: string
  readonly actionsOpen: boolean
  readonly imageOpen: boolean
  readonly scope: string
  readonly onBack: () => M
  readonly onChooseTab: (tab: string, focus?: boolean) => M
  readonly onToggleActions: (open: boolean) => M
  readonly onPickAction: (action: string) => M
  readonly onCloseImage: () => M
  readonly onImageChosen: (path: string, image: string | null) => M
  readonly onSectionAsked: (event: IslandEvents) => M
}

const actionIds = { changeImage: 'change-image', removeImage: 'remove-image' } as const

export const projectsPageView = <M>(h: Html.H<M>, input: ProjectsPageInput<M>) => {
  const tabs = pageSlots.ordered('project.tabs', { project: input.project })
  const selected = tabs.some(item => item.id === input.tab) ? input.tab : (tabs[0]?.id ?? '')

  const canPicture = pageOperations.serves(['projects.setImage'])
  const actions = [
    ...(canPicture ? [{ value: actionIds.changeImage, label: 'Change image…' }] : []),
    ...(canPicture && input.imageSource === 'set' ? [{ value: actionIds.removeImage, label: 'Remove image' }] : []),
  ]

  const actionsMenu =
    actions.length === 0
      ? null
      : Menu(h, {
          key: 'project-actions',
          props: { open: input.actionsOpen, items: actions, side: 'bottom', align: 'end' },
          onEmit: {
            Picked: ({ value }) => input.onPickAction(value),
            Highlighted: () => undefined,
            RequestedQuery: () => undefined,
            Settled: () => undefined,
            RequestedOpen: () => input.onToggleActions(true),
            RequestedClose: () => input.onToggleActions(false),
          },
          view: menu =>
            h.span.children(
              menu
                .trigger({ element: h.button })
                .attr('type', 'button')
                .attr('data-project-actions', '')
                .attr('aria-label', 'Project actions')
                .attr('data-tip', 'More')
                .attr('data-tip-side', 'bottom')
                .class(styles.menuTrigger)
                .children(h.span.class(iconMasks.dots).attr('aria-hidden', 'true')),
              menu.positioner(h.div.class(headerChip.positioner)).children(
                menu
                  .popup(h.div.class(headerChip.popup))
                  .attr('aria-label', 'Project actions')
                  .children(
                    ...actions.map(action =>
                      menu
                        .item({ element: h.div, value: action.value })
                        .attr('data-project-action', action.value)
                        .class(headerChip.entry)
                        .children(action.label),
                    ),
                  ),
              ),
            ),
        })

  const sheet =
    input.imageOpen && canPicture
      ? ProjectImageSheet(h, {
          key: 'project-image-sheet',
          props: {
            id: panelId(input.scope, 'project-image'),
            path: input.project,
            name: input.name,
            image: input.image,
            imageSource: input.imageSource,
            open: true,
          },
          onEmit: event => (event._tag === 'Chosen' ? input.onImageChosen(event.path, event.image) : input.onCloseImage()),
        })
      : null

  const nextTab = (at: number, key: string) => {
    if (key === 'ArrowRight') return tabs[(at + 1) % tabs.length]
    if (key === 'ArrowLeft') return tabs[(at - 1 + tabs.length) % tabs.length]
    if (key === 'Home') return tabs[0]
    if (key === 'End') return tabs.at(-1)
    return undefined
  }

  const tabList =
    tabs.length === 0
      ? null
      : h.div
          .attr('role', 'tablist')
          .attr('aria-label', 'Project tabs')
          .attr('data-project-tabs', '')
          .class(classes(tabStrip.list, styles.tabsInset))
          .children(
            ...tabs.map((item, index) =>
              h.button
                .key(item.id)
                .ref(tabRef(input.scope, item.id))
                .attr('type', 'button')
                .attr('role', 'tab')
                .attr('id', panelId(input.scope, `project-tab-${item.id}`))
                .attr('aria-controls', panelId(input.scope, 'project-tabpanel'))
                .attr('data-project-tab', item.id)
                .attr('aria-selected', String(item.id === selected))
                .attr('tabindex', item.id === selected ? '0' : '-1')
                .class(tabStrip.tab)
                .on('click', input.onChooseTab(item.id))
                .on(
                  'keydown',
                  ({ key }) => {
                    const next = nextTab(index, key)
                    return next === undefined ? undefined : input.onChooseTab(next.id, true)
                  },
                  { preventDefault: true },
                )
                .children(item.title ?? item.id),
            ),
          )

  const body =
    tabs.length === 0
      ? PanelParts.empty(h, { title: 'This project has no tab.' })
      : h.div
          .attr('role', 'tabpanel')
          .attr('id', panelId(input.scope, 'project-tabpanel'))
          .attr('aria-labelledby', panelId(input.scope, `project-tab-${selected}`))
          .attr('data-project-tabpanel', selected)
          .children(
            slotItems(h, {
              slot: 'project.tabs',
              params: { project: input.project },
              key: `project-tabs:${input.project}:${selected}:${input.scope}`,
              only: selected,
              onEmit: event => {
                if (event._tag === 'ParamsChanged') {
                  const tab = event.params['tab']
                  if (typeof tab === 'string' && tab !== '') return input.onChooseTab(tab)
                }
                return input.onSectionAsked(event)
              },
            }),
          )

  return h.div
    .class(styles.column)
    .attr('data-projects-page', '')
    .children(
      h.header
        .class(styles.topBar)
        .children(
          h.button
            .attr('type', 'button')
            .attr('data-project-back', '')
            .attr('aria-label', 'Back to projects')
            .class(styles.iconButton)
            .on('click', input.onBack())
            .children(h.span.class(iconMasks.arrowLeft).attr('aria-hidden', 'true')),
          h.span.class(styles.pageMark).children(ProjectMark.draw(h, { name: input.name, icon: input.image })),
          h.span.class(styles.pageName).attr('data-project-name', input.name).attr('data-tip', input.project).children(input.name),
          ...(actionsMenu === null ? [] : [actionsMenu]),
        ),
      ...(tabList === null ? [] : [tabList]),
      h.div.class(styles.pageBody).children(body),
      ...(sheet === null ? [] : [sheet]),
    )
}
