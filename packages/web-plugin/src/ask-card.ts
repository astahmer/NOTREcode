import { Mount, type View } from '@effect/ui'
import type { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { Effect, Queue, Stream } from 'effect'

/**
 * One question on the composer, wherever it was asked (owner 2026-12-24, plans/work/web-thread-ux.md RM-1): the one
 * amber edge above the composer, the question whole, each choice a row of its own that one press or its number answers.
 * It has no text field: the composer under it says "Answering …" and takes the person's own words. The run's card (`runs`)
 * and the docked questions (`agent-loop`) draw it, so a question looks the same whoever asked.
 */
export const askCard = {
  card: css.class({
    boxSizing: 'border-box',
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    minWidth: 0,
    padding: 1.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'warning',
    borderRadius: 'md',
    backgroundColor: 'bg',
    color: 'fg',
    fontSize: 'sm',
  }),
  head: css.class({ display: 'flex', alignItems: 'flex-start', gap: 1, minWidth: 0, marginBottom: 0.25 }),
  /** The needs mark of the thread's line: a shape, for a reader who does not tell amber from the accent. */
  mark: css.class({
    flex: 'none',
    width: '7px',
    height: '7px',
    borderRadius: 'px',
    backgroundColor: 'warning',
    marginTop: 0.75,
    transform: 'rotate(45deg)',
  }),
  question: css.class({ flex: '1 1 auto', minWidth: 0, margin: 0, fontWeight: 'semibold', overflowWrap: 'anywhere' }),
  choices: css.class({ display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0 }),
  choice: css.class({
    boxSizing: 'border-box',
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    width: '100%',
    minWidth: 0,
    minHeight: '36px',
    margin: 0,
    paddingBlock: 0.5,
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    textAlign: 'start',
    cursor: 'pointer',
    transitionProperty: 'opacity',
    transitionDuration: 'fast',
    hoverable: {
      '&:hover:enabled': { backgroundColor: 'bg-hover' },
      // A picked choice keeps its accent edge under the pointer that picked it.
      '&:hover:enabled:not([aria-pressed="true"])': { borderColor: 'border-strong' },
    },
    '&[aria-pressed="true"]': { borderColor: 'accent' },
    '&[disabled]': { cursor: 'default' },
    '&[disabled]:not([aria-pressed="true"])': { opacity: 0.5 },
    // The composer's field holds words: a send answers with them, so the choices step back.
    '&[data-behind]': { opacity: 0.5 },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
    phone: { minHeight: 'tap' },
  }),
  number: css.class({
    boxSizing: 'border-box',
    display: 'inline-flex',
    flex: 'none',
    alignItems: 'center',
    justifyContent: 'center',
    minWidth: '18px',
    height: '18px',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'sm',
    color: 'fg-muted',
    fontSize: '2xs',
    fontVariantNumeric: 'tabular-nums',
  }),
  body: css.class({ display: 'flex', flexDirection: 'column', minWidth: 0, overflowWrap: 'anywhere' }),
  hint: css.class({ color: 'fg-muted', fontSize: 'xs' }),
  /** The ways past the question, quiet under its choices; what sends several picks stands at its end. */
  foot: css.class({ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 1.5, minHeight: 'control-xs', color: 'fg-muted', fontSize: 'xs' }),
  footEnd: css.class({ display: 'inline-flex', alignItems: 'center', gap: 1, marginInlineStart: 'auto' }),
  quiet: css.class({
    minHeight: 'control-xs',
    margin: 0,
    padding: 0,
    borderWidth: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'xs',
    cursor: 'pointer',
    hoverable: { '&:hover:enabled': { color: 'fg' } },
    '&[disabled]': { opacity: 0.5, cursor: 'default' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
    phone: { minWidth: 'tap', minHeight: 'tap', textAlign: 'start' },
  }),
}

interface AskChoice<M> {
  /** From 0: the row shows, and answers to, the number after it. */
  readonly index: number
  readonly label: string
  /** One line under the label; none when empty. */
  readonly hint: View.Children<M>
  readonly recommended: boolean
  readonly pressed: boolean
  readonly disabled: boolean
  /** The composer's field holds the answer now. */
  readonly behind: boolean
}

/** One choice: its number, its words, what the asker recommends. The caller adds the press. */
export const askChoice = <M>(h: Html.H<M>, choice: AskChoice<M>) =>
  h.button
    .attr('type', 'button')
    .attr('data-choice', choice.label)
    .attr('data-recommended', choice.recommended ? '' : undefined)
    .attr('data-behind', choice.behind ? 'true' : undefined)
    .attr('aria-pressed', choice.pressed ? 'true' : 'false')
    .attr('aria-keyshortcuts', choice.index < 9 ? String(choice.index + 1) : undefined)
    .disabled(choice.disabled)
    .class(askCard.choice)
    .children(
      h.span
        .class(askCard.number)
        .attr('aria-hidden', 'true')
        .children(String(choice.index + 1)),
      h.span
        .class(askCard.body)
        .children(
          h.span.children(
            h.span.attr('data-part', 'choice-label').children(choice.label),
            choice.recommended && h.span.class(askCard.hint).attr('data-part', 'choice-recommended').children(' · recommended'),
          ),
          choice.hint.length > 0 && h.span.class(askCard.hint).children(...choice.hint),
        ),
    )

const editable = (target: EventTarget | null) =>
  target instanceof HTMLElement && (target.isContentEditable || target.closest('input, textarea, select, [contenteditable="true"]') !== null)

/**
 * The number keys 1 to 9 while nobody types, as the choice's index: a key belongs to the thread panel that holds the
 * focus, or to the page's first one when nothing does, so two panels never both answer; with two questions in one panel
 * they answer neither, since both show a 1. Mounted on the choices, which carry `data-ask-choices`.
 */
export const AskNumbers = Mount.makeStream('AskNumbers', { args: {} }, (element: Element) =>
  Stream.callback<number>(queue =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const page = element.ownerDocument
        const onKey = (event: KeyboardEvent) => {
          if (!/^[1-9]$/u.test(event.key) || event.metaKey || event.ctrlKey || event.altKey || event.repeat || event.defaultPrevented) return
          if (editable(event.target)) return
          const panel = element.closest('[data-thread-panel]')
          const active = page.activeElement
          const mine =
            active !== null && active !== page.body
              ? (panel ?? element).contains(active)
              : panel !== null && page.querySelector('[data-thread-panel]') === panel
          if (!mine || (panel ?? page).querySelectorAll('[data-ask-choices]').length !== 1) return
          event.preventDefault()
          Queue.offerUnsafe(queue, Number(event.key) - 1)
        }
        page.addEventListener('keydown', onKey)
        return () => page.removeEventListener('keydown', onKey)
      }),
      stop => Effect.sync(stop),
    ),
  ),
)
