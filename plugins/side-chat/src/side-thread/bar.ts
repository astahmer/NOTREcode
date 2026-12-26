import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { sideChatLinkKind } from '../contracts.ts'
import { threadsList } from '@notrecode/threads/contracts'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes, truncate } from '@notrecode/web-plugin/design'
import { describeError } from '@notrecode/web-plugin/errors'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { Menu, type MenuParts } from '@notrecode/web-plugin/menu'
import { PaletteCommand, pageCommandId } from '@notrecode/web-plugin/palette-command'
import { SideThreadBarEvents, SideThreadBarProps } from '@notrecode/web-plugin/side-thread'
import { Effect, Schema } from 'effect'

/**
 * The end of a side chat's header: the thread's other side chats, a new one, what can be done with this one, and Close.
 * Every press is a `page.thread.side.*` command, the one an agent or the palette runs. The page loads it with
 * the first side chat, so ui-kit's Menu and the threads' Schemas stay out of its entry.
 */

const Listed = Schema.Struct({ id: Schema.String, title: Schema.String })

const SideChatBarModel = Schema.Struct({
  menu: Schema.Literals(['', 'list', 'more']),
  /** The thread's side chats, read as the list opens; null until the first answer. */
  chats: Schema.NullOr(Schema.Array(Listed)),
  /** Why the list could not be read; `''` when it could. */
  failure: Schema.String,
})

const SideChatBarMessage = UiSchema.TaggedEnum({
  Toggled: { menu: Schema.Literals(['', 'list', 'more']) },
  Listed: { chats: Schema.Array(Listed) },
  ListFailed: { reason: Schema.String },
  Picked: { value: Schema.String },
  Pressed: { command: PaletteCommand },
})
type SideChatBarMessage = typeof SideChatBarMessage.Type

class ListSideChats extends Command.Service<ListSideChats>()('side-chat-bar/ListSideChats', {
  args: { main: Schema.String },
  success: SideChatBarMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ main }) =>
        client.invoke(threadsList, { parent: main, linkKind: sideChatLinkKind, limit: 200 }).pipe(
          Effect.map(page => SideChatBarMessage.Listed({ chats: page.threads.map(thread => ({ id: thread.id, title: thread.title })) })),
          Effect.catch(error => Effect.succeed(SideChatBarMessage.ListFailed({ reason: describeError(error) }))),
        )
    }),
  )
}

const styles = {
  bar: css.class({ display: 'flex', alignItems: 'center', gap: 0.5, flexShrink: 0 }),
  icon: css.class({ width: '16px', height: '16px' }),
  // Hidden until the kit has measured its anchor, so it never flashes at the page's corner.
  positioner: css.class({
    margin: 0,
    padding: 0,
    border: 0,
    backgroundColor: 'transparent',
    overflow: 'visible',
    zIndex: 30,
    '&:not([style*="--anchor-width"])': { opacity: 0, pointerEvents: 'none' },
  }),
  popup: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 'px',
    minWidth: '220px',
    maxWidth: 'min(340px, 90vw)',
    maxHeight: 'min(420px, 70vh)',
    overflowY: 'auto',
    padding: 0.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    color: 'fg',
    boxShadow: 'popover',
    outline: 'none',
  }),
  note: css.class({ paddingInline: 1.25, paddingBlock: 0.5, fontSize: 'xs', color: 'fg-muted' }),
  entry: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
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
  mark: css.class({ width: '14px', height: '14px', flexShrink: 0, '[aria-current="false"] > &': { visibility: 'hidden' } }),
  label: css.class({ flex: 1, minWidth: 0 }),
}

const SideChatBarDef = Html.component({
  name: 'SideChatBar',
  props: SideThreadBarProps,
  model: SideChatBarModel,
  message: SideChatBarMessage,
  events: SideThreadBarEvents,
})

type H = Html.H<SideChatBarMessage>

const run = (command: string, input: PaletteCommand['input'] = {}) => ({ id: pageCommandId(command), input })

/** One entry of a menu: what it says, its icon, and the command it runs. */
interface Entry {
  readonly value: string
  readonly label: string
  readonly icon: string
  readonly here?: boolean
  readonly command: PaletteCommand
}

/** What ⋯ offers for this side chat. */
const actionsOf = (props: SideThreadBarProps): ReadonlyArray<Entry> => [
  { value: 'new', label: 'New side chat', icon: iconMasks.plus, command: run('thread.side.open', { threadId: props.main, new: true }) },
  { value: 'rename', label: 'Rename', icon: iconMasks.pencil, command: run('thread.side.rename', { threadId: props.main }) },
  {
    value: 'history',
    label: props.shared ? 'Hide shared history' : 'Show shared history',
    icon: iconMasks.clock,
    command: run('thread.side.history', { threadId: props.main, shown: !props.shared }),
  },
  { value: 'discard', label: 'Discard', icon: iconMasks.archive, command: run('thread.side.discard', { threadId: props.main }) },
]

