import { Component, Mount, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { FindInThread } from '@notrecode/threads/find-in-thread'
import { FindKind } from '@notrecode/threads/find-kinds'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { classes } from '@notrecode/web-plugin/design'
import type { MarkOwner } from '@notrecode/web-plugin/find-marks'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { pageCode } from '@notrecode/web-plugin/page-part'
import { Duration, Effect, Schema } from 'effect'

/**
 * Find in thread (DSH's ThreadFindBar): a field over the timeline's top right, `n of N` counted from the newest match,
 * Enter older and Shift+Enter newer, a toggle that also searches tool calls and their output, and Escape. The thread view
 * holds the matches over the whole thread and answers every event, so this draws and reports only. Loaded with the first
 * search.
 */

const FindBarProps = Schema.Struct({
  open: Schema.Boolean,
  /** Bumps each time the bar is opened, so the field focuses again. */
  opens: Schema.Int,
  /** The scroller the marks are painted in. */
  root: Schema.String,
  countId: Schema.String,
  query: Schema.String,
  kinds: Schema.Array(FindKind),
  index: Schema.Int,
  count: Schema.Int,
  truncated: Schema.Boolean,
  loading: Schema.Boolean,
  /** The tool calls have older messages not searched yet: the bar says so and offers to go on. */
  toolsMore: Schema.Boolean,
  /** The caller asked for tool calls and may not read them. */
  toolsHidden: Schema.Boolean,
  /** Why the last request failed; `''` when none. */
  error: Schema.String,
  /** Bumps on each jump, so the current word is brought into view once per jump. */
  jumps: Schema.Int,
  /** The match whose words are marked; null without one, and for a match inside a tool call. */
  match: Schema.NullOr(Schema.Struct({ messageId: Schema.String, occurrence: Schema.Int })),
  /** Moves when more rows are drawn, so the marks are painted again. */
  drawn: Schema.String,
})

const Direction = Schema.Literals(['older', 'newer'])
const Scope = Schema.Literals(['all', 'user', 'agent', 'tools'])
const FindBarMessage = UiSchema.TaggedEnum({
  Closed: {},
  Typed: { value: Schema.String },
  Stepped: { direction: Direction },
  Scoped: { kind: Scope },
  Asked: { what: Schema.Literals(['tools', 'retry']) },
})
const FindBarEvents = UiSchema.TaggedEnum({
  Closed: {},
  Typed: { value: Schema.String },
  Stepped: { direction: Direction },
  Scoped: { kind: Scope },
  Asked: { what: Schema.Literals(['tools', 'retry']) },
})

const styles = {
  /** The docked row under the thread's header: the bar sits at its end at 1280, across the pane at 390. */
  dock: css.class({
    display: 'flex',
    flex: 'none',
    justifyContent: 'flex-end',
    paddingInline: 1.5,
    paddingBlock: 0.5,
    phone: { paddingInline: 0, paddingBlock: 0 },
  }),
  /** DSH's find bar, docked: a quiet card, 28 px controls, one row of fields and the scope beside them. */
  bar: css.class({
    boxSizing: 'border-box',
    display: 'flex',
    flexDirection: 'column',
    gap: 0.5,
    width: 'min(440px, 100%)',
    padding: 0.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    // One ring for the whole card while its field has the focus (DESIGN.md, the composer's compound field).
    '&:has(input:focus-visible)': { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
    // A phone's full-width sheet under the tab bar: no gutters, the pane's own edges.
    phone: { width: '100%', borderRadius: 0, borderInlineWidth: 0, borderBlockWidth: '1px' },
  }),
  row: css.class({ display: 'flex', alignItems: 'center', gap: 0.25, minWidth: 0 }),
  icon: css.class({ flex: 'none', width: '14px', height: '14px', marginInlineStart: '6px', marginInlineEnd: '2px', backgroundColor: 'fg-subtle' }),
  input: css.class({
    flex: 1,
    minWidth: 0,
    height: '28px',
    paddingInline: 0.5,
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: 'fg',
    fontSize: 'sm',
    outline: 'none',
    // The browser's search decorations duplicate our close button.
    '&::-webkit-search-cancel-button, &::-webkit-search-decoration': { display: 'none' },
    phone: { height: 'tap', fontSize: 'field' },
  }),
  count: css.class({
    flex: 'none',
    minWidth: '56px',
    paddingInline: 0.5,
    color: 'fg-muted',
    fontSize: 'xs',
    fontVariantNumeric: 'tabular-nums',
    textAlign: 'right',
    whiteSpace: 'nowrap',
  }),
  /** A still accent dot: the bar is counting, beside the count it already holds. */
  searching: css.class({ flex: 'none', width: '6px', height: '6px', borderRadius: 'sm', backgroundColor: 'accent' }),
  /** The plain line under the scopes: what the server left unsearched, or why a request failed, and one way on. */
  note: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0.5,
    minWidth: 0,
    paddingInlineStart: '26px',
    color: 'fg-muted',
    fontSize: 'xs',
    phone: { paddingInlineStart: '8px' },
  }),
  noteText: css.class({ flex: 1, minWidth: 0 }),
  noteButton: css.class({
    display: 'inline-flex',
    flex: 'none',
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: '22px',
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg',
    fontSize: 'xs',
    cursor: 'pointer',
    whiteSpace: 'nowrap',
    _hover: { backgroundColor: 'bg-hover' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
    phone: { minWidth: 'tap', minHeight: 'tap', paddingInline: 1.5 },
  }),
  button: css.class({ display: 'inline-flex', flex: 'none', alignItems: 'center', justifyContent: 'center', phone: { minWidth: 'tap', minHeight: 'tap' } }),
  flip: css.class({ transform: 'rotate(180deg)' }),
  /** DSH's All / User / Agent / Tools scope: a quiet chip per kind, the searched ones filled and bold. */
  segments: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 0.5, paddingInlineStart: '26px', phone: { paddingInlineStart: '8px' } }),
  segment: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: '22px',
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    fontSize: 'xs',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    '&[aria-pressed="true"]': { backgroundColor: 'bg-hover', borderColor: 'border-strong', color: 'fg', fontWeight: 'semibold' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
    phone: { minWidth: 'tap', minHeight: 'tap', paddingInline: 1.5 },
  }),
  /** Closed, the bar leaves one invisible element behind so its marks are cleared once, without a redraw per keystroke. */
  cleared: css.class({ display: 'none' }),
} as const

