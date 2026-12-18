import type { View } from '@effect/ui'
import type { Html } from '@effect/ui/html'
import { Tabs, TabsEvents } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'

/**
 * A context card's views as quiet text tabs (Linear's issue views, GitHub Actions' run filters, VS Code's panel tabs):
 * muted words with a muted tabular count, the active one in full ink over a 1 px rule, no box and no separator. The
 * kit's `Tabs` adds the roles, the arrow, Home and End keys and the roving focus. `failed` adds a red `✗n` after the
 * count, read as "n failed". A 44 px target on a phone and a touch screen.
 */
const styles = {
  list: css.class({ display: 'flex', alignItems: 'center', gap: 1.5, minWidth: 0, paddingInline: 1, paddingBottom: 0.5 }),
  tab: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.5,
    minHeight: '22px',
    padding: 0,
    borderWidth: 0,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'transparent',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'xs',
    whiteSpace: 'nowrap',
    cursor: 'pointer',
    _hover: { color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '2px' },
    '&[aria-selected="true"]': { color: 'fg', borderBottomColor: 'fg' },
    phone: { minHeight: '44px' },
    touch: { minHeight: '44px' },
  }),
  count: css.class({ color: 'fg-muted', fontVariantNumeric: 'tabular-nums' }),
  failed: css.class({ color: 'danger-ink', fontVariantNumeric: 'tabular-nums' }),
  panel: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, minWidth: 0, _focusVisible: { outline: 'none' } }),
}

export interface CardTab {
  readonly value: string
  readonly label: string
  readonly count?: number | undefined
  readonly failed?: number | undefined
}

export const cardTabs = <Msg>(
  h: Html.H<Msg>,
  input: {
    readonly key: string
    /** The list's accessible name: the card's title. */
    readonly label: string
    readonly value: string
    readonly tabs: ReadonlyArray<CardTab>
    readonly onSelect: (value: string) => Msg
    readonly body: View.Children<Msg>
  },
) =>
  Tabs(h, {
    key: input.key,
    props: { value: input.value, tabs: input.tabs.map(tab => ({ value: tab.value })) },
    onEmit: { Selected: ({ value }) => input.onSelect(value) },
    view: tabs =>
      tabs.root(h.div.attr('data-part', 'card-tabs')).children(
        tabs
          .list(h.div.class(styles.list))
          .attr('aria-label', input.label)
          .children(
            ...input.tabs.map(tab =>
              tabs
                .tab({ element: h.button.class(styles.tab), value: tab.value })
                .attr('data-card-tab', tab.value)
                .children(
                  tab.label,
                  tab.count !== undefined && h.span.class(styles.count).children(String(tab.count)),
                  (tab.failed ?? 0) > 0 && h.span.class(styles.failed).attr('aria-label', `${tab.failed} failed`).children(`✗${tab.failed}`),
                ),
            ),
          ),
        tabs.panel({ element: h.div.class(styles.panel), value: input.value })?.children(...input.body),
      ),
  })

/** For a scene test, which runs no child's update: `s.childEmit(cardTabsChild.component, key, cardTabsChild.selected('all'))`. */
export const cardTabsChild = {
  component: Tabs,
  selected: (value: string) => TabsEvents.Selected({ value, activationDirection: 'none' }),
}