const chatsOf = (props: SideThreadBarProps, chats: ReadonlyArray<typeof Listed.Type>): ReadonlyArray<Entry> =>
  chats.map(chat => ({
    value: chat.id,
    label: chat.title,
    icon: iconMasks.check,
    here: chat.id === props.side,
    command: run('thread.side.open', { threadId: props.main, side: chat.id }),
  }))

const entriesOf = (props: SideThreadBarProps, model: typeof SideChatBarModel.Type) => {
  if (model.menu === 'more') return actionsOf(props)
  return model.menu === 'list' ? chatsOf(props, model.chats ?? []) : []
}

const menuView = (h: H, props: SideThreadBarProps, model: typeof SideChatBarModel.Type, anchor: string) => {
  const entries = entriesOf(props, model)
  const note = model.failure === '' ? 'Loading…' : `Could not read the side chats: ${model.failure}. Close this list and open it again.`

  return Menu(h, {
    key: `side-chat-menu:${model.menu}`,
    props: {
      open: true,
      id: `${anchor}-popup`,
      triggerId: anchor,
      anchor,
      items: entries.map(entry => ({ value: entry.value, label: entry.label })),
      side: 'bottom',
      align: 'end',
    },
    onEmit: {
      Picked: ({ value }) => SideChatBarMessage.Picked({ value }),
      Highlighted: () => undefined,
      RequestedQuery: () => undefined,
      Settled: () => undefined,
      RequestedOpen: () => undefined,
      RequestedClose: () => SideChatBarMessage.Toggled({ menu: '' }),
    },
    view: (menu: MenuParts) =>
      menu.positioner(h.div.class(styles.positioner)).children(
        menu
          .popup(h.div.class(styles.popup))
          .attr('aria-label', model.menu === 'list' ? 'Side chats of this thread' : 'Side chat')
          .attr('data-side-chat-menu', model.menu)
          .children(
            model.menu === 'list' && model.chats === null && h.div.class(styles.note).attr('role', 'status').children(note),
            ...entries.map(entry =>
              menu
                .item({ element: h.div, value: entry.value })
                .class(styles.entry)
                .attr('aria-current', entry.here === undefined ? undefined : String(entry.here))
                .children(
                  h.span.class(classes(entry.icon, styles.mark)).attr('aria-hidden', 'true'),
                  h.span.class(classes(styles.label, truncate)).children(entry.label),
                ),
            ),
          ),
      ),
  })
}

const SideChatBarNoDeps = SideChatBarDef.make({
  init: $ => $.set({ menu: '', chats: null, failure: '' }),
  update: {
    Toggled: ($, { menu }) => {
      if (menu !== 'list') return $.set({ ...$.model, menu })
      // The last answer stays on screen while the list is read again.
      return $.set({ ...$.model, menu, failure: '' }).run(ListSideChats.make({ main: $.props.main }))
    },
    Listed: ($, { chats }) => $.set({ ...$.model, chats, failure: '' }),
    ListFailed: ($, { reason }) => $.set({ ...$.model, failure: reason }),
    Picked: ($, { value }) => {
      const entry = entriesOf($.props, $.model).find(each => each.value === value)
      const closed = $.set({ ...$.model, menu: '' })
      return entry === undefined ? closed : closed.emit(SideThreadBarEvents.Ran({ command: entry.command }))
    },
    Pressed: ($, { command }) => $.emit(SideThreadBarEvents.Ran({ command })),
  },
  view: (h, model) => {
    const { props } = h
    const button = (options: { readonly name: string; readonly label: string; readonly icon: string; readonly press: SideChatBarMessage }) =>
      h.button
        .attrs({ type: 'button', id: `${props.scope}-${options.name}`, 'aria-label': options.label, 'data-tip': options.label, 'data-tip-side': 'bottom' })
        .class(buttonClasses.iconHeader)
        .on('click', options.press)
        .children(h.span.class(classes(options.icon, styles.icon)).attr('aria-hidden', 'true'))
    const opener = (menu: 'list' | 'more', label: string, icon: string) =>
      button({ name: menu, label, icon, press: SideChatBarMessage.Toggled({ menu: model.menu === menu ? '' : menu }) })
        .attr('aria-haspopup', 'menu')
        .attr('aria-expanded', String(model.menu === menu))

    return h.span
      .class(styles.bar)
      .attr('data-part', 'side-chat-bar')
      .children(
        opener('list', 'Other side chats', iconMasks.chevronDown),
        opener('more', 'Side chat actions', iconMasks.dots),
        !props.phone &&
          button({
            name: 'close',
            label: 'Close side chat',
            icon: iconMasks.close,
            press: SideChatBarMessage.Pressed({ command: run('thread.side.close', { threadId: props.main }) }),
          }),
        model.menu !== '' && menuView(h, props, model, `${props.scope}-${model.menu}`),
      )
  },
})

export const SideChatBar = SideChatBarNoDeps.pipe(Component.provide(ListSideChats.layer))
