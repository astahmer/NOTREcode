import type { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { classes, truncate } from '@notrecode/web-plugin/design'
import { waitingWords } from '@notrecode/web-plugin/hovered-row'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { providerIcon } from '@notrecode/web-plugin/provider-icon'
import { stackIcons } from '@notrecode/web-plugin/stack-card'
import type { ThreadSubagent } from '../contracts.ts'
import { SubagentLabels } from './subagent-labels.ts'

/**
 * One subagent row, shared by every compact list of a thread's subagents: the composer's expanded list and the context
 * column's Subagents card draw the same row (turn-subagents' row anatomy, dshfiles' Live work dock): its glyph by state,
 * its name, what it does now or came to (a live step while it runs), its model, how long it ran, and its own ↗ to open
 * it (its thread, or the call that started a CLI subagent). Reuse the one row so the two surfaces never drift.
 */

const styles = {
  list: css.class({ display: 'flex', flexDirection: 'column', margin: 0, padding: 0, listStyle: 'none', minWidth: 0 }),
  line: css.class({
    display: 'flex',
    minWidth: 0,
    '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
  }),
  row: css.class({
    display: 'grid',
    flex: 1,
    gridTemplateColumns: '14px minmax(0, 1fr) fit-content(10rem) 3.25rem 28px',
    gridTemplateAreas: '"glyph heading model time go"',
    alignItems: 'center',
    columnGap: 1.25,
    minWidth: 0,
    minHeight: '32px',
    paddingInline: 1,
    fontSize: 'sm',
    touch: { minHeight: '44px' },
    phone: {
      gridTemplateColumns: '14px auto auto minmax(0, 1fr) 44px',
      gridTemplateAreas: '"glyph heading heading heading go" ". model time time go"',
      rowGap: 0.25,
      paddingBlock: 0.75,
      minHeight: '52px',
    },
  }),
  glyph: css.class({ gridArea: 'glyph', justifySelf: 'center', width: '14px', height: '14px' }),
  // A still accent dot while a subagent runs (no spinner anywhere).
  running: css.class({ gridArea: 'glyph', justifySelf: 'center', width: '7px', height: '7px', borderRadius: 'full', backgroundColor: 'accent' }),
  waiting: css.class({ color: 'fg-subtle' }),
  finished: css.class({ color: 'success-ink' }),
  failed: css.class({ color: 'danger-ink' }),
  heading: css.class({ gridArea: 'heading', display: 'flex', alignItems: 'baseline', gap: 1, minWidth: 0 }),
  name: css.class({ flex: '0 1 auto', minWidth: 0, maxWidth: '60%', color: 'fg', fontWeight: 'medium', phone: { maxWidth: '55%' } }),
  // What it does now or came to, after its name, muted; a failure's verdict is red.
  outcome: css.class({
    flex: '1 1 4rem',
    minWidth: '4rem',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    color: 'fg-muted',
    '&:empty': { display: 'none' },
    '&[data-state="failed"]': { color: 'danger-ink' },
  }),
  model: css.class({
    gridArea: 'model',
    justifySelf: 'end',
    phone: { justifySelf: 'start' },
    display: 'flex',
    alignItems: 'center',
    gap: 0.5,
    minWidth: 0,
    maxWidth: '100%',
    overflow: 'hidden',
    color: 'fg-muted',
    fontSize: 'xs',
    '&:empty': { visibility: 'hidden' },
  }),
  modelName: css.class({ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  time: css.class({
    gridArea: 'time',
    justifySelf: 'end',
    phone: { justifySelf: 'start' },
    color: 'fg-subtle',
    fontSize: 'xs',
    fontVariantNumeric: 'tabular-nums',
    whiteSpace: 'nowrap',
  }),
  go: css.class({
    gridArea: 'go',
    alignSelf: 'center',
    justifySelf: 'end',
    display: 'inline-flex',
    flex: 'none',
    alignItems: 'center',
    justifyContent: 'center',
    width: '28px',
    minHeight: '28px',
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-subtle',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
    touch: { width: '44px', minHeight: '44px' },
    phone: { width: '44px', minHeight: '44px' },
  }),
  goIcon: css.class({ width: '12px', height: '12px' }),
  /**
   * The narrow column's row (Zed's agent panel, Linear's sub-issue rows): the name keeps the first line whole up to its
   * time, and what it does now, then its model, take the quiet second line, the model giving way first. On the context
   * rows' 12 px mark column and 28 px text edge, so the cards line up.
   */
  stacked: css.class({
    display: 'grid',
    flex: 1,
    gridTemplateColumns: '12px minmax(0, 1fr) auto 28px',
    gridTemplateAreas: '"glyph heading time go" ". detail detail ."',
    alignItems: 'center',
    columnGap: 1,
    rowGap: 0.25,
    minWidth: 0,
    minHeight: '28px',
    paddingInline: 1,
    paddingBlock: 0.5,
    fontSize: 'sm',
    touch: { minHeight: '44px' },
    phone: { gridTemplateColumns: '12px minmax(0, 1fr) auto 44px' },
  }),
  stackedName: css.class({ gridArea: 'heading', minWidth: 0, color: 'fg', fontWeight: 'medium' }),
  detail: css.class({
    gridArea: 'detail',
    display: 'flex',
    alignItems: 'baseline',
    minWidth: 0,
    color: 'fg-subtle',
    fontSize: 'xs',
    '&:empty': { display: 'none' },
  }),
  step: css.class({
    flex: '0 1 auto',
    minWidth: '3rem',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    '&[data-state="failed"]': { color: 'danger-ink' },
  }),
  // The maker's mark before the model, as the conversation's subagent rows draw it; the name gives way first.
  stackedModel: css.class({ flex: '0 1000 auto', display: 'inline-flex', alignItems: 'center', alignSelf: 'center', gap: 0.5, minWidth: 0 }),
  stackedModelName: css.class({ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  sep: css.class({ flex: 'none', paddingInline: 0.5 }),
}

/** A live one parked on something waits: its row never reads as running (owner 2026-12-24: "seemingly stuck subagents"). */
const stateOf = (row: ThreadSubagent) => (row.mark === 'running' && row.waitingOn !== undefined ? ('waiting' as const) : row.mark)

/** A running row says what it does now, a waiting one what it waits for; a settled one its result, a failed one how it failed. */
const outcomeOf = (row: ThreadSubagent): string => {
  if (row.waitingOn !== undefined) return waitingWords({ on: row.waitingOn, detail: row.waitDetail })
  if (row.mark === 'running') return ['Running', row.current].filter(part => part !== null && part !== '').join(' · ')
  if (row.mark === 'failed') return row.result ?? 'Failed'
  return row.result ?? 'done'
}

const elapsedOf = (row: ThreadSubagent, now: number): string =>
  SubagentLabels.elapsed(row.mark === 'running' ? row : { ...row, finishedAt: row.finishedAt ?? row.startedAt }, now)

/** What a stacked row's second line leads with: the step it runs now (its dot already says it runs), else what it waits for or how it ended. */
const stepOf = (row: ThreadSubagent): string => (stateOf(row) === 'running' ? (row.current ?? '') : outcomeOf(row))

const glyphs = {
  waiting: classes(iconMasks.clock, styles.glyph, styles.waiting),
  failed: classes(iconMasks.alert, styles.glyph, styles.failed),
  passed: classes(iconMasks.circleCheck, styles.glyph, styles.finished),
  running: styles.running,
}

/** One row: its glyph, name, live step or outcome, model, time, and the ↗ that opens it. */
const SubagentRow = <Msg>(
  h: Html.H<Msg>,
  options: {
    readonly row: ThreadSubagent
    readonly now: number
    readonly onOpen: (row: ThreadSubagent) => Msg | undefined
    readonly stacked: boolean
  },
) => {
  const row = options.row
  const press = options.onOpen(row)
  const model = row.modelName ?? (row.model === null ? '' : SubagentLabels.shortModel(row.model))
  const state = stateOf(row)
  const glyph = h.span.class(glyphs[state]).attr('data-part', 'subagent-glyph').attr('aria-hidden', 'true')
  const time = h.span.class(styles.time).attr('data-part', 'subagent-time').children(elapsedOf(row, options.now))
  const open =
    press === undefined
      ? []
      : h.button
          .attr('type', 'button')
          .class(styles.go)
          .attr('data-part', 'subagent-open')
          .attr('aria-label', `Open ${row.name}`)
          .attr('data-tip', row.threadId === null ? 'Show its call' : 'Open its thread')
          .on('click', press)
          .children(h.span.class(classes(stackIcons.external, styles.goIcon)).attr('aria-hidden', 'true'))
  const step = stepOf(row)
  if (options.stacked)
    return h.li
      .key(row.id)
      .class(styles.line)
      .attr('data-part', 'subagent-row')
      .attr('data-state', state)
      .attr('data-subagent', row.id)
      .children(
        h.div.class(styles.stacked).children(
          glyph,
          h.span
            .class(classes(styles.stackedName, truncate))
            .attr('data-part', 'subagent-name')
            .attr('data-tip', row.name)
            .attr('data-tip-when', 'cut')
            .children(row.name),
          time,
          h.span.class(styles.detail).children(
            step !== '' &&
              h.span
                .class(styles.step)
                .attr('data-part', 'subagent-outcome')
                .attr('data-state', state)
                .attr('data-tip', step)
                .attr('data-tip-when', 'cut')
                .children(step),
            step !== '' && model !== '' && h.span.class(styles.sep).attr('aria-hidden', 'true').children('·'),
            model !== '' &&
              h.span
                .class(styles.stackedModel)
                .attr('data-part', 'subagent-model')
                .children(
                  row.model !== null && providerIcon(h, { agent: '', provider: row.model.split('/')[0] ?? '', model: row.model }),
                  h.span.class(styles.stackedModelName).attr('data-tip', model).attr('data-tip-when', 'cut').children(model),
                ),
          ),
          open,
        ),
      )
  return h.li
    .key(row.id)
    .class(styles.line)
    .attr('data-part', 'subagent-row')
    .attr('data-state', state)
    .attr('data-subagent', row.id)
    .children(
      h.div.class(styles.row).children(
        glyph,
        h.span
          .class(styles.heading)
          .children(
            h.span.class(classes(styles.name, truncate)).attr('data-part', 'subagent-name').children(row.name),
            h.span.class(styles.outcome).attr('data-part', 'subagent-outcome').attr('data-state', state).children(outcomeOf(row)),
          ),
        h.span
          .class(styles.model)
          .attr('data-part', 'subagent-model')
          .children(model === '' ? [] : h.span.class(styles.modelName).children(model)),
        time,
        open,
      ),
    )
}

/** The list itself: one row per subagent, in the order given; `stacked` is the narrow column's two-line row. */
export const SubagentList = <Msg>(
  h: Html.H<Msg>,
  options: {
    readonly rows: ReadonlyArray<ThreadSubagent>
    readonly now: number
    readonly onOpen: (row: ThreadSubagent) => Msg | undefined
    readonly label?: string
    readonly stacked?: boolean
  },
) =>
  h.ul
    .class(styles.list)
    .attr('data-part', 'subagent-list')
    .attr('aria-label', options.label ?? 'Subagents')
    .children(...options.rows.map(row => SubagentRow(h, { row, now: options.now, onOpen: options.onOpen, stacked: options.stacked === true })))
