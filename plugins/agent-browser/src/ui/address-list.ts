import type { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { truncate } from '@notrecode/web-plugin/design'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { selectFieldClasses } from '@notrecode/web-plugin/select-field'
import type { VisitedPage } from '../contracts.ts'
import { Suggestions } from '../suggestions.ts'

/**
 * How the list under the address bar looks, as in Cursor's in-app browser and Chrome: a visited page by its title with
 * its address under it, the typed letters coloured in both, and the search on a line of its own at the end. A page has a
 * globe, not its own icon: fetching that would tell each site that the list was opened.
 */
const styles = {
  // At least as wide as a phone's screen allows: a narrow panel leaves the address too little to read one in.
  popup: css.class({ width: 'var(--anchor-width, 320px)', minWidth: 'min(320px, calc(100vw - 24px))' }),
  // A phone blurs what is behind an open list. Here that would be the address itself, while it is typed.
  positioner: css.class({
    // Safari can keep a list in its top layer after it closed.
    '&[data-closed]': { display: 'none' },
    '&:is(:root[data-phone-nav] *)[popover]:popover-open::backdrop': { backgroundColor: 'transparent', backdropFilter: 'none' },
  }),
  row: css.class({ justifyContent: 'flex-start', gap: 1.25, paddingBlock: 0.5, minWidth: 0, touch: { minHeight: 'tap' } }),
  icon: css.class({ flex: 'none', color: 'fg-muted' }),
  lines: css.class({ display: 'flex', flexDirection: 'column', flex: '1 1 0', minWidth: 0, lineHeight: 'snug' }),
  address: css.class({ fontSize: 'xs', color: 'fg-muted' }),
  hit: css.class({ color: 'accent-ink' }),
  lead: css.class({ color: 'fg-muted' }),
}

const marked = <M>(h: Html.H<M>, text: string, typed: string) =>
  Suggestions.cut(text, typed).map((piece, at) => (at % 2 === 1 ? h.span.class(styles.hit).children(piece) : piece))

const page = <M>(h: Html.H<M>, { url, title }: VisitedPage, typed: string) => {
  const address = Suggestions.spoken(url)

  return [
    h.span.class(iconMasks.globe, styles.icon).attr('aria-hidden', 'true'),
    h.span
      .class(styles.lines)
      .children(
        h.span.class(truncate).children(...marked(h, title === '' ? address : title, typed)),
        title === '' ? [] : h.span.class(styles.address, truncate).children(...marked(h, address, typed)),
      ),
  ]
}

const search = <M>(h: Html.H<M>, engine: string, typed: string) => [
  h.span.class(iconMasks.search, styles.icon).attr('aria-hidden', 'true'),
  h.span.class(styles.lines).children(h.span.class(truncate).children(h.span.class(styles.lead).children(`Search ${engine} for: `), typed.trim())),
]

export const AddressList = {
  page,
  search,
  classes: {
    positioner: `${selectFieldClasses.positioner} ${styles.positioner}`,
    popup: `${selectFieldClasses.popup} ${styles.popup}`,
    row: `${selectFieldClasses.item} ${styles.row}`,
  },
}
