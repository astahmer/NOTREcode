import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Button, Popover } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { anchoredPanel } from '@notrecode/web-plugin/anchored-panel'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { composerRequest } from '@notrecode/web-plugin/composer-requests'
import { classes, phoneTargets, truncate } from '@notrecode/web-plugin/design'
import { describeError } from '@notrecode/web-plugin/errors'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { pageCommandId } from '@notrecode/web-plugin/palette-command'
import { settingLabel } from '@notrecode/web-plugin/settings-form/labels'
import { Effect, Schema } from 'effect'
import { SlotPlace, SlotWords } from '../slot-place.ts'

/**
 * A turn that waits for a free slot (`runs.maxRunningTurns`), where its thread shows it: `line` above the composer says the
 * whole sentence, `header` its short form ("5 ahead"; on a phone the ring alone, named for a screen reader). A press on
 * either says why the turn waits and what a person can do: let the thread go first, or change the limit. Its own module, so
 * only a thread with a turn in line loads it.
 */

export const SlotWaitMessage = UiSchema.TaggedEnum({
  Clicked: {},
  Closed: {},
  /** Marks the thread to go first, or takes the mark off (`runs.goesFirst`). */
  ClickedFirst: { first: Schema.Boolean },
  Marked: { first: Schema.Boolean },
  Failed: { message: Schema.String },
  ClickedLimit: {},
  Opened: {},
})

export class MarkFirst extends Command.Service<MarkFirst>()('slot-wait/MarkFirst', {
  args: { threadId: Schema.String, first: Schema.Boolean },
  success: SlotWaitMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ first, threadId }) =>
        client.invokeById('config.set', { key: 'runs.goesFirst', value: first, scope: 'thread', thread: threadId }).pipe(
          Effect.as(SlotWaitMessage.Marked({ first })),
          Effect.catch(error => Effect.succeed(SlotWaitMessage.Failed({ message: describeError(error) }))),
        )
    }),
  )
}

/** Opens the setting itself, in Settings: the limit is the installation's, so it is not changed from one thread's line. */
export class OpenLimit extends Command.Service<OpenLimit>()('slot-wait/OpenLimit', { args: {}, success: SlotWaitMessage }) {
  static readonly layer = this.toLayer(
    Effect.succeed(() =>
      Effect.sync(() => {
        composerRequest({
          _tag: 'RunPage',
          command: { id: pageCommandId('settings.section'), input: { section: 'general', query: limitKey } },
        })
        return SlotWaitMessage.Opened()
      }),
    ),
  )
}

const ring = { flex: 'none', boxSizing: 'border-box', borderWidth: '1.5px', borderStyle: 'solid', borderColor: 'fg-muted', borderRadius: 'round' } as const

const trigger = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 0.75,
  minWidth: 0,
  margin: 0,
  paddingBlock: 0.25,
  paddingInline: 0.75,
  borderWidth: 0,
  borderRadius: 'sm',
  backgroundColor: 'transparent',
  color: 'fg',
  textAlign: 'start',
  cursor: 'pointer',
  _hover: { backgroundColor: 'bg-hover' },
  _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
  phone: { minWidth: 'tap', minHeight: 'tap' },
} as const

const styles = {
  root: css.class({ display: 'inline-flex', minWidth: 0, maxWidth: '100%' }),
  line: css.class(trigger, { fontSize: 'sm', fontWeight: 'medium' }),
  header: css.class(trigger, { fontSize: 'xs', phone: { justifyContent: 'center' } }),
  /** Not started, so hollow where a turn at work is filled. */
  ring: css.class(ring, { width: '9px', height: '9px' }),
  chevron: css.class({ flex: 'none', width: '12px', height: '12px', color: 'fg-muted' }),
  words: css.class({ minWidth: 0, fontVariantNumeric: 'tabular-nums' }),
  // A phone header has no room for the words: the button's name says them.
  headerWords: css.class({ fontVariantNumeric: 'tabular-nums', phone: { display: 'none' } }),
  text: css.class({ margin: 0, fontSize: 'sm', color: 'fg', lineHeight: 'normal' }),
  note: css.class({ margin: 0, fontSize: 'xs', color: 'fg-muted' }),
  error: css.class({ margin: 0, fontSize: 'xs', color: 'danger-ink' }),
}

const SlotWaitProps = Schema.Struct({
  variant: Schema.Literals(['line', 'header']),
  /** The trigger's element id, scoped by the caller: two panels of one thread each have their own. */
  id: Schema.String,
  threadId: Schema.String,
  place: SlotPlace,
})

const Model = Schema.Struct({
  open: Schema.Boolean,
  busy: Schema.Boolean,
  error: Schema.String,
  /** What this panel just set, ahead of the next read of the line; null once it is closed. */
  marked: Schema.NullOr(Schema.Boolean),
})

const limitKey = 'runs.maxRunningTurns'
const limitName = settingLabel(limitKey)
const slotMeaning = 'A turn takes a slot while it runs or waits for an approval.'

