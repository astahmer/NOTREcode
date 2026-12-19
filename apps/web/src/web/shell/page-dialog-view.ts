import { Mount, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { AlertDialog, type AlertDialogParts, Dialog } from '@effect/ui-kit'
import { DialogChoice } from '@notrecode/ui-control/dialog'
import { Effect, Schema } from 'effect'
import { classes, phoneTargets } from '@notrecode/web-plugin/design'
import { css } from '@notrecode/design/css'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'

/**
 * The page dialog's frame (DSH's confirm): the question a plugin or a view asked through `PageDialog`, its words, and
 * Cancel then the request's choices, the caret on Cancel. As DSH: a question with a destructive choice is an alert dialog
 * (a press outside asks nothing; Cancel or Escape answers `cancel`); any other is a plain dialog, which a press outside
 * or Escape dismisses as `cancel`. A phone draws either as a bottom sheet with 44 px answers.
 *
 * A child of the shell root and a chunk of its own: it draws with the first question, so `@effect/ui-kit`'s dialog
 * machinery stays out of the entry (`test/bundle-budget.test.ts`). It stays mounted after it settles, so the closing
 * frame keeps its words and hands the focus back to what opened it. The body is plain text: never Markdown or HTML.
 */

const PageDialogProps = Schema.Struct({
  open: Schema.Boolean,
  title: Schema.String,
  body: Schema.String,
  cancelLabel: Schema.String,
  choices: Schema.Array(DialogChoice),
})

const FrameKind = Schema.Literals(['alert', 'plain'])

const PageDialogMessage = UiSchema.TaggedEnum({ Answered: { choice: Schema.String }, Connected: { kind: FrameKind } })

/** What a person answered; the shell checks it against the open dialog and settles it as a person's answer. */
const PageDialogEvents = UiSchema.TaggedEnum({ Answered: { choice: Schema.String } })

const tones = { default: buttonClasses.secondary, primary: buttonClasses.primary, danger: buttonClasses.danger } satisfies Record<DialogChoice['tone'], string>

const styles = {
  viewport: css.class({ position: 'fixed', inset: 0, display: 'grid', placeItems: 'center', phone: { alignItems: 'end' } }),
  backdrop: css.class({ position: 'fixed', inset: 0, backgroundColor: 'backdrop' }),
  popup: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1.5,
    boxSizing: 'border-box',
    width: 'min(28rem, calc(100vw - 2rem))',
    padding: 3,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'xl',
    backgroundColor: 'bg-raised',
    boxShadow: 'palette',
    // A phone's question is a sheet on the bottom edge, where the thumb already is.
    phone: {
      width: '100vw',
      borderBottomWidth: 0,
      borderBottomLeftRadius: 0,
      borderBottomRightRadius: 0,
      $raw: { paddingBottom: 'max(24px, env(safe-area-inset-bottom))' },
    },
  }),
  content: css.class({ display: 'contents' }),
  title: css.class({ margin: 0, fontSize: 'lg', fontWeight: 'semibold', color: 'fg' }),
  body: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }),
  actions: css.class({
    display: 'flex',
    justifyContent: 'flex-end',
    gap: 1,
    marginTop: 0.5,
    phone: { flexDirection: 'column-reverse', '& > button': { width: '100%' } },
  }),
}

/**
 * The kit hides everything outside an opening dialog from assistive tech, and it does so as the dialog's frame mounts,
 * before the frame is in the page: a frame that mounts already open hides itself too. The frame stays mounted while
 * closed and opens once the frame of its kind is in the page.
 */
const FrameConnected = Mount.make('PageDialogFrameConnected', { args: {} }, (node: HTMLElement) =>
  Effect.gen(function* () {
    while (!node.isConnected) yield* Effect.yieldNow
  }),
)

const PageDialogDef = Html.component({
  name: 'PageDialog',
  props: PageDialogProps,
  model: Schema.NullOr(FrameKind),
  message: PageDialogMessage,
  events: PageDialogEvents,
})

export const PageDialogView = PageDialogDef.make({
  init: () => null,
  update: {
    Answered: ($, { choice }) => $.emit(PageDialogEvents.Answered({ choice })),
    Connected: ($, { kind }) => $.set(kind),
  },
  view: (h, drawn) => {
    const kind = h.props.choices.some(choice => choice.tone === 'danger') ? 'alert' : 'plain'
    const options = {
      props: { open: h.props.open && drawn === kind, id: 'page-dialog-frame', keepMounted: true },
      onEmit: {
        RequestedOpen: () => undefined,
        RequestedClose: () => PageDialogMessage.Answered({ choice: 'cancel' }),
        Settled: () => undefined,
      },
      view: (dialog: AlertDialogParts) =>
        h.div
          .attr('data-page-dialog', '')
          .onMount(FrameConnected({}).pipe(Mount.map(() => PageDialogMessage.Connected({ kind }))))
          .children(
            dialog.portal(h.dialog)?.children(
              dialog.backdrop(h.div.class(styles.backdrop)),
              dialog.viewport(h.div.class(styles.viewport)).children(
                dialog.popup(h.div.class(classes(styles.popup, phoneTargets))).children(
                  // The popup's id is the dialog's own (its title and description point at it): the page's handle is this box.
                  h.div
                    .attr('id', 'page-dialog')
                    .class(styles.content)
                    .children(
                      dialog.title(h.h2.class(styles.title)).children(h.props.title),
                      ...(h.props.body === '' ? [] : [dialog.description(h.p.class(styles.body)).children(h.props.body)]),
                      h.div.class(styles.actions).children(
                        dialog
                          .initialFocus(h.button)
                          .attr('type', 'button')
                          .attr('id', 'page-dialog-cancel')
                          .class(buttonClasses.secondary)
                          .on('click', PageDialogMessage.Answered({ choice: 'cancel' }))
                          .children(h.props.cancelLabel),
                        ...h.props.choices.map(choice =>
                          h.button
                            .key(choice.id)
                            .attr('type', 'button')
                            .attr('id', `page-dialog-${choice.id}`)
                            .attr('data-tone', choice.tone)
                            .class(tones[choice.tone])
                            .on('click', PageDialogMessage.Answered({ choice: choice.id }))
                            .children(choice.label),
                        ),
                      ),
                    ),
                ),
              ),
            ),
          ),
    }
    return kind === 'alert' ? AlertDialog(h, options) : Dialog(h, options)
  },
})
