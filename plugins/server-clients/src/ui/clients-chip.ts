import { Command, Component, Mount, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Popover } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { Link } from '@notrecode/web-plugin/link'
import { isNotExposed, KernelClient } from '@notrecode/web-plugin/client'
import { Duration, Effect, Schema } from 'effect'
import { type ClientSession, clientsRename, ClientsView } from '../contracts.ts'
import { followClients } from './follow-clients.ts'
import { age, type HeldThread, plural, refusalOf, threadsOf } from './session-words.ts'

/**
 * "2 remote clients · 1 turn running" in the status bar (`statusbar.items`): who else is connected to this
 * installation's server right now and how many agent turns it runs. A process that serves no server, or a caller whose
 * token may not reach `server.clients`, draws nothing (a denial is not an error in the status bar) and stops asking;
 * otherwise it follows `server.activity`, which sends nothing while nothing changes. A press opens, above the bar, who is connected, from where and what each runs, with a
 * way into each thread and to the Clients panel; the row of this page renames it in place (`clients.rename`).
 */

/** Any failure but a denial: following again slowly beats going quiet on a server that was restarting. */
const retryMillis = 15_000

export const ClientsChipMessage = UiSchema.TaggedEnum({
  Seen: { view: ClientsView, now: Schema.Number },
  Failed: { denied: Schema.Boolean },
  Retried: {},
  /** The kit's popover asked to open (a press on the chip) or to close (the chip again, a press outside, Escape). */
  ListOpened: {},
  Closed: {},
  ThreadOpened: { threadId: Schema.String, intent: Schema.optionalKey(Schema.Literals(['current', 'newTab', 'split'])) },
  PanelOpened: { intent: Schema.optionalKey(Schema.Literals(['current', 'newTab', 'split'])) },
  /** The row of this page: Rename opens its name as a field, Enter saves it (`clients.rename`), Escape leaves it. */
  RenameStarted: {},
  RenameTyped: { value: Schema.String },
  RenameCommitted: {},
  RenameCancelled: {},
  Renamed: { session: Schema.String, name: Schema.NullOr(Schema.String) },
  RenameFailed: { message: Schema.String },
})

/** The wait after a failed follow, before the chip follows `server.activity` again. */
export class RetryLater extends Command.Service<RetryLater>()('server-clients-chip/RetryLater', {
  args: {},
  success: ClientsChipMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(Effect.succeed(() => Effect.sleep(Duration.millis(retryMillis)).pipe(Effect.as(ClientsChipMessage.Retried()))))
}

// Closed, the chip draws the remote count and the running turns: the page's own calls must not send it the whole view.
const follow = (calls: boolean) =>
  followClients<typeof ClientsChipMessage.Type>({
    seen: ClientsChipMessage.Seen,
    failed: error => ClientsChipMessage.Failed({ denied: isNotExposed(error) }),
    calls,
  })
const sessions = follow(false)
const everyCall = follow(true)

/** `clients.rename` for this page's own session: the answer's name, or the refusal in the server's words. */
export class RenameSelf extends Command.Service<RenameSelf>()('server-clients-chip/Rename', {
  args: { name: Schema.NullOr(Schema.String) },
  success: ClientsChipMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ name }: { readonly name: string | null }) =>
        client.invoke(clientsRename, { name }).pipe(
          Effect.match({
            onSuccess: answer => ClientsChipMessage.Renamed({ session: answer.session, name: answer.name }),
            onFailure: error => ClientsChipMessage.RenameFailed({ message: refusalOf(error) }),
          }),
        )
    }),
  )
}

/** The field opens with its name selected, so typing replaces it (Finder, VS Code, Linear). */
export const SelectRenameField = Mount.make('ServerClientsRenameSelect', { args: {} }, (element: Element) =>
  Effect.sync(() => {
    if (element instanceof HTMLInputElement) {
      element.focus()
      element.select()
    }
  }),
)
const selectAll = SelectRenameField({}).pipe(Mount.map(() => Component.noop))

