import type { Html } from '@effect/ui/html'
import { Dialog } from '@effect/ui-kit'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { closeButton, dialogClasses } from '@notrecode/web-plugin/dialog-chrome'
import { describeRelativeAge, RelativeTime } from '../components/relative-time.ts'
import { css } from '@notrecode/design/css'
import { PullRequestDetailPanelMessage } from '../pull-request-detail/pull-request-detail-panel-message.ts'
import { choiceListClasses } from '../pull-requests/choice-list.ts'
import { MoveFocusWithArrows } from '../pull-requests/move-focus-with-arrows.ts'
import { HandoffMessage } from './handoff-message.ts'
import { handoffThreadLabelOf } from './handoff-state.ts'
import type { HandoffChooser } from './handoff-state.ts'

type H = Html.H<PullRequestDetailPanelMessage>

const styles = {
  content: css.class({ display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0, maxWidth: '100%' }),
}

export const HandoffChooserDialog = (h: H, options: { readonly chooser: HandoffChooser; readonly nowMillis: number }) => {
  const { chooser, nowMillis } = options
  const cancel = PullRequestDetailPanelMessage.GotHandoffMessage({ message: HandoffMessage.CancelledChooser() })
  return Dialog(h, {
    key: 'pull-request-handoff-chooser',
    props: { open: true, id: 'pull-request-handoff-chooser' },
    onEmit: { RequestedOpen: () => undefined, RequestedClose: () => cancel, Settled: () => undefined },
    view: kitDialog =>
      h.div.attr('data-pr-handoff-chooser', '').children(
        kitDialog.portal(h.dialog)?.children(
          kitDialog.backdrop(h.div.class(dialogClasses.backdrop)),
          kitDialog.viewport(h.div.class(dialogClasses.layer)).children(
            kitDialog.popup(h.div.class(dialogClasses.sheet)).children(
              h.div
                .class(dialogClasses.head)
                .children(kitDialog.title(h.h2.class(dialogClasses.title)).children('Choose a thread'), closeButton(h, { onPress: cancel })),
              h.div.class(styles.content).children(
                h.ul
                  .class(choiceListClasses.list)
                  .attr('aria-label', 'Linked threads')
                  .onMount(MoveFocusWithArrows({}))
                  .children(
                    chooser.threads.map((thread, index) => {
                      const name = handoffThreadLabelOf(thread.title, 'Untitled thread', false)
                      const pick = h.button
                        .key(thread.threadId)
                        .attr('type', 'button')
                        .class(choiceListClasses.choice)
                        .attr('data-pr-handoff-thread', thread.threadId)
                        .attr('aria-label', `${name}, linked ${describeRelativeAge(thread.linkedAt.epochMilliseconds, nowMillis).spoken}`)
                        .on('click', PullRequestDetailPanelMessage.GotHandoffMessage({ message: HandoffMessage.PickedThread({ threadId: thread.threadId }) }))
                        .children(
                          h.span.class(choiceListClasses.name).children(name),
                          RelativeTime(h, { atMillis: thread.linkedAt.epochMilliseconds, nowMillis, verb: 'Linked' }),
                        )
                      return h.li.key(thread.threadId).children(index === 0 ? kitDialog.initialFocus(pick) : pick)
                    }),
                  ),
                h.div
                  .class(dialogClasses.actions)
                  .children(h.button.attr('type', 'button').class(buttonClasses.secondarySm).on('click', cancel).children('Cancel')),
              ),
            ),
          ),
        ),
      ),
  })
}
