import { Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Combobox } from '@effect/ui-kit'
import { classes, inlineError, truncate } from '@notrecode/web-plugin/design'
import { closeButton, dialogClasses } from '@notrecode/web-plugin/dialog-chrome'
import { describeError } from '@notrecode/web-plugin/errors'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { css } from '@notrecode/design/css'
import { Effect, Schema, Stream } from 'effect'
import { KernelClient } from '@notrecode/web-plugin/client'
import { threadsList } from '../contracts.ts'
import { fuzzyRank } from './fuzzy.ts'

/**
 * The dialog a queued message's row opens to move it to another thread (`agent.queue.transfer`): every other thread the
 * caller can list, ranked by `fuzzyRank` as the person types, each row naming its project's last folder. A pick answers
 * the chosen thread's id; Escape, the close button or a press outside closes without a change.
 */

const PickerThread = Schema.Struct({ id: Schema.String, title: Schema.String, project: Schema.NullOr(Schema.String) })

const PickerProps = Schema.Struct({ threadId: Schema.String, id: Schema.String })

const QueueThreadPickerEvents = UiSchema.TaggedEnum({
  Chosen: { toThreadId: Schema.String },
  Closed: {},
})

const PickerMessage = UiSchema.TaggedEnum({
  Loaded: { threads: Schema.Array(PickerThread) },
  Failed: { message: Schema.String },
  Typed: { value: Schema.String },
  Picked: { value: Schema.String },
  Cancelled: {},
})

const PickerModel = Schema.Struct({
  loaded: Schema.Boolean,
  threads: Schema.Array(PickerThread),
  query: Schema.String,
  error: Schema.String,
})

/** The threads a person may move a message to: the first page of `threads.list`, most recently updated first. */
const watchThreads = (_: readonly [string]) =>
  Stream.fromEffect(
    KernelClient.use(client =>
      client.invoke(threadsList, { limit: 100 }).pipe(
        Effect.map(listed =>
          PickerMessage.Loaded({
            threads: listed.threads.map(thread => ({ id: thread.id, title: thread.title, project: thread.project })),
          }),
        ),
        Effect.catch(error => Effect.succeed(PickerMessage.Failed({ message: describeError(error) }))),
      ),
    ),
  )

/** A project's last folder, the muted detail beside a thread's title (`''` when it has none). */
const projectTail = (project: string | null) => {
  if (project === null || project === '') return ''
  return (
    project
      .split('/')
      .filter(segment => segment !== '')
      .at(-1) ?? project
  )
}

const styles = {
  searchBox: css.class({ position: 'relative', flex: 'none', color: 'fg-subtle' }),
  searchIcon: css.class({ position: 'absolute', top: 0, bottom: 0, left: '10px', display: 'flex', alignItems: 'center', pointerEvents: 'none' }),
  search: css.class({
    boxSizing: 'border-box',
    width: '100%',
    height: '32px',
    paddingBlock: 0,
    paddingRight: 1.25,
    paddingLeft: 4,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg',
    color: 'fg',
    font: 'inherit',
    fontSize: 'md',
    appearance: 'none',
    outline: 'none',
    _focusVisible: { borderColor: 'focus' },
    phone: { height: '44px', fontSize: 'lg' },
  }),
  list: css.class({ display: 'flex', flexDirection: 'column', gap: 'px', minHeight: 0, maxHeight: 'min(360px, 50dvh)', overflowY: 'auto' }),
  entry: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1.25,
    minHeight: '32px',
    paddingInline: 1.25,
    borderRadius: 'md',
    fontSize: 'sm',
    cursor: 'pointer',
    userSelect: 'none',
    outline: 'none',
    '&[data-highlighted]': { backgroundColor: 'bg-hover' },
    phone: { minHeight: '44px' },
  }),
  label: css.class({ flex: 1, minWidth: 0 }),
  detail: css.class({ flex: 'none', maxWidth: '45%', color: 'fg-subtle', fontSize: 'xs' }),
  note: css.class({ margin: 0, color: 'fg-subtle', fontSize: 'sm' }),
}

