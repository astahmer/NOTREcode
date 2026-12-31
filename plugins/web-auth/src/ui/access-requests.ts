import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { Context, Effect, Schema, Stream } from 'effect'
import { panelClasses, panelIcons, PanelParts } from '@notrecode/web-plugin/panel'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { describeError } from '@notrecode/web-plugin/errors'
import { PageVisibility } from '@notrecode/web-plugin/visibility'
import { AccessRequest, AccessRequestRole, webAccessRequests, webApproveAccess, webDenyAccess } from '../contracts.ts'

/**
 * Sign-in requests waiting for the owner (`web.accessRequests`): who asks, from which client and address, the two-word
 * match code the browser shows, and Approve (`web.approveAccess`) or Deny (`web.denyAccess`). The owner compares the
 * match code with the browser before approving; nothing is granted without pressing one of the two.
 *
 * Opened from the palette for request details. The notification bell is the quicker path to the same decision.
 *
 * A request from a thread's page says what it asks (multiplayer D91): "asks to view “Review”". Approve grants exactly
 * that; a request for more than View also offers View only, since the owner may grant less but never more.
 */

export const AccessMessage = UiSchema.TaggedEnum({
  Loaded: { requests: Schema.Array(AccessRequest) },
  ClickedApprove: { id: Schema.String, as: Schema.optionalKey(AccessRequestRole) },
  ClickedDeny: { id: Schema.String },
  Decided: { notice: Schema.String },
  ListFailed: { message: Schema.String },
  Failed: { message: Schema.String },
})

const Model = Schema.Struct({
  requests: Schema.Array(AccessRequest),
  /** The read the list is on, so a first read and a refused one never look like an empty list. */
  read: Schema.Literals(['reading', 'read', 'failed']),
  busy: Schema.String,
  notice: Schema.String,
  error: Schema.String,
})
type Model = typeof Model.Type

const loadWith = (client: Context.Service.Shape<typeof KernelClient>) =>
  client.invoke(webAccessRequests, {}).pipe(
    Effect.match({
      onSuccess: result => AccessMessage.Loaded({ requests: result.requests }),
      onFailure: error =>
        AccessMessage.ListFailed({
          message: `${describeError(error)} The list asks again every two seconds; \`notre web requests\` reads it from a terminal.`,
        }),
    }),
  )

export class Load extends Command.Service<Load>()('access-island/Load', { args: {}, success: AccessMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () => loadWith(client)
    }),
  )
}

/** "view “Review”", "comment on “Review”", "sign in": what one request asks, by its thread's title when it has one. */
const askedOf = (request: AccessRequest, role: AccessRequestRole = request.role): string => {
  const where = `“${request.threadTitle ?? request.thread ?? 'a thread'}”`
  if (role === 'viewer') return `view ${where}`
  if (role === 'commenter') return `comment on ${where}`
  return request.thread === null ? 'sign in' : `sign in from ${where}`
}

