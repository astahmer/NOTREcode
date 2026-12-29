import { Dialog } from '@effect/ui-kit'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { activeConversationFilterCount, conversationFilterItems, conversationOrderLabel } from './conversation-choice.ts'
import type { ConversationFilterKey, ConversationOrder } from './conversation-choice.ts'
import { ConversationMessage } from './conversation-message.ts'
import type { ConversationState } from './conversation-state.ts'
import { css } from '@notrecode/design/css'
import { gotConversationMessage } from '../pull-request-detail/pull-request-detail-panel-message.ts'
import { choiceListClasses } from '../pull-requests/choice-list.ts'
import { MoveFocusWithArrows } from '../pull-requests/move-focus-with-arrows.ts'
import type { ReviewH } from '../pull-request-review/review-context.ts'

export const CONVERSATION_FILTER_MENU_ID = 'pull-request-conversation-filter'
export const CONVERSATION_FILTER_BUTTON_ID = 'pull-request-conversation-filter-button'

const filterMenuFocus = MoveFocusWithArrows({})

const styles = {
  toolbar: css.class({
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    flexWrap: 'nowrap',
    gap: 0.75,
    minWidth: 0,
    phone: { height: '44px', minHeight: '44px' },
  }),
  anchor: css.class({ position: 'relative', flex: 'none', minWidth: 0 }),
  orderButton: css.class({ flex: 'none' }),
  place: css.class({ position: 'absolute', top: 'calc(100% + 4px)', left: 0, zIndex: 10 }),
  sheet: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.25,
    boxSizing: 'border-box',
    width: '200px',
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
  item: css.class({ justifyContent: 'flex-start' }),
  checkBox: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flex: 'none',
    width: '16px',
    height: '16px',
    boxSizing: 'border-box',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    borderRadius: 'sm',
    backgroundColor: 'bg',
    color: 'accent-ink',
    '&[data-pr-filter-checked]': { borderColor: 'accent', backgroundColor: 'accent-subtle' },
  }),
}

const FilterItem = (h: ReviewH, options: { readonly filter: ConversationFilterKey; readonly label: string; readonly checked: boolean }) =>
  h.button
    .key(options.filter)
    .attr('type', 'button')
    .attr('role', 'menuitemcheckbox')
    .attr('aria-checked', String(options.checked))
    .attr('data-pr-conversation-filter-item', options.filter)
    .class(`${choiceListClasses.choice} ${styles.item}`)
    .on('click', gotConversationMessage(ConversationMessage.ToggledConversationFilter({ filter: options.filter, checked: !options.checked })))
    .children(
      h.span
        .class(styles.checkBox)
        .attr('data-pr-filter-checked', options.checked ? '' : undefined)
        .attr('aria-hidden', 'true')
        .children(options.checked && h.span.class(iconMasks.check).attr('aria-hidden', 'true')),
      h.span.class(choiceListClasses.name).children(options.label),
    )

const filterLabelOf = (count: number): string => (count === 0 ? 'Filter' : `Filter · ${count}`)

type ToolbarState = Pick<ConversationState, 'choice' | 'menuOpen'>

export const ConversationToolbar = (h: ReviewH, options: { readonly state: ToolbarState }) => {
  const { choice, menuOpen } = options.state
  const activeCount = activeConversationFilterCount(choice)
  const order: ConversationOrder = choice.order
  const close = gotConversationMessage(ConversationMessage.ClosedConversationFilterMenu())
  return h.div
    .class(styles.toolbar)
    .attr('data-pr-conversation-toolbar', '')
    .children(
      Dialog(h, {
        key: CONVERSATION_FILTER_MENU_ID,
        props: { open: menuOpen, id: CONVERSATION_FILTER_MENU_ID, modal: false, topLayer: false },
        onEmit: {
          RequestedOpen: () => gotConversationMessage(ConversationMessage.OpenedConversationFilterMenu()),
          RequestedClose: () => close,
          Settled: () => undefined,
        },
        view: kitDialog =>
          h.div.class(styles.anchor).children(
            kitDialog
              .trigger(h.button.attr('id', CONVERSATION_FILTER_BUTTON_ID))
              .attr('type', 'button')
              .attr('data-pr-conversation-filter', String(activeCount))
              .class(buttonClasses.secondarySm)
              .children(filterLabelOf(activeCount)),
            kitDialog.portal(h.dialog)?.children(
              kitDialog.viewport(h.div.class(styles.place)).children(
                kitDialog.popup(h.div.class(styles.sheet)).children(
                  h.div
                    .attr('role', 'menu')
                    .attr('aria-label', 'Filter the discussion')
                    .attr('data-pr-conversation-filter-menu', '')
                    .onMount(filterMenuFocus)
                    .children(
                      conversationFilterItems.map(item => FilterItem(h, { filter: item.key, label: item.label, checked: choice.filters[item.key] === true })),
                    ),
                ),
              ),
            ),
          ),
      }),
      h.button
        .attr('type', 'button')
        .attr('data-pr-conversation-order', order)
        .class(`${buttonClasses.secondarySm} ${styles.orderButton}`)
        .on('click', gotConversationMessage(ConversationMessage.SwitchedConversationOrder()))
        .children(conversationOrderLabel(order)),
    )
}
