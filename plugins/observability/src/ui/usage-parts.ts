import type { View } from '@effect/ui'
import type { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { BrandMarks } from '@notrecode/web-plugin/provider-icon'
import type { UsageDimension } from '../usage-contracts.ts'
import type { UsageMetric, UsageModel, UsageMsg } from './usage-model.ts'
import { UsageFormat } from './usage-format.ts'

/** The pieces every Usage tab draws: a card, a card's head, a row's name and mark, and a metric's value. */

const partStyles = {
  card: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1.5,
    minWidth: 0,
    padding: 2,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg',
    phone: { padding: 1.5 },
  }),
  cardHead: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 1, minWidth: 0 }),
  cardTitle: css.class({ margin: 0, fontSize: 'md', fontWeight: 'semibold' }),
  cardNote: css.class({ margin: 0, color: 'fg-subtle', fontSize: 'xs' }),
  twoUp: css.class({ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 360px), 1fr))', gap: 2 }),
  named: css.class({ display: 'inline-flex', alignItems: 'center', gap: 0.75, minWidth: 0, maxWidth: '100%' }),
  nameText: css.class({ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  number: css.class({ fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap', textAlign: 'right' }),
  muted: css.class({ color: 'fg-muted' }),
  link: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    minHeight: '24px',
    padding: 0,
    border: 0,
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    textAlign: 'left',
    cursor: 'pointer',
    _hover: { textDecoration: 'underline' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '1px' },
    phone: { minHeight: '44px' },
  }),
}

const purposeNames = new Map([
  ['agent', 'Agent'],
  ['compaction', 'Compaction'],
  ['summary', 'Turn summary'],
  ['other', 'Other side calls'],
])

const noneNames = {
  model: 'Unknown model',
  provider: 'No provider',
  account: 'No account (billed directly)',
  project: 'No project',
  purpose: 'Other side calls',
} as const satisfies Readonly<Record<UsageDimension, string>>

/** A key as a person reads it: a purpose's name, a project's last folder, and the dimension's own words for `null`. */
const nameOf = (dimension: UsageDimension, key: string | null): string => {
  if (key === null) return noneNames[dimension]
  if (dimension === 'purpose') return purposeNames.get(key) ?? key
  if (dimension === 'project') return key.split('/').findLast(part => part !== '') ?? key
  return key
}

/** The full key behind a shortened name, for the row's `title`. */
const titleOf = (dimension: UsageDimension, key: string | null): string => (key === null ? noneNames[dimension] : key)

const dimensionLabels = {
  model: 'Model',
  provider: 'Provider',
  account: 'Account',
  project: 'Project',
  purpose: 'Purpose',
} as const satisfies Readonly<Record<UsageDimension, string>>

/** A model's, provider's or account's brand mark, when its name names one. */
const markOf = (h: Html.H<UsageMsg>, dimension: UsageDimension, key: string | null) => {
  if (key === null || dimension === 'project' || dimension === 'purpose') return null
  const brand = BrandMarks.of(dimension === 'model' ? { model: key, provider: key.split('/')[0] ?? '' } : { provider: key })
  return brand === null ? null : BrandMarks.mark(h, { brand, size: 'sm' })
}

/** A key's mark and name, the name truncated with its full value in the title. */
const named = (h: Html.H<UsageMsg>, dimension: UsageDimension, key: string | null) =>
  h.span
    .class(partStyles.named)
    .children(markOf(h, dimension, key), h.span.class(partStyles.nameText).attr('data-tip', titleOf(dimension, key)).children(nameOf(dimension, key)))

/** One child of a view, as `children` takes it. */
type Child = View.Children<UsageMsg>[number]

const card = (
  h: Html.H<UsageMsg>,
  options: { readonly id: string; readonly title: string; readonly note?: string; readonly control?: Child },
  ...body: ReadonlyArray<Child>
) =>
  h.section
    .attr('id', options.id)
    .attr('aria-labelledby', `${options.id}-title`)
    .class(partStyles.card)
    .children(
      h.div
        .class(partStyles.cardHead)
        .children(
          h.div.children(
            h.h2.attr('id', `${options.id}-title`).class(partStyles.cardTitle).children(options.title),
            options.note !== undefined && h.p.class(partStyles.cardNote).children(options.note),
          ),
          options.control ?? null,
        ),
      ...body,
    )

/** A metric's figure from an amount, and its formatter. */
const metricValue = (metric: UsageMetric, amount: { readonly requests: number; readonly tokens: number; readonly costMicros: number }) =>
  metric === 'cost' ? amount.costMicros : metric === 'tokens' ? amount.tokens : amount.requests

const metricFormat = (metric: UsageMetric): ((value: number) => string) =>
  metric === 'cost' ? UsageFormat.money : metric === 'tokens' ? UsageFormat.tokens : UsageFormat.count

const metricLabels = { cost: 'Cost', tokens: 'Tokens', requests: 'Requests' } as const satisfies Readonly<Record<UsageMetric, string>>

/** A thread's title when the thread list named it, its id otherwise. */
const threadName = (model: UsageModel, thread: string) => model.titles[thread] ?? thread

const segmentStyles = {
  group: css.class({
    display: 'inline-flex',
    flex: 'none',
    maxWidth: '100%',
    gap: 'px',
    padding: 0.25,
    boxSizing: 'border-box',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg',
    overflowX: 'auto',
  }),
  item: css.class({
    flex: 'none',
    height: '26px',
    paddingInline: 1.25,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'sm',
    whiteSpace: 'nowrap',
    cursor: 'pointer',
    _hover: { color: 'fg', backgroundColor: 'bg-hover' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
    '&[aria-pressed="true"]': { backgroundColor: 'bg-active', color: 'fg', fontWeight: 'medium' },
    phone: { height: '38px' },
  }),
}

/**
 * A compact segmented control, as Linear's and Raycast's filter bars draw one: one 28 px row in a quiet frame that
 * scrolls rather than wraps, the pressed segment filled. The shared panel segment is a 32 px pill row that wraps into
 * grey blocks in a narrow pane (owner round 28 item 2), so the filter bar uses this one.
 */
const segmented = <V extends string>(
  h: Html.H<UsageMsg>,
  options: {
    readonly label: string
    readonly value: V
    readonly options: ReadonlyArray<{ readonly value: V; readonly label: string }>
    readonly marker: string
    readonly onPick: (value: V) => UsageMsg
  },
) =>
  h.div
    .attr('role', 'group')
    .attr('aria-label', options.label)
    .class(segmentStyles.group)
    .children(
      options.options.map(option =>
        h.button
          .key(option.value === '' ? '(all)' : option.value)
          .attr('type', 'button')
          .attr('aria-pressed', String(option.value === options.value))
          .attr(options.marker, option.value)
          .class(segmentStyles.item)
          .on('click', options.onPick(option.value))
          .children(option.label),
      ),
    )

/** The pieces every Usage tab draws. */
export class UsageParts {
  static readonly partStyles = partStyles
  static readonly nameOf = nameOf
  static readonly titleOf = titleOf
  static readonly dimensionLabels = dimensionLabels
  static readonly markOf = markOf
  static readonly named = named
  static readonly card = card
  static readonly metricValue = metricValue
  static readonly metricFormat = metricFormat
  static readonly metricLabels = metricLabels
  static readonly threadName = threadName
  static readonly segmented = segmented
}