export class Approve extends Command.Service<Approve>()('access-island/Approve', {
  args: { id: Schema.String, as: Schema.optionalKey(AccessRequestRole) },
  success: AccessMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      // No `as` grants what was asked (D91); `viewer` is the owner's "View only".
      return (input: { readonly id: string; readonly as?: AccessRequestRole | undefined }) =>
        client.invoke(webApproveAccess, input.as === undefined ? { id: input.id } : { id: input.id, as: input.as }).pipe(
          Effect.match({
            onSuccess: result =>
              AccessMessage.Decided({
                notice:
                  result.request.role === 'owner' && input.as === undefined
                    ? `Approved ${result.participant.id} for ${result.request.matchCode}.`
                    : `Approved ${result.request.name ?? 'the visitor'} to ${askedOf(result.request, input.as ?? result.request.role)}. Remove them in that thread’s Share.`,
              }),
            onFailure: error => AccessMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

class Deny extends Command.Service<Deny>()('access-island/Deny', { args: { id: Schema.String }, success: AccessMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ id }: { readonly id: string }) =>
        client.invoke(webDenyAccess, { id }).pipe(
          Effect.match({
            onSuccess: result => AccessMessage.Decided({ notice: `Refused ${result.request.matchCode}.` }),
            onFailure: error => AccessMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

const styles = {
  match: css.class({ margin: 0, fontFamily: 'mono', fontSize: 'sm', letterSpacing: 'open', color: 'fg' }),
  asks: css.class({ margin: 0, fontSize: 'sm', color: 'fg', overflowWrap: 'anywhere' }),
}

const AccessDef = Html.component({ name: 'AccessRequests', model: Model, message: AccessMessage, events: IslandEvents })

/** `12:04` on the owner's machine: when the request stops waiting. */
const expires = (at: number): string => new Date(at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })

const rowView = AccessDef.fragment((h, model: Model, request: typeof AccessRequest.Type) =>
  h.li
    .key(request.id)
    .attr('data-access-request', request.id)
    .class(panelClasses.row)
    .children(
      h.div.class(panelClasses.rowMain).children(
        h.span.class(panelClasses.rowTitle).children(request.name ?? 'Unnamed visitor'),
        request.role === 'owner' && request.thread === null
          ? []
          : h.p
              .attr('data-access-asks', request.role)
              .class(styles.asks)
              .children(`Asks to ${askedOf(request)}`),
        h.span.class(panelClasses.rowMeta).children(`${request.address ?? 'unknown address'} · expires ${expires(request.expiresAt)}`),
        request.userAgent === null ? [] : h.p.class(panelClasses.rowMeta).children(request.userAgent),
        h.p.class(styles.match).attr('data-access-match', request.matchCode).children(request.matchCode),
      ),
      h.div.class(panelClasses.rowActions).children(
        Button(h, { props: { type: 'button', disabled: model.busy === request.id }, onPress: AccessMessage.ClickedApprove({ id: request.id }) })
          .attr('data-access-action', 'approve')
          .class(buttonClasses.primarySm)
          .children('Approve'),
        // Less than asked, never more: a Comment or Full access request from a thread can be let in to view only.
        request.role !== 'viewer' && request.thread !== null
          ? Button(h, {
              props: { type: 'button', disabled: model.busy === request.id },
              onPress: AccessMessage.ClickedApprove({ id: request.id, as: 'viewer' }),
            })
              .attr('data-access-action', 'approve-viewer')
              .class(buttonClasses.secondarySm)
              .children('Can view')
          : [],
        Button(h, { props: { type: 'button', disabled: model.busy === request.id }, onPress: AccessMessage.ClickedDeny({ id: request.id }) })
          .attr('data-access-action', 'deny')
          .class(buttonClasses.danger)
          .children('Deny'),
      ),
    ),
)

/** The list it is on: reading, refused (the alert alone), the rows, or the only empty answer that claims nobody waits. */
const listArea = AccessDef.fragment((h, model: Model) => {
  if (model.read === 'reading') return PanelParts.loading(h, { label: 'Reading access requests…', marker: 'data-access-reading', rows: 2 })
  if (model.read === 'failed') return []
  if (model.requests.length === 0)
    return PanelParts.empty(h, {
      icon: panelIcons.users,
      title: 'Nobody is waiting to sign in.',
      text: 'A browser that opens this server without a token asks here; compare its match code before approving.',
    })
  return h.ul.class(panelClasses.list).children(model.requests.map(request => rowView(h, model, request)))
})

/** The waiting sign-in requests, refreshed every two seconds while the panel is open. */
export const AccessRequestsNoDeps = AccessDef.make({
  init: $ => $.set({ requests: [], read: 'reading', busy: '', notice: '', error: '' }).run(Load.make()),
  update: {
    Loaded: ($, { requests }) => $.evolve({ requests, read: 'read', error: '' }),
    ClickedApprove: ($, { id, as }) => $.evolve({ busy: id, notice: '', error: '' }).run(Approve.make(as === undefined ? { id } : { id, as })),
    ClickedDeny: ($, { id }) => $.evolve({ busy: id, notice: '', error: '' }).run(Deny.make({ id })),
    Decided: ($, { notice }) => $.evolve({ busy: '', notice }).run(Load.make()),
    // A read that lands on a list already read keeps its rows: only a list never read is unknown.
    ListFailed: ($, { message }) => $.evolve({ read: $.model.read === 'read' ? 'read' : 'failed', error: message }),
    Failed: ($, { message }) => $.evolve({ busy: '', error: message }),
  },
  subscriptions: () => [
    Subscription.make('access-requests', 'waiting', () =>
      PageVisibility.poll('2 seconds').pipe(Stream.mapEffect(() => KernelClient.use(client => loadWith(client)))),
    ),
  ],
  view: (h, model) =>
    h.section
      .attr('id', 'access-panel')
      .attr('data-panel-page', '')
      .class(panelClasses.pageLane)
      .children(
        PanelParts.header(h, {
          title: 'Access requests',
          count: model.read === 'read' ? model.requests.length : undefined,
          subtitle: 'Compare the match code with the browser before approving. A request waits five minutes.',
        }),
        model.notice === '' ? [] : h.p.attr('role', 'status').class(panelClasses.notice).children(model.notice),
        model.error === '' ? [] : PanelParts.error(h, { message: model.error }),
        listArea(h, model),
      ),
})

/** Sign-in requests on Effect UI: its Commands read and decide through the page's connection, provided by the island. */
export const AccessRequests = AccessRequestsNoDeps.pipe(Component.provide(Load.layer), Component.provide(Approve.layer), Component.provide(Deny.layer))

/** The island's events: it emits none of its own (`ui-metadata.ts` `accessRequestsPanel` declares the panel). */
export const AccessRequestsEvents = IslandEvents

export default { component: AccessRequests, events: AccessRequestsEvents } satisfies IslandModule