const plural = (count: number, one: string, many: string) => (count === 1 ? `1 ${one}` : `${count} ${many}`)

/** What a slot is, so why more slots can be taken than turns run, and the setting that limits them by its name in Settings. */
const why = ({ limit, working }: SlotPlace): string =>
  limit === undefined
    ? `${slotMeaning} ${plural(working, 'is', 'are')} taken now (setting: ${limitName}).`
    : `${slotMeaning} At most ${limit} at once here (setting: ${limitName}).`

const then = ({ at }: SlotPlace): string =>
  at <= 1
    ? 'This turn is next: it starts by itself when one ends.'
    : `${plural(at - 1, 'turn starts', 'turns start')} before this one. It starts by itself when its place comes.`

export const SlotWait = Html.component({ name: 'SlotWait', props: SlotWaitProps, model: Model, message: SlotWaitMessage })
  .make({
    init: $ => $.set({ open: false, busy: false, error: '', marked: null }),
    update: {
      Clicked: $ => $.evolve({ open: !$.model.open, error: '', marked: null }),
      Closed: $ => $.evolve({ open: false }),
      ClickedFirst: ($, { first }) => ($.model.busy ? $ : $.evolve({ busy: true, error: '' }).run(MarkFirst.make({ threadId: $.props.threadId, first }))),
      Marked: ($, { first }) => $.evolve({ busy: false, marked: first }),
      Failed: ($, { message }) => $.evolve({ busy: false, error: message }),
      ClickedLimit: $ => $.evolve({ open: false }).run(OpenLimit.make()),
      Opened: $ => $,
    },
    view: (h, model) => {
      const { id, place, variant } = h.props
      const sentence = SlotWords.sentence(place)
      const first = model.marked ?? place.first
      return Popover(h, {
        key: 'slot-wait',
        props: {
          open: model.open,
          triggerId: id,
          side: variant === 'line' ? 'top' : 'bottom',
          align: variant === 'line' ? 'start' : 'end',
          sideOffset: 6,
          collisionPadding: 8,
          collisionAvoidance: { side: 'flip', align: 'shift', fallbackAxisSide: 'none' },
        },
        onEmit: { RequestedOpen: () => SlotWaitMessage.Clicked(), RequestedClose: () => SlotWaitMessage.Closed(), Settled: () => undefined },
        view: popover => {
          const portal = popover.portal(h.dialog)
          return h.span.class(styles.root).children(
            popover.trigger({
              element: h.button
                .attr('type', 'button')
                .attr('id', id)
                .class(variant === 'line' ? styles.line : styles.header)
                .attr('data-slot-wait', variant)
                .attr('aria-label', sentence)
                .children(
                  h.span.class(styles.ring).attr('aria-hidden', 'true'),
                  variant === 'line'
                    ? h.span.class(styles.words).children(sentence)
                    : h.span.class(classes(styles.headerWords, truncate)).children(SlotWords.short(place)),
                  variant === 'line' && h.span.class(classes(iconMasks.chevronDown, styles.chevron)).attr('aria-hidden', 'true'),
                ),
            }),
            !(portal === undefined || !model.open) &&
              portal.children(
                popover.backdrop(h.div.class(anchoredPanel.layer)),
                popover.positioner(h.div.class(anchoredPanel.positioner)).children(
                  popover
                    .popup(h.div.class(classes(anchoredPanel.popup, phoneTargets)))
                    .attr('data-slot-wait', 'why')
                    .attr('aria-label', 'Why this turn waits')
                    .attr('aria-busy', String(model.busy))
                    .children(
                      h.div.class(anchoredPanel.header).children(h.h2.class(anchoredPanel.title).children('Why this turn waits')),
                      h.div.class(anchoredPanel.body).children(
                        h.p.class(styles.text).children(why(place)),
                        h.p.class(styles.text).children(then(place)),
                        h.p
                          .class(styles.note)
                          .attr('role', 'status')
                          .children(
                            first
                              ? 'This thread goes first: its turns start before those of other threads, now and later.'
                              : 'Going first moves this turn up at once. It stays on for this thread until you disable it.',
                          ),
                        model.error === '' ? [] : h.p.class(styles.error).attr('role', 'alert').children(model.error),
                      ),
                      h.div.class(anchoredPanel.footer).children(
                        Button(h, { props: { type: 'button' }, onPress: SlotWaitMessage.ClickedLimit() })
                          .attr('data-slot-wait', 'limit')
                          .class(buttonClasses.ghostSm)
                          .children('Change the limit…'),
                        Button(h, { props: { type: 'button', disabled: model.busy }, onPress: SlotWaitMessage.ClickedFirst({ first: !first }) })
                          .attr('data-slot-wait', 'first')
                          .class(first ? buttonClasses.secondarySm : buttonClasses.primarySm)
                          .children(first ? 'Stop going first' : 'Let this thread go first'),
                      ),
                    ),
                ),
              ),
          )
        },
      })
    },
  })
  .pipe(Component.provide([MarkFirst.layer, OpenLimit.layer], { local: true }))