/** The find field takes the focus and selects its text each time the bar opens (or ⌘F is pressed again). */
const FindFocus = Mount.make('ThreadFindFocus', { args: { opens: Schema.Int } }, (node: Element) =>
  Effect.sync(() => {
    if (node instanceof HTMLInputElement) {
      node.focus()
      node.select()
    }
  }).pipe(Effect.as(Component.noop)),
)

/** One owner per thread panel, so a bar's marks are the bar's own and closing it clears only them. */
const findOwners = new Map<string, MarkOwner>()
const findOwnerOf = (panel: string): MarkOwner => {
  const known = findOwners.get(panel)
  if (known !== undefined) return known
  const owner: MarkOwner = { mark: Symbol(panel) }
  findOwners.set(panel, owner)
  return owner
}

/**
 * Paints the bar's marks once the row its match names is drawn, as the thread view pages it in: the first paint often runs
 * before the row lands, and the element's key moves to mount again when more rows are drawn.
 */
const FindMarks = Mount.make(
  'ThreadFindMarks',
  { args: { root: Schema.String, query: Schema.String, messageId: Schema.String, occurrence: Schema.Int, revealKey: Schema.Int } },
  (_node: Element, args) =>
    Effect.gen(function* () {
      const { FindMarks: marks } = yield* pageCode(() => import('@notrecode/web-plugin/find-marks'))
      const root = document.getElementById(args.root)
      if (root === null) return Component.noop
      const owner = findOwnerOf(args.root)
      for (let attempt = 0; attempt < 40; attempt += 1) {
        if (
          marks.paint({
            root,
            owner,
            query: args.query,
            messageId: args.messageId,
            occurrence: args.occurrence,
            reveal: true,
            revealKey: args.revealKey,
          })
        )
          break
        yield* Effect.sleep(Duration.millis(50))
      }

      return Component.noop
    }),
)

/** Closed: drops this tab's marks. */
const FindCleared = Mount.make('ThreadFindCleared', { args: { root: Schema.String } }, (_node: Element, args) =>
  Effect.gen(function* () {
    const { FindMarks: marks } = yield* pageCode(() => import('@notrecode/web-plugin/find-marks'))
    yield* Effect.sync(() => marks.clear(findOwnerOf(args.root)))

    return Component.noop
  }),
)

const FindBarDef = Html.component({ name: 'FindBar', props: FindBarProps, model: Schema.Null, message: FindBarMessage, events: FindBarEvents })

