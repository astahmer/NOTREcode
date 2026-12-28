import { css } from '@notrecode/design/css'

/**
 * One lane of columns, and the columns in it: the shape a view draws when its rows are grouped side by side and a card can
 * be carried from one column to another (Linear's board, GitHub Projects, Notion's board). The Backlog panel's board draws
 * it. A column carries `data-drop="true"` while a card is carried over the lane (`boardLane.attributes`) and washes.
 */

/** The lane: columns side by side, each as tall as its cards; the lane scrolls sideways, one column per snap on a phone. */
const lane = css.class({
  display: 'flex',
  alignItems: 'flex-start',
  gap: 1,
  flex: '1 1 auto',
  minWidth: 0,
  paddingBlock: 1.5,
  paddingInline: 2,
  overflowX: 'auto',
  overflowY: 'hidden',
  scrollSnapType: 'x proximity',
  // A column snaps to the padding's edge, not the lane's: without it the snap scrolls the gutter away.
  scrollPaddingInline: '16px',
  phone: { paddingInline: 1, scrollPaddingInline: '8px', scrollSnapType: 'x mandatory' },
  paneNarrow: { paddingInline: 1, scrollPaddingInline: '8px' },
})

/** A column: as wide as a card, as tall as the lane; it washes while a card it takes is carried. */
const column = css.class({
  display: 'flex',
  flexDirection: 'column',
  flex: '0 0 296px',
  maxHeight: '100%',
  minHeight: 0,
  scrollSnapAlign: 'start',
  borderRadius: 'lg',
  phone: { flexBasis: '86%' },
  paneNarrow: { flexBasis: '86%' },
  '&[data-drop="true"]': { backgroundColor: 'bg-hover' },
})

/** A folded column: a 40 px strip with its chevron, glyph, count and name read downwards. */
const folded = css.class({
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
  gap: 1,
  flex: '0 0 40px',
  paddingBlock: 0.5,
  borderRadius: 'lg',
  backgroundColor: 'bg-sidebar',
  phone: { flexBasis: '48px' },
})

const foldedName = css.class({ writingMode: 'vertical-rl', color: 'fg-muted', fontSize: 'sm', whiteSpace: 'nowrap' })

const columnHead = css.class({
  display: 'flex',
  alignItems: 'center',
  gap: 0.75,
  minHeight: '36px',
  paddingInline: 0.5,
  phone: { minHeight: '44px' },
})

const columnName = css.class({
  margin: 0,
  minWidth: 0,
  color: 'fg',
  fontSize: 'md',
  fontWeight: 'medium',
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
})

const count = css.class({ color: 'fg-subtle', fontSize: 'sm', fontVariantNumeric: 'tabular-nums' })

/** The cards of one column: a keyboard or a wheel scrolls them, never the page. */
const cards = css.class({
  display: 'flex',
  flexDirection: 'column',
  gap: 0.75,
  minHeight: 0,
  margin: 0,
  padding: 0.25,
  paddingBottom: 1,
  listStyle: 'none',
  overflowY: 'auto',
})

/** An empty column's one quiet line: it is where a drop lands and where a new card is added. */
const emptyColumn = css.class({
  display: 'flex',
  alignItems: 'center',
  gap: 0.75,
  width: '100%',
  minHeight: '40px',
  paddingInline: 1.5,
  borderWidth: '1px',
  borderStyle: 'dashed',
  borderColor: 'border',
  borderRadius: 'md',
  backgroundColor: 'transparent',
  color: 'fg-subtle',
  font: 'inherit',
  fontSize: 'sm',
  cursor: 'pointer',
  _hover: { color: 'fg-muted', borderColor: 'border-strong' },
  phone: { minHeight: '44px' },
})

/** A column's element attributes: `data-drop` while a card it takes is carried. */
const attributes = (input: { readonly carried: boolean }) => ({ 'data-drop': String(input.carried) })

export const boardLane = {
  lane,
  column,
  folded,
  foldedName,
  columnHead,
  columnName,
  count,
  cards,
  emptyColumn,
  attributes,
} as const
