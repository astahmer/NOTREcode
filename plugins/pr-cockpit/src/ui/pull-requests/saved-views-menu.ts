import { Dialog } from '@effect/ui-kit'
import type { Html } from '@effect/ui/html'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { panelClasses, PanelParts } from '@notrecode/web-plugin/panel'
import { selectFieldClasses } from '@notrecode/web-plugin/select-field'
import { css } from '@notrecode/design/css'
import { choiceListClasses } from './choice-list.ts'
import { MoveFocusWithArrows } from './move-focus-with-arrows.ts'
import { PullRequestListPanelMessage } from './pull-request-list-panel-message.ts'
import type { SavedView, SelectedView } from './saved-views.ts'
import type { SavedViewsState } from './saved-views-state.ts'

type H = Html.H<PullRequestListPanelMessage>

export const SAVED_VIEWS_BUTTON_ID = 'pull-request-saved-views-button'

const styles = {
  anchor: css.class({ position: 'relative', flex: 'none', width: '160px' }),
  trigger: css.class({ width: '100%' }),
  modified: css.class({ flex: 'none', width: '6px', height: '6px', borderRadius: 'round', backgroundColor: 'accent' }),
  place: css.class({ position: 'absolute', top: 'calc(100% + 4px)', left: 0, zIndex: 10 }),
  sheet: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.5,
    boxSizing: 'border-box',
    width: '280px',
    maxWidth: 'calc(100vw - 24px)',
    padding: 0.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    color: 'fg',
    $raw: { boxShadow: '0 8px 24px rgb(0 0 0 / 0.16)' },
    outline: 'none',
  }),
  rows: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5 }),
  title: css.class({ margin: 0, paddingBlock: 0.5, paddingInline: 1, color: 'fg-muted', fontSize: 'xs', fontWeight: 'medium' }),
  actions: css.class({ paddingTop: 0.5, borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' }),
  note: css.class({ paddingInline: 1 }),
}

const ActionRow = (h: H, label: string, message: PullRequestListPanelMessage) =>
  h.li.key(label).children(
    h.button
      .attr('type', 'button')
      .class(choiceListClasses.choice)
      .on('click', () => message)
      .children(label),
  )

const viewRowOf = (h: H, view: SavedView, selected: boolean) =>
  h.button
    .attr('type', 'button')
    .class(choiceListClasses.choice)
    .attr('aria-current', selected ? 'true' : undefined)
    .on('click', () => PullRequestListPanelMessage.PickedSavedView({ id: view.id }))
    .children(
      h.span.class(choiceListClasses.name).children(view.name),
      selected && h.span.class(`${iconMasks.check} ${choiceListClasses.picked}`).attr('aria-hidden', 'true'),
    )

const buttonLabelOf = (selected: SelectedView | null): string =>
  selected === null ? 'Saved views' : `Saved views: ${selected.view.name}${selected.modified ? ', modified' : ''}`

export const SavedViewsMenu = (h: H, options: { readonly state: SavedViewsState; readonly selected: SelectedView | null }) => {
  const { state, selected } = options
  const label = buttonLabelOf(selected)
  return Dialog(h, {
    key: 'pull-request-saved-views',
    // Drawn in place under its button, and asks to close on Escape, a press outside or focus leaving it.
    props: { open: state.menuOpen, id: 'pull-request-saved-views', modal: false, topLayer: false },
    onEmit: {
      RequestedOpen: () => PullRequestListPanelMessage.OpenedViewsMenu(),
      RequestedClose: () => PullRequestListPanelMessage.ClosedViewsMenu(),
      Settled: () => undefined,
    },
    view: kitDialog =>
      h.div
        .class(styles.anchor)
        .attr('data-pr-focus', 'views')
        .children(
          kitDialog
            .trigger(h.button.attr('id', SAVED_VIEWS_BUTTON_ID))
            .class(`${selectFieldClasses.trigger} ${styles.trigger}`)
            .attr('aria-label', label)
            .attr('data-tip', label)
            .children(
              h.span.class(selectFieldClasses.value).children(selected?.view.name ?? 'Views'),
              selected?.modified === true && h.span.class(styles.modified).attr('aria-hidden', 'true').attr('data-pr-view-modified', ''),
              h.span.class(`${iconMasks.chevronDown} ${selectFieldClasses.chevron}`).attr('aria-hidden', 'true'),
            ),
          kitDialog.portal(h.dialog)?.children(
            kitDialog.viewport(h.div.class(styles.place)).children(
              kitDialog.popup(h.div.class(styles.sheet)).children(
                h.div
                  .class(styles.rows)
                  .attr('data-pr-views-menu', '')
                  .onMount(MoveFocusWithArrows({}))
                  .children(
                    kitDialog.title(h.h2.class(styles.title)).children('Saved views'),
                    state.views.length === 0
                      ? h.p.class(`${panelClasses.note} ${styles.note}`).children('No saved view yet.')
                      : h.ul
                          .class(choiceListClasses.list)
                          .attr('aria-label', 'Saved views')
                          .children(
                            state.views.map(view => {
                              const isSelected = view.id === selected?.view.id
                              const viewRow = viewRowOf(h, view, isSelected)
                              return h.li.key(view.id).children(isSelected ? kitDialog.initialFocus(viewRow) : viewRow)
                            }),
                          ),
                    state.setAsideAs !== null &&
                      h.p
                        .class(`${panelClasses.note} ${styles.note}`)
                        .children(`The views saved earlier could not be read. They were set aside in this browser’s storage, under “${state.setAsideAs}”.`),
                    state.menuProblem !== null && PanelParts.error(h, { message: state.menuProblem }),
                    h.ul
                      .class(`${choiceListClasses.list} ${styles.actions}`)
                      .attr('aria-label', 'Change the saved views')
                      .children(
                        ActionRow(h, 'Save current view…', PullRequestListPanelMessage.ClickedSaveView()),
                        selected?.modified === true &&
                          ActionRow(h, 'Update saved view', PullRequestListPanelMessage.ClickedUpdateView({ id: selected.view.id })),
                        selected !== null && ActionRow(h, 'Rename view…', PullRequestListPanelMessage.ClickedRenameView({ id: selected.view.id })),
                        selected !== null && ActionRow(h, 'Delete view', PullRequestListPanelMessage.ClickedDeleteView({ id: selected.view.id })),
                      ),
                  ),
              ),
            ),
          ),
        ),
  })
}