const PickerDef = Html.component({ name: 'QueueThreadPicker', props: PickerProps, model: PickerModel, message: PickerMessage, events: QueueThreadPickerEvents })

export const QueueThreadPicker = PickerDef.make({
  init: $ => $.set({ loaded: false, threads: [], query: '', error: '' }),
  subscriptions: $ => [Subscription.make('queue-threads', [$.props.threadId] as const, watchThreads)],
  update: {
    Loaded: ($, { threads }) => $.evolve({ threads: [...threads], loaded: true, error: '' }),
    Failed: ($, { message }) => $.evolve({ loaded: true, error: message }),
    Typed: ($, { value }) => $.evolve({ query: value }),
    Picked: ($, { value }) => $.emit(QueueThreadPickerEvents.Chosen({ toThreadId: value })),
    Cancelled: $ => $.emit(QueueThreadPickerEvents.Closed()),
  },
  view: (h, model) => {
    const others = model.threads.filter(thread => thread.id !== h.props.threadId)
    const ranked = fuzzyRank(
      others,
      model.query,
      thread => thread.title,
      thread => thread.title,
    )
    const items = ranked.map(thread => ({ value: thread.id, label: thread.title }))
    const inputId = `queue-thread-picker-${h.props.threadId}`
    return Combobox(h, {
      key: `queue-thread-picker-${h.props.id}`,
      props: {
        open: true,
        inputValue: model.query,
        items,
        value: null,
        filter: 'none',
        inline: true,
        autoHighlight: true,
        id: inputId,
      },
      onEmit: {
        RequestedOpen: () => undefined,
        RequestedClose: () => PickerMessage.Cancelled(),
        Picked: ({ value }) => {
          const picked = Array.isArray(value) ? value.at(-1) : value
          return typeof picked === 'string' ? PickerMessage.Picked({ value: picked }) : undefined
        },
        RequestedInputValue: ({ inputValue, reason }) => (reason === 'input-change' ? PickerMessage.Typed({ value: inputValue }) : undefined),
        Highlighted: () => undefined,
        Settled: () => undefined,
      },
      view: combobox =>
        h.div
          .class(dialogClasses.layer)
          .attr('data-part', 'queue-transfer')
          .children(
            h.div.class(dialogClasses.backdrop).attr('aria-hidden', 'true').on('click', PickerMessage.Cancelled()),
            h.div
              .class(dialogClasses.sheet)
              .attr('role', 'dialog')
              .attr('aria-modal', 'true')
              .attr('aria-label', 'Move to thread')
              .attr('data-row', h.props.id)
              .on('keydown', ({ key }) => (key === 'Escape' ? PickerMessage.Cancelled() : undefined))
              .children(
                h.div
                  .class(dialogClasses.head)
                  .children(h.h2.class(dialogClasses.title).children('Move to thread'), closeButton(h, { onPress: PickerMessage.Cancelled(), label: 'Close' })),
                h.div
                  .class(styles.searchBox)
                  .children(
                    h.span.class(styles.searchIcon).children(h.span.class(iconMasks.search).attr('aria-hidden', 'true')),
                    combobox
                      .input(h.input)
                      .attr('id', inputId)
                      .attr('aria-label', 'Search threads')
                      .attr('placeholder', 'Search threads…')
                      .attr('autocomplete', 'off')
                      .attr('spellcheck', 'false')
                      .class(styles.search),
                  ),
                combobox.list(h.div.class(styles.list)).children(
                  ...ranked.map(thread => {
                    const detail = projectTail(thread.project)
                    return combobox
                      .item({ element: h.div, value: thread.id })
                      .class(styles.entry)
                      .attr('data-thread-option', thread.id)
                      .children(
                        h.span.class(classes(styles.label, truncate)).children(thread.title),
                        detail !== '' && h.span.class(classes(styles.detail, truncate)).children(detail),
                      )
                  }),
                ),
                ranked.length === 0 &&
                  h.p
                    .class(model.error === '' ? styles.note : inlineError)
                    .attr('role', model.error === '' ? undefined : 'alert')
                    .children(model.error !== '' ? model.error : !model.loaded ? 'Reading threads…' : 'No other thread to move it to.'),
              ),
          ),
    })
  },
})
