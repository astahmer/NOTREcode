import type { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { classes } from '@notrecode/web-plugin/design'
import { ShellMessage, type ShellModel, type ToastAction } from './shell-model.ts'

/**
 * The page's one toast (`toasts.show`, `#toast`): what happened and the one action it offers. The shell draws it, so
 * every plugin's notice is visible wherever the page is — one host for the page, as the page dialog has one, drawn by the
 * view that outlives the control that raised it. The threads list raises the archive and saved-view notices and keeps the
 * batch bar; the toast itself is here.
 *
 * Its seat is the work area's last row (`coreRegionItems`, `shell.phoneNav`), so a phone reads it above its bottom bar,
 * past the composer card; a desktop's is fixed in the window's corner instead, over no control.
 *
 * It stays while the pointer or the focus rests on it (WCAG 2.2.1: the time is adjustable), and a toast with an action
 * gets longer, since there is something to read and then decide.
 */

/** What a raise says: what happened, and the action it declared (`null`: Dismiss alone). */
export interface ToastRaise {
  readonly aboveSheet?: boolean
  readonly message: string
  readonly action: ToastAction | null
}

/**
 * Whether the toast has to draw in the top layer above what the page has open: the thread context's sheet, or on a
 * phone any popover that is not a tooltip and not the toast itself (the account cards, a menu). A desktop keeps its
 * corner toast whatever opens. A phone marks its root with `data-phone-nav`, as the stylesheet's rules do.
 */
const aboveSheetOf = (doc: { readonly querySelector: (selector: string) => Element | null }): boolean =>
  doc.querySelector('[data-part="context-sheet-layer"][popover]') !== null ||
  (doc.querySelector(':root[data-phone-nav]') !== null && doc.querySelector(':popover-open:not([role="tooltip"]):not(#toast)') !== null)

/** The toast's own arithmetic and timing, beside its view: one home for what the update and the subscription share. */
export class ShellToast {
  static readonly aboveSheet = aboveSheetOf
  /** The toast a raise makes current, with the next id so an older timer never takes a newer toast away. */
  static readonly start = (model: ShellModel, input: ToastRaise): Pick<ShellModel, 'toast' | 'toastSeq'> => {
    const id = model.toastSeq + 1
    return { toast: { id, ...(input.aboveSheet ? { aboveSheet: true } : {}), message: input.message, action: input.action, held: false }, toastSeq: id }
  }

  /** How long a toast stays: five seconds, eight when it offers something to press. */
  static readonly time = (toast: { readonly action: ToastAction | null }) => (toast.action === null ? 5000 : 8000)

  /**
   * What losing the focus means for the toast. A move from one of its controls to another fires `focusout` first, whose
   * payload says the focus stayed `within` it, and then `focusin`. Read as "the focus left", that first event would
   * release a toast the person is still reading: its clock would start over, and a move it half-finished could let it
   * expire under them. So a `focusout` that stays within says nothing, and only leaving the toast — or the window losing
   * it — hands its whole time back (WCAG 2.2.1).
   */
  static readonly released = (event: { readonly within: boolean }): ShellMessage | undefined => (event.within ? undefined : ShellMessage.ReleasedToast())
}

const styles = {
  /**
   * The window's bottom corner on a desktop, just above the status bar, where it covers no control. A phone keeps it in
   * the work area's flow instead (`shellStyles.main` gives it no room to grow): above the composer card and the bottom
   * bar, so it never covers the send button nor the words being typed.
   */
  toast: css.class({
    position: 'fixed',
    right: '16px',
    bottom: '30px',
    zIndex: 60,
    display: 'flex',
    alignItems: 'center',
    gap: 2,
    maxWidth: 'min(560px, calc(100vw - 32px))',
    paddingBlock: 1,
    paddingInline: 1.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    boxShadow: 'popover',
    color: 'fg',
    fontSize: 'sm',
    // A notice raised over thread context must join the top layer without dimming the sheet again.
    '&[popover]': { position: 'fixed', inset: 'auto 0 0', width: 'auto' },
    '&:is(:root[data-phone-nav] *)[popover]:popover-open::backdrop': { backgroundColor: 'transparent', backdropFilter: 'none' },
    animation: 'rise 160ms var(--notre-ease-out) both',
    phone: { position: 'static', right: 'auto', bottom: 'auto', maxWidth: 'none', marginBlock: 1, marginInline: 2 },
  }),
  /** A longer message wraps: its last words are often what to do next, and a toast has no other place to read them. */
  details: css.class({ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: '40vh', overflowY: 'auto', userSelect: 'text' }),
  notice: css.class({ flexDirection: 'column', alignItems: 'stretch' }),
  line: css.class({ display: 'flex', alignItems: 'center', gap: 2 }),
  message: css.class({ minWidth: 0, overflowWrap: 'anywhere' }),
  /** Undo is what a toast is for: the accent's ink, so it reads before the message (toolbar council 2026-12-18). */
  action: css.class({ flex: 'none', color: 'accent-ink', fontWeight: 'semibold', touch: { minWidth: '44px', minHeight: '44px' } }),
  /** Dismiss is a thumb's target too, on the phone the toast is made for. */
  dismiss: css.class({ flex: 'none', touch: { minWidth: '44px', minHeight: '44px' } }),
}

/** The page's toast, or nothing: an empty `#toast` box would still take a corner of the window. */
export const toastView = (h: Html.H<ShellMessage>, model: ShellModel) => {
  const toast = model.toast
  if (toast === null) {
    const notice = model.stallNotice
    if (!notice) return null
    return h.div
      .attr('id', 'stall-notice')
      .class(classes(styles.toast, styles.notice))
      .children(
        h.div.class(styles.line).children(
          h.span.attr('role', 'status').class(styles.message).children('Page freeze recorded.'),
          h.button
            .attr('type', 'button')
            .attr('aria-expanded', String(notice.expanded))
            .class(classes(buttonClasses.ghostSm, styles.action))
            .on('click', ShellMessage.ToggledStall())
            .children(notice.expanded ? 'Hide report' : 'View report'),
          h.button.attr('type', 'button').class(classes(buttonClasses.ghostSm, styles.dismiss)).on('click', ShellMessage.DismissedStall()).children('Dismiss'),
        ),
        notice.expanded && h.div.class(styles.details).children(notice.text),
      )
  }
  const action = toast.action
  return (toast.aboveSheet ? h.div.popover('manual', true) : h.div)
    .attr('id', 'toast')
    .class(styles.toast)
    .attr('role', 'status')
    .attr('aria-live', 'polite')
    .attr('aria-atomic', 'true')
    .on('mouseenter', ShellMessage.HeldToast())
    .on('mouseleave', ShellMessage.ReleasedToast())
    .on('focusin', ShellMessage.HeldToast())
    .on('focusout', ShellToast.released)
    .children(
      h.span.class(styles.message).children(toast.message),
      action === null
        ? h.button
            .attr('type', 'button')
            .attr('id', 'toast-dismiss')
            .class(classes(buttonClasses.ghostSm, styles.dismiss))
            .on('click', ShellMessage.DismissedToast())
            .children('Dismiss')
        : h.button
            .attr('type', 'button')
            .attr('id', 'toast-undo')
            .attr('data-toast-action', action.command)
            .class(classes(buttonClasses.ghostSm, styles.action))
            .on('click', ShellMessage.RanToastAction())
            .children(action.label),
    )
}
