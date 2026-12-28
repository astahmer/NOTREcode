import { Mount, type View } from '@effect/ui'
import type { Html } from '@effect/ui/html'
import { type AlertDialogParts, Dialog } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { fileDrop, fileInput } from '@notrecode/threads/web/answer-files'

/**
 * The window a question is looked at in when its card is too small for it: over the whole page, in the top layer, with one
 * bar. The visual review (`visual-review.ts`) and a question opened large (`question-large.ts`) are both drawn in it, so
 * they open, close and read the same.
 */
export const windowStyles = {
  viewport: css.class({ position: 'fixed', inset: 0, zIndex: 100, display: 'flex' }),
  popup: css.class({
    // Drawn inside a thread's pane, over the page: what folds by the pane's width asks this box, not that pane.
    containerType: 'inline-size',
    flex: '1 1 auto',
    minWidth: 0,
    display: 'flex',
    flexDirection: 'column',
    backgroundColor: 'bg',
    color: 'fg',
    outline: 'none',
    $raw: { paddingBottom: 'env(safe-area-inset-bottom, 0px)', paddingTop: 'env(safe-area-inset-top, 0px)' },
  }),
  bar: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    flex: 'none',
    minHeight: '48px',
    paddingInline: 1.5,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
    phone: { paddingInline: 0.5, gap: 0.5 },
  }),
  /** The key a button answers to, in the button; gone where there is no keyboard. */
  key: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    boxSizing: 'border-box',
    minWidth: '16px',
    height: '16px',
    paddingInline: 0.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'currentColor',
    borderRadius: 'xs',
    fontSize: '2xs',
    lineHeight: 'none',
    opacity: 0.6,
    phone: { display: 'none' },
    touch: { display: 'none' },
  }),
} as const

export const windowView = <M>(
  h: Html.H<M>,
  options: {
    readonly id: string
    /** Names what is open, for a script or a test: `data-visual-review`, `data-question-window`. */
    readonly marker: string
    readonly name: string
    /** Escape, or whatever else asks the window to close. */
    readonly closed: M
    /** Files pasted or dropped anywhere in the window, and whether some are being dragged over it. */
    readonly files?: { readonly added: (files: ReadonlyArray<File>) => M; readonly over: (over: boolean) => M } | undefined
    readonly body: (dialog: AlertDialogParts) => View.Children<M>
  },
) => {
  const viewport = h.div.class(windowStyles.viewport).attr('data-review-viewport', '')
  const { files } = options
  const taking =
    files === undefined
      ? viewport
      : viewport
          .onMount(fileInput({}).pipe(Mount.map(files.added)))
          .dropTarget(fileDrop)
          .on('dragenter', files.over(true))
          .on('dragleave', files.over(false))
          .on('drop', ({ files: dropped }) => files.added(dropped))

  return Dialog(h, {
    props: { open: true, id: options.id },
    onEmit: { RequestedOpen: () => undefined, RequestedClose: () => options.closed, Settled: () => undefined },
    view: (dialog: AlertDialogParts) =>
      h.div
        .attr(options.marker, options.name)
        .children(
          dialog
            .portal(h.dialog)
            ?.children(dialog.viewport(taking).children(dialog.popup(h.div.class(windowStyles.popup)).children(...[options.body(dialog)].flat()))),
        ),
  })
}