export const FindBar = FindBarDef.make({
  init: () => null,
  update: {
    Closed: $ => $.emit(FindBarEvents.Closed()),
    Typed: ($, { value }) => $.emit(FindBarEvents.Typed({ value })),
    Stepped: ($, { direction }) => $.emit(FindBarEvents.Stepped({ direction })),
    Scoped: ($, { kind }) => $.emit(FindBarEvents.Scoped({ kind })),
    Asked: ($, { what }) => $.emit(FindBarEvents.Asked({ what })),
  },
  view: h => {
    const props = h.props
    if (!props.open)
      return h.div
        .key('find-cleared')
        .class(styles.cleared)
        .onMount(FindCleared({ root: props.root }))
    const label = FindInThread.resultLabel({
      query: props.query,
      index: props.index,
      count: props.count,
      truncated: props.truncated,
      more: props.toolsMore,
      searching: props.loading,
      failed: props.error !== '',
    })
    const note = (() => {
      if (props.query.trim() === '') return null
      if (props.error !== '') return { text: `Search failed: ${props.error}`, action: 'retry' as const, button: 'Retry' }
      if (props.toolsHidden) return { text: 'Tool calls are hidden from you', action: null, button: '' }
      if (props.toolsMore)
        return {
          text: props.count === 0 ? 'No match in the tool calls searched yet' : 'Tool calls go further back',
          action: 'tools' as const,
          button: 'Search older tool calls',
        }
      return null
    })()
    const keyed = (payload: { readonly key: string; readonly shift: boolean; readonly composing: boolean }) => {
      if (payload.key === 'Escape') return FindBarMessage.Closed()
      if (payload.key !== 'Enter' || payload.composing) return undefined
      return FindBarMessage.Stepped({ direction: payload.shift ? 'newer' : 'older' })
    }
    return h.div
      .key(`find:${String(props.opens)}`)
      .attr('data-part', 'thread-find-dock')
      .class(styles.dock)
      .children(
        h.div
          .attr('role', 'search')
          .attr('aria-label', 'Find in thread')
          .attr('data-part', 'thread-find')
          .class(styles.bar)
          .on('keydown', payload => (payload.key === 'Escape' ? FindBarMessage.Closed() : undefined), { preventDefault: true })
          .children(
            h.div.class(styles.row).children(
              h.span.class(classes(iconMasks.search, styles.icon)).attr('aria-hidden', 'true'),
              h.input
                .attr('type', 'search')
                .attr('data-find-input', '')
                .attr('aria-label', 'Find in thread')
                .attr('aria-describedby', props.countId)
                .attr('aria-keyshortcuts', 'Meta+F Control+F')
                .attr('placeholder', 'Find in thread')
                .attr('autocomplete', 'off')
                .attr('spellcheck', 'false')
                .attr('enterkeyhint', 'search')
                .class(styles.input)
                .value(props.query)
                .onMount(FindFocus({ opens: props.opens }))
                .on('input', ({ value }) => FindBarMessage.Typed({ value }))
                .on('keydown', keyed, { preventDefault: true }),
              props.loading && h.span.attr('data-find-searching', '').attr('aria-hidden', 'true').class(styles.searching),
              h.span
                .attr('id', props.countId)
                .attr('role', 'status')
                .attr('aria-live', 'polite')
                .attr('aria-busy', props.loading ? 'true' : 'false')
                .attr('data-find-count', '')
                .class(styles.count)
                .children(label),
              h.button
                .attr('type', 'button')
                .attr('data-find-step', 'older')
                .attr('aria-label', 'Find older match (Enter)')
                .attr('data-tip', 'Older match (Enter)')
                .attr('data-tip-side', 'bottom')
                .class(classes(buttonClasses.iconSm, styles.button))
                .disabled(props.count === 0)
                .on('click', FindBarMessage.Stepped({ direction: 'older' }))
                .children(h.span.class(classes(iconMasks.chevronDown, styles.flip)).attr('aria-hidden', 'true')),
              h.button
                .attr('type', 'button')
                .attr('data-find-step', 'newer')
                .attr('aria-label', 'Find newer match (Shift+Enter)')
                .attr('data-tip', 'Newer match (Shift+Enter)')
                .attr('data-tip-side', 'bottom')
                .class(classes(buttonClasses.iconSm, styles.button))
                .disabled(props.count === 0)
                .on('click', FindBarMessage.Stepped({ direction: 'newer' }))
                .children(h.span.class(iconMasks.chevronDown).attr('aria-hidden', 'true')),
              h.button
                .attr('type', 'button')
                .attr('data-find-close', '')
                .attr('aria-label', 'Close find (Esc)')
                .attr('data-tip', 'Close (Esc)')
                .attr('data-tip-side', 'bottom')
                .class(classes(buttonClasses.iconSm, styles.button))
                .on('click', FindBarMessage.Closed())
                .children(h.span.class(iconMasks.close).attr('aria-hidden', 'true')),
            ),
            h.div
              .attr('role', 'group')
              .attr('aria-label', 'Search in')
              .class(styles.segments)
              .children(
                ...(
                  [
                    ['all', 'All'],
                    ['user', 'User'],
                    ['agent', 'Agent'],
                    ['tools', 'Tools'],
                  ] as const
                ).map(([kind, text]) => {
                  const pressed = kind === 'all' ? props.kinds.length === 3 : props.kinds.includes(kind)
                  return h.button
                    .attr('type', 'button')
                    .attr('data-find-scope', kind)
                    .attr('aria-pressed', pressed ? 'true' : 'false')
                    .class(styles.segment)
                    .on('click', FindBarMessage.Scoped({ kind }))
                    .children(text)
                }),
              ),
            note !== null &&
              h.div
                .attr('data-part', 'thread-find-note')
                .class(styles.note)
                .children(
                  h.span.class(styles.noteText).children(note.text),
                  ...(note.action === null
                    ? []
                    : [
                        h.button
                          .attr('type', 'button')
                          .attr('data-find-more', note.action)
                          .class(styles.noteButton)
                          .disabled(props.loading)
                          .on('click', FindBarMessage.Asked({ what: note.action }))
                          .children(note.button),
                      ]),
                ),
            props.match !== null &&
              h.div
                .key(`find-marks:${String(props.jumps)}:${String(props.index)}:${props.drawn}`)
                .class(styles.cleared)
                .onMount(FindMarks({ root: props.root, query: props.query, revealKey: props.jumps, ...props.match })),
          ),
      )
  },
})