const styles = {
  // DSH's quiet status segment: 20 px, a hover fill only; the status row lifts it to 44 px wherever the pointer is a finger.
  chip: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.5,
    boxSizing: 'border-box',
    height: '20px',
    paddingInline: 0.5,
    borderWidth: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    fontFamily: 'sans',
    fontSize: 'xs',
    whiteSpace: 'nowrap',
    cursor: 'pointer',
    _hover: { color: 'fg', backgroundColor: 'bg-hover' },
  }),
  wrap: css.class({ display: 'inline-flex', alignItems: 'center' }),
  /** The kit's top-layer `dialog` and positioner draw nothing of their own: the list is the surface. */
  floating: css.class({ margin: 0, padding: 0, border: 0, backgroundColor: 'transparent', overflow: 'visible' }),
  list: css.class({
    boxSizing: 'border-box',
    width: 'min(360px, calc(100vw - 16px))',
    maxHeight: 'min(480px, 60vh)',
    overflow: 'auto',
    margin: 0,
    padding: 0.75,
    display: 'flex',
    flexDirection: 'column',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    color: 'fg',
    boxShadow: 'popover',
    fontSize: 'sm',
  }),
  head: css.class({ margin: 0, paddingInline: 0.75, paddingBlock: 0.5, color: 'fg-muted', fontSize: 'xs', fontWeight: 'medium' }),
  rows: css.class({ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column' }),
  // One session per block, divided by a hairline rather than boxed: DSH's popovers keep one surface.
  row: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.25,
    paddingBlock: 1,
    paddingInline: 0.75,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
  }),
  name: css.class({ display: 'flex', alignItems: 'center', gap: 0.75, minWidth: 0, fontWeight: 'medium' }),
  who: css.class({ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  badge: css.class({
    flex: 'none',
    paddingInline: 0.75,
    borderRadius: 'sm',
    backgroundColor: 'bg-active',
    color: 'fg-muted',
    fontSize: '2xs',
    fontWeight: 'medium',
  }),
  age: css.class({ marginInlineStart: 'auto', flex: 'none', color: 'fg-subtle', fontSize: 'xs', fontWeight: 'normal' }),
  meta: css.class({ color: 'fg-muted', fontSize: 'xs', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  // A thread is one row the whole width of the block, pressed to open it: Live Share's participant list follows on a press.
  thread: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    width: '100%',
    minHeight: '28px',
    $raw: { marginInline: '-6px' },
    paddingInline: 0.75,
    borderWidth: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg',
    fontFamily: 'sans',
    fontSize: 'xs',
    textAlign: 'start',
    cursor: 'pointer',
    boxSizing: 'content-box',
    _hover: { backgroundColor: 'bg-hover' },
    phone: { minHeight: '44px' },
  }),
  watching: css.class({ flex: 'none', width: '6px', height: '6px', borderRadius: 'round', backgroundColor: 'fg-subtle' }),
  running: css.class({ flex: 'none', width: '6px', height: '6px', borderRadius: 'round', backgroundColor: 'accent' }),
  title: css.class({ flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  state: css.class({ flex: 'none', color: 'fg-subtle' }),
  action: css.class({
    flex: 'none',
    minHeight: '20px',
    paddingInline: 0.5,
    borderWidth: 0,
    borderRadius: 'md',
    backgroundColor: 'transparent',
    color: 'accent-ink',
    fontFamily: 'sans',
    fontSize: 'xs',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    phone: { minHeight: '44px' },
  }),
  // The name as a field, the row's own height and type, so nothing moves while it is renamed (Finder, Linear).
  renameField: css.class({
    flex: '1 1 auto',
    minWidth: 0,
    boxSizing: 'border-box',
    height: '24px',
    margin: 0,
    paddingInline: 0.75,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    borderRadius: 'sm',
    backgroundColor: 'bg',
    color: 'fg',
    fontFamily: 'sans',
    fontWeight: 'medium',
    phone: { height: '44px' },
  }),
  hiddenText: css.class({ position: 'absolute', width: '1px', height: '1px', overflow: 'hidden', clipPath: 'inset(50%)' }),
  renameError: css.class({ color: 'danger-ink', fontSize: 'xs' }),
  foot: css.class({
    alignSelf: 'stretch',
    minHeight: '32px',
    paddingInline: 0.75,
    borderWidth: 0,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
    backgroundColor: 'transparent',
    color: 'accent-ink',
    fontFamily: 'sans',
    fontSize: 'xs',
    textAlign: 'start',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    phone: { minHeight: '44px' },
  }),
}

const ClientsChipModel = Schema.Struct({
  /** The last answer worth a pill (something remote or running); null hides the chip and keeps asking. */
  view: Schema.NullOr(ClientsView),
  /** When that answer arrived, so an age reads the same on every draw. */
  now: Schema.Number,
  /** This process serves no server, or the caller's token may not ask: hidden for good, following nothing. */
  blocked: Schema.Boolean,
  /** False between a failed follow and its retry. */
  following: Schema.Boolean,
  open: Schema.Boolean,
  /** What the name field of this page's row holds while it is renamed; null while it is not. */
  renaming: Schema.NullOr(Schema.String),
  /** Why the last rename was refused, in the server's words; '' once it saved or was cancelled. */
  renameError: Schema.String,
})
type ClientsChipModel = typeof ClientsChipModel.Type

const whoOf = (session: ClientSession) => session.name ?? session.client?.name ?? session.client?.kind ?? session.participant.id
const whereOf = (session: ClientSession) => session.client?.host ?? session.remoteAddress ?? 'unknown address'

const countOf = (view: ClientsView) =>
  [
    view.remote > 0 ? plural({ count: view.remote, one: 'remote client', many: 'remote clients' }) : '',
    view.activeTurns > 0 ? `${plural({ count: view.activeTurns, one: 'turn', many: 'turns' })} running` : '',
  ]
    .filter(Boolean)
    .join(' · ')

const closed = (model: ClientsChipModel): ClientsChipModel => ({ ...model, open: false, renaming: null, renameError: '' })

const ClientsChipDef = Html.component({ name: 'ServerClientsChip', model: ClientsChipModel, message: ClientsChipMessage, events: IslandEvents })

export const ClientsChipNoDeps = ClientsChipDef.make({
  init: $ => $.set({ view: null, now: 0, blocked: false, following: true, open: false, renaming: null, renameError: '' }),
  subscriptions: ({ model }) => [
    !model.blocked && model.following && (model.open ? Subscription.make('activity-calls', everyCall) : Subscription.make('activity', sessions)),
  ],
  update: {
    Seen: ($, { view, now }) => {
      if (!view.serving) return $.set({ ...closed($.model), view: null, now, blocked: true })
      // Nothing remote and nothing running is not news in the status bar: the chip hides and keeps following.
      const visible = view.remote > 0 || view.activeTurns > 0
      return $.evolve({ view: visible ? view : null, now })
    },
    Failed: ($, { denied }) =>
      denied ? $.set({ ...closed($.model), view: null, blocked: true }) : $.set({ ...closed($.model), view: null, following: false }).run(RetryLater.make()),
    Retried: $ => $.evolve({ following: true }),
    ListOpened: $ => $.evolve({ open: true }),
    Closed: $ => $.set(closed($.model)),
    ThreadOpened: ($, { threadId, intent }) =>
      $.set(closed($.model)).emit(
        IslandEvents.OpenPanel(
          intent === 'newTab'
            ? { kind: 'thread', params: { threadId }, background: true }
            : intent === 'split'
              ? { kind: 'thread', params: { threadId }, beside: true }
              : { kind: 'thread', params: { threadId } },
        ),
      ),
    PanelOpened: ($, { intent }) =>
      $.set(closed($.model)).emit(
        IslandEvents.OpenPanel(
          intent === 'newTab'
            ? { kind: 'server-clients.clients', params: {}, background: true }
            : intent === 'split'
              ? { kind: 'server-clients.clients', params: {}, beside: true }
              : { kind: 'server-clients.clients', params: {} },
        ),
      ),
    RenameStarted: $ => {
      const self = $.model.view?.clients.find(session => session.self)
      return self === undefined ? $ : $.evolve({ renaming: whoOf(self), renameError: '' })
    },
    RenameTyped: ($, { value }) => ($.model.renaming === null ? $ : $.evolve({ renaming: value })),
    RenameCancelled: $ => $.evolve({ renaming: null, renameError: '' }),
    RenameCommitted: $ => {
      if ($.model.renaming === null) return $
      const typed = $.model.renaming.trim()
      return $.run(RenameSelf.make({ name: typed === '' ? null : typed }))
    },
    Renamed: ($, { session, name }) =>
      $.evolve({
        renaming: null,
        renameError: '',
        view: $.model.view === null ? null : { ...$.model.view, clients: $.model.view.clients.map(each => (each.id === session ? { ...each, name } : each)) },
      }),
    RenameFailed: ($, { message }) => $.evolve({ renameError: message }),
  },
  view: (h, model) => {
    if (model.blocked) return h.span.attr('data-server-clients', 'hidden').attr('role', 'status')
    const view = model.view
    if (view === null) return h.span.attr('data-server-clients', 'hidden')
    const count = countOf(view)
    const names = view.clients.map(session => `${whoOf(session)} on ${whereOf(session)}`).join(', ')

    const threadRow = (thread: HeldThread) =>
      h.li
        .key(thread.id)
        .attr('data-call-thread', thread.id)
        .children(
          Link.on(
            h.button
              .attr('type', 'button')
              .attr('data-open-thread', thread.id)
              .attr('aria-label', `Open ${thread.title}`)
              .attr('data-tip', thread.title)
              .attr('data-tip-when', 'cut')
              .class(styles.thread),
            { as: 'button', activate: intent => ClientsChipMessage.ThreadOpened({ threadId: thread.id, intent }) },
          ).children(
            h.span.attr('aria-hidden', 'true').class(thread.running ? styles.running : styles.watching),
            h.span.class(styles.title).children(thread.title),
            h.span.class(styles.state).children(thread.running ? 'Running a turn' : 'Watching'),
          ),
        )

    const nameOf = (session: ClientSession) => {
      const renaming = session.self && model.renaming !== null
      return h.span.class(styles.name).children(
        renaming
          ? [
              h.input
                .attr('type', 'text')
                .attr('data-rename-field', '')
                .attr('maxlength', '80')
                .attr('aria-label', 'Name this device on this server')
                .attr('aria-describedby', 'server-clients-rename-keys')
                .value(model.renaming ?? '')
                .class(styles.renameField)
                .onMount(selectAll)
                .on('input', ({ value }) => ClientsChipMessage.RenameTyped({ value }))
                .on('keydown', ({ key }) =>
                  key === 'Enter' ? ClientsChipMessage.RenameCommitted() : key === 'Escape' ? ClientsChipMessage.RenameCancelled() : undefined,
                ),
              h.span.attr('id', 'server-clients-rename-keys').class(styles.hiddenText).children('Enter to save, Escape to cancel'),
            ]
          : [h.span.class(styles.who).children(whoOf(session))],
        session.self && h.span.class(styles.badge).children('This page'),
        session.self &&
          !renaming &&
          h.button
            .attr('type', 'button')
            .attr('data-rename-self', '')
            .attr('aria-label', `Rename ${whoOf(session)} on this server`)
            .on('click', ClientsChipMessage.RenameStarted())
            .class(styles.action)
            .children('Rename'),
        h.span
          .class(styles.age)
          .attr('data-tip', `Connected ${age(model.now - session.openedAt)} ago`)
          .children(age(model.now - session.openedAt)),
      )
    }

    const sessionRow = (session: ClientSession) => {
      const held = threadsOf({ calls: session.inFlight, titles: view.threadTitles })
      const where = [whereOf(session), session.remote ? 'remote' : 'this machine', session.participant.id === '' ? '' : `as ${session.participant.id}`]
        .filter(Boolean)
        .join(' · ')
      return h.li
        .key(session.id)
        .attr('data-server-client', session.id)
        .attr('data-kind', session.transport)
        .class(styles.row)
        .children(
          nameOf(session),
          session.self &&
            model.renameError !== '' &&
            h.span.attr('role', 'alert').attr('data-rename-error', '').class(styles.renameError).children(model.renameError),
          h.span.class(styles.meta).attr('data-tip', where).attr('data-tip-when', 'cut').children(where),
          held.threads.length > 0 && h.ul.class(styles.rows).attr('aria-label', 'Open threads').children(held.threads.map(threadRow)),
          held.others > 0 &&
            h.span
              .class(styles.meta)
              .attr('data-live-updates', String(held.others))
              .children(plural({ count: held.others, one: 'live update', many: 'live updates' })),
        )
    }

    const list = h.div
      .attr('aria-label', 'Connected clients')
      .attr('data-server-clients-list', '')
      .class(styles.list)
      .children(
        h.p.class(styles.head).children(`Connected · ${count}`),
        h.ul.attr('aria-label', 'Connected clients').class(styles.rows).children(view.clients.map(sessionRow)),
        Link.on(h.button.attr('type', 'button').attr('data-open-clients-panel', '').class(styles.foot), {
          as: 'button',
          activate: intent => ClientsChipMessage.PanelOpened({ intent }),
        }).children('Clients panel and history'),
      )

    // The kit's Popover, the page's one popover contract (golden rule 15): it hangs above the chip, a press on the chip,
    // outside it or Escape asks to close, and the focus goes back to the chip.
    return h.div
      .attr('data-server-clients', 'chip')
      .class(styles.wrap)
      .children(
        Popover(h, {
          key: 'server-clients-list',
          props: {
            open: model.open,
            id: 'server-clients-list',
            triggerId: 'server-clients-chip',
            side: 'top',
            align: 'start',
            sideOffset: 6,
            collisionPadding: 8,
          },
          onEmit: {
            RequestedOpen: () => ClientsChipMessage.ListOpened(),
            RequestedClose: () => ClientsChipMessage.Closed(),
            Settled: () => undefined,
          },
          view: popover => {
            const portal = popover.portal(h.dialog.class(styles.floating))
            return h.span.class(styles.wrap).children(
              popover.trigger({
                element: h.button
                  .attr('id', 'server-clients-chip')
                  .attr('aria-label', `Connected to this server: ${count}`)
                  .attr('data-tip', names === '' ? count : names)
                  .class(styles.chip)
                  .children(h.span.children(count)),
              }),
              ...(portal === undefined ? [] : [portal.children(popover.positioner(h.div.class(styles.floating)).children(popover.popup(list)))]),
            )
          },
        }),
      )
  },
})

export const ClientsChip = ClientsChipNoDeps.pipe(Component.provide([RetryLater.layer, RenameSelf.layer]))

export default { component: ClientsChip, events: IslandEvents } satisfies IslandModule
