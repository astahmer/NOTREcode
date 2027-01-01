import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { ReachableOrigin, webSignIn, webOrigins, webPasskeyRemove, webRevoke, webSessions, WebSession } from '../contracts.ts'
import { passkeysOffered, savePasskey } from '../web/passkey-ceremony.ts'
import { reachLabels } from './pair-phone.ts'
import { Context, Effect, Layer, Option, Schema } from 'effect'
import { askPerson } from '@notrecode/web-plugin/ask-person'
import { PageDialog } from '@notrecode/web-plugin/dialog'
import { inlineError, settingsNote, settingsPanel } from '@notrecode/web-plugin/design'
import { PanelParts } from '@notrecode/web-plugin/panel'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { describeError } from '@notrecode/web-plugin/errors'
import { KernelClient } from '@notrecode/web-plugin/client'
import { KeptChanges } from '@notrecode/web-plugin/shared-panel-kept'
import { LoginStore } from '../login-store.ts'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'

/**
 * Settings › Signed-in browsers (`plans/17-verification-debt.md` RL4): the browser sessions minted from sign-in links, this page's
 * own row marked "This device", and `web.revoke` behind a confirmation: Sign out this device for the id the redeem
 * answered, and Sign out on any other row, so the owner drops a lost phone from the phone or desktop in hand.
 *
 * Each row says when that browser was last used and when it ends, and on an installation that set
 * `plugins.builtin.web-auth.config.sessionIdleHours` it says the earlier of the two: the hours of idleness, or the date. The
 * window is not a setting of its own here — the row's `idleAt` carries it.
 *
 * This device's id comes from the page's own stored session, never from the list, so its sign-out ends the browser that
 * asked. Every sign-out sits behind a confirmation because it cannot be undone, and its
 * result is not a page reload: the transport refuses a revoked session on its next call, so the app's session watch
 * (`entry.ts`) gives way to the sign-in screen within five seconds, and the section says so in the meantime.
 */

/** The page's own session id, when a sign-in link minted one: what `web.revoke` takes. */
export class CurrentSession extends Context.Service<CurrentSession, { readonly id: Option.Option<string> }>()('sessions-island/CurrentSession') {
  static readonly layer = Layer.effect(
    CurrentSession,
    Effect.sync(() => ({ id: LoginStore.ownSessionId() })),
  )
}

export const SessionsMessage = UiSchema.TaggedEnum({
  /** `elsewhere`: the server's other origins, where a paired device can carry its sign-in before it leaves this network. */
  Loaded: { sessions: Schema.Array(WebSession), current: Schema.NullOr(Schema.String), elsewhere: Schema.Array(ReachableOrigin) },
  ClickedSignOut: {},
  /** Sign out another browser or paired device this list shows: the owner's way to drop a lost phone. */
  ClickedSignOutOther: { id: Schema.String, name: Schema.String },
  Cancelled: {},
  SignOut: { id: Schema.String },
  SignedOut: { id: Schema.String },
  Failed: { message: Schema.String },
  ClickedSignInElsewhere: { origin: Schema.String },
  ClickedSavePasskey: {},
  ClickedRemovePasskey: { id: Schema.String, name: Schema.String },
  RemovePasskey: { id: Schema.String },
  PasskeyChanged: {},
})

/** Where a device link pairs: https or the tailnet. A plain-HTTP Wi-Fi origin only ever gets an ordinary session. */
const pairable = (entry: typeof ReachableOrigin.Type): boolean => entry.origin.startsWith('https:') || entry.reach === 'tailnet'

/** `web.sessions`: the live browser sessions, this page's own among them. Never a token. */
export class LoadSessions extends Command.Service<LoadSessions>()('sessions-island/LoadSessions', {
  args: {},
  success: SessionsMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const session = yield* CurrentSession

      return () =>
        Effect.all({
          sessions: client.invoke(webSessions, {}),
          origins: client.invoke(webOrigins, {}).pipe(Effect.option),
        }).pipe(
          Effect.match({
            onSuccess: result =>
              SessionsMessage.Loaded({
                sessions: result.sessions.sessions,
                current: Option.getOrNull(session.id),
                elsewhere: Option.match(result.origins, {
                  onNone: () => [],
                  onSome: answer => answer.origins.filter(entry => entry.origin !== globalThis.location.origin && pairable(entry)),
                }),
              }),
            onFailure: error => SessionsMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** `web.revoke`: ends the session whose id the page kept, and nothing else. */
/** Signing out is a person's decision, asked in the page dialog: a yes is `SignOut`, anything else keeps the session. */
export class AskSignOut extends Command.Service<AskSignOut>()('sessions-island/AskSignOut', {
  args: { id: Schema.String, name: Schema.String },
  success: SessionsMessage,
}) {
  /** The question's words; `unsaved`: the shared panels' changes this tab kept, which signing this device out deletes. */
  static readonly body = (unsaved: number) => {
    const warning =
      unsaved === 0
        ? ''
        : unsaved === 1
          ? ' 1 change on shared panels in this tab is not saved yet. Signing out deletes it.'
          : ` ${unsaved} changes on shared panels in this tab are not saved yet. Signing out deletes them.`
    return ['It will need a new link to sign in again: run ', { code: 'notre web sign-in' }, ` on the server.${warning}`]
  }

  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const dialogs = yield* PageDialog
      const session = yield* CurrentSession

      return ({ id, name }: { readonly id: string; readonly name: string }) =>
        askPerson<typeof SessionsMessage.Type>(dialogs, {
          plugin: 'web-auth',
          title: `Sign out ${name}?`,
          body: AskSignOut.body(Option.contains(session.id, id) ? KeptChanges.count() : 0),
          confirmLabel: 'Sign out',
          tone: 'danger',
          yes: SessionsMessage.SignOut({ id }),
          no: SessionsMessage.Cancelled(),
          busy: message => SessionsMessage.Failed({ message }),
        })
    }),
  )
}

export class RevokeSession extends Command.Service<RevokeSession>()('sessions-island/RevokeSession', {
  args: { id: Schema.String },
  success: SessionsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const session = yield* CurrentSession

      return ({ id }: { readonly id: string }) =>
        client.invoke(webRevoke, { id, confirm: true }).pipe(
          // Nothing of this person's threads stays on a device they signed out of; another device's sign-out leaves this one as it is.
          Effect.tap(() => (Option.contains(session.id, id) ? (client.forget ?? Effect.void) : Effect.void)),
          Effect.match({
            onSuccess: () => SessionsMessage.SignedOut({ id }),
            onFailure: error => SessionsMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/**
 * Carries this paired device to another of the server's own origins: a device link minted for that origin, opened in
 * this tab. The origin comes from `web.origins`, never from the URL, so nothing outside the server picks where a sign-in lands.
 */
export class SignInElsewhere extends Command.Service<SignInElsewhere>()('sessions-island/SignInElsewhere', {
  args: { origin: Schema.String },
  success: SessionsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ origin }: { readonly origin: string }) =>
        client.invoke(webSignIn, { origin, device: true }).pipe(
          Effect.tap(login => Effect.sync(() => globalThis.location.assign(login.link))),
          Effect.match({
            onSuccess: () => SessionsMessage.Cancelled(),
            onFailure: error => SessionsMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** Saves a passkey for this paired phone with the session the page holds, so it signs back in after that session ends. */
export class SavePasskey extends Command.Service<SavePasskey>()('sessions-island/SavePasskey', {
  args: {},
  success: SessionsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(() =>
      Option.match(LoginStore.stored(), {
        onNone: () => Effect.succeed(SessionsMessage.Failed({ message: 'this page holds no session to save a passkey for' })),
        onSome: session =>
          savePasskey(session.token).pipe(
            Effect.match({
              onSuccess: () => SessionsMessage.PasskeyChanged(),
              onFailure: failure => SessionsMessage.Failed({ message: `${failure.message} — ${failure.hint}` }),
            }),
          ),
      }),
    ),
  )
}

export class AskRemovePasskey extends Command.Service<AskRemovePasskey>()('sessions-island/AskRemovePasskey', {
  args: { id: Schema.String, name: Schema.String },
  success: SessionsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const dialogs = yield* PageDialog

      return ({ id, name }: { readonly id: string; readonly name: string }) =>
        askPerson<typeof SessionsMessage.Type>(dialogs, {
          plugin: 'web-auth',
          title: `Remove the passkey of ${name}?`,
          body: 'It stays signed in, but once its session ends only a fresh `notre web sign-in` link signs it back in.',
          confirmLabel: 'Remove passkey',
          tone: 'danger',
          yes: SessionsMessage.RemovePasskey({ id }),
          no: SessionsMessage.Cancelled(),
          busy: message => SessionsMessage.Failed({ message }),
        })
    }),
  )
}

/** `web.passkeyRemove`: the passkey alone; the device keeps its session. */
export class RemovePasskey extends Command.Service<RemovePasskey>()('sessions-island/RemovePasskey', {
  args: { id: Schema.String },
  success: SessionsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ id }: { readonly id: string }) =>
        client.invoke(webPasskeyRemove, { id, confirm: true }).pipe(
          Effect.match({
            onSuccess: () => SessionsMessage.PasskeyChanged(),
            onFailure: error => SessionsMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

const styles = {
  list: css.class({ margin: 0, padding: 0, borderWidth: '1px', borderStyle: 'solid', borderColor: 'border', borderRadius: 'lg', listStyle: 'none' }),
  row: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    paddingBlock: 1.25,
    paddingInline: 1.75,
    '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
  }),
  head: css.class({ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 1.5, flexWrap: 'wrap' }),
  title: css.class({ fontWeight: 'medium', fontSize: 'md', overflowWrap: 'anywhere' }),
  facts: css.class({ color: 'fg-muted', fontSize: 'sm', fontVariantNumeric: 'tabular-nums' }),
  elsewhere: css.class({ display: 'flex', flexWrap: 'wrap', gap: 1 }),
  actions: css.class({ display: 'flex', flexWrap: 'wrap', gap: 1, marginBlockStart: '1.5rem' }),
}

const SessionsModel = Schema.Struct({
  sessions: Schema.Array(WebSession),
  elsewhere: Schema.Array(ReachableOrigin),
  /** This page's own session id: the row it may end. `null` when no sign-in link minted one. */
  current: Schema.NullOr(Schema.String),
  /** The first `web.sessions` has not answered: the list is unknown, so the view says it is reading. */
  loading: Schema.Boolean,
  /** The confirmation is showing: one press on the panel never ends a signed-in session. */
  confirming: Schema.Boolean,
  /** The id this page ended, once `web.revoke` answered: its row leaves the list at once, and a stale answer cannot bring it back. */
  signedOutId: Schema.NullOr(Schema.String),
  error: Schema.String,
  busy: Schema.Boolean,
})

type SessionsModel = typeof SessionsModel.Type

const SessionsDef = Html.component({ name: 'Sessions', model: SessionsModel, message: SessionsMessage, events: IslandEvents })

/** `2026-11-26 18:02` in UTC: the same moment in every reader's browser. */
const moment = (at: number): string => new Date(at).toISOString().slice(0, 16).replace('T', ' ')

const describe = (session: WebSession): string => session.userAgent ?? 'an unrecorded client'

const platforms: ReadonlyArray<readonly [RegExp, string]> = [
  [/iPhone/, 'iPhone'],
  [/iPad/, 'iPad'],
  [/Android/, 'Android'],
  [/Macintosh/, 'Mac'],
  [/Windows/, 'Windows'],
  [/Linux/, 'Linux'],
]
const browsers: ReadonlyArray<readonly [RegExp, string]> = [
  [/Edg\//, 'Edge'],
  [/Firefox\/|FxiOS\//, 'Firefox'],
  [/Chrome\/|CriOS\//, 'Chrome'],
  [/Safari\//, 'Safari'],
]
const firstMatch = (agent: string, table: ReadonlyArray<readonly [RegExp, string]>) => table.find(([pattern]) => pattern.test(agent))?.[1]

/** `Chrome on Android`: the name a person knows the device by, read from its user agent; the raw string otherwise. */
const deviceName = (session: WebSession): string => {
  const agent = session.userAgent
  if (agent === null) return describe(session)
  const platform = firstMatch(agent, platforms)
  const browser = firstMatch(agent, browsers)
  return platform === undefined || browser === undefined ? agent : `${browser} on ${platform}`
}

/** `8 hours`, `1 hour`: the idle window as the number a person set. */
const hours = (count: number): string => (count === 1 ? '1 hour' : `${String(count)} hours`)

/**
 * When this session ends: its date, or — on an installation that set `plugins.builtin.web-auth.config.sessionIdleHours` —
 * the earlier of its date and its window, which the row carries as `idleAt`. The hours are read back from the gap between
 * `idleAt` and the call the window counts from (its last authenticated call, or its creation while there was none), so the
 * row names the number a person configured instead of a second setting of its own.
 */
const ending = (session: WebSession): string =>
  session.paired
    ? `paired · ends if unused until ${moment(session.expiresAt)} UTC`
    : session.idleAt === undefined
      ? `ends at ${moment(session.expiresAt)} UTC`
      : `ends after ${hours(Math.round((session.idleAt - (session.lastSeenAt ?? session.createdAt)) / (60 * 60 * 1000)))} idle, or at ${moment(session.expiresAt)} UTC, whichever comes first`

/** When this browser last made an authenticated call: what the idle window counts from. */
const lastActivity = (session: WebSession): string => (session.lastSeenAt === null ? 'no activity yet' : `last activity ${moment(session.lastSeenAt)}`)

/** ` · passkey, recovered 2026-12-21 23:40`: whether the device can sign back in on its own, and when it last did. */
const passkeyFact = (session: WebSession): string => {
  if (session.passkey === undefined) return ''
  const kind = session.passkey.synced ? 'synced passkey' : 'passkey'
  return session.passkey.lastRecoveredAt === null ? ` · ${kind}` : ` · ${kind}, recovered ${moment(session.passkey.lastRecoveredAt)}`
}

/** One session: whose browser it is, from where, and when it was last used and ends. */
const sessionRow = SessionsDef.fragment((h, model: SessionsModel, row: WebSession) => {
  const mine = row.id === model.current
  return h.li
    .key(row.id)
    .attr('data-session', row.id)
    .attr('data-session-self', String(mine))
    .class(styles.row)
    .children(
      h.div
        .class(styles.head)
        .children(
          h.span.class(styles.title).children(mine ? 'This device' : deviceName(row)),
          h.span.class(styles.facts).children(`${row.address ?? 'an unknown address'} · ${lastActivity(row)} · ${ending(row)}${passkeyFact(row)}`),
        ),
      mine
        ? [
            h.p.class(styles.facts).children(deviceName(row)),
            row.paired && model.elsewhere.length > 0
              ? h.div.class(styles.elsewhere).children(
                  ...model.elsewhere.map(entry =>
                    Button(h, { props: { type: 'button', disabled: model.busy }, onPress: SessionsMessage.ClickedSignInElsewhere({ origin: entry.origin }) })
                      .attr('data-sessions-action', 'sign-in-elsewhere')
                      .attr('data-origin', entry.origin)
                      .class(buttonClasses.secondarySm)
                      .children(`Sign in on ${reachLabels[entry.reach]}`),
                  ),
                )
              : null,
            row.paired && row.passkey === undefined && passkeysOffered()
              ? Button(h, { props: { type: 'button', disabled: model.busy }, onPress: SessionsMessage.ClickedSavePasskey() })
                  .attr('data-sessions-action', 'save-passkey')
                  .class(buttonClasses.secondarySm)
                  .children('Save a passkey')
              : null,
          ]
        : Button(h, { props: { type: 'button', disabled: model.busy }, onPress: SessionsMessage.ClickedSignOutOther({ id: row.id, name: deviceName(row) }) })
            .attr('data-sessions-action', 'sign-out-other')
            .class(buttonClasses.secondarySm)
            .children('Sign out'),
      row.passkey !== undefined &&
        Button(h, {
          props: { type: 'button', disabled: model.busy },
          onPress: SessionsMessage.ClickedRemovePasskey({ id: row.id, name: mine ? 'this device' : deviceName(row) }),
        })
          .attr('data-sessions-action', 'remove-passkey')
          .class(buttonClasses.secondarySm)
          .children('Remove passkey'),
    )
})

export const SessionsNoDeps = SessionsDef.make({
  init: $ =>
    $.set({ sessions: [], elsewhere: [], current: null, loading: true, confirming: false, signedOutId: null, error: '', busy: false }).run(LoadSessions.make()),
  update: {
    Loaded: ($, { sessions, current, elsewhere }) =>
      $.evolve({
        elsewhere,
        // `web.sessions` may have been asked before the revoke landed: its answer still lists the row this page ended.
        sessions: $.model.signedOutId === null ? sessions : sessions.filter(row => row.id !== $.model.signedOutId),
        current,
        loading: false,
        error: '',
        busy: false,
      }),
    ClickedSignOut: $ =>
      $.model.current === null ? $ : $.evolve({ confirming: true, error: '' }).run(AskSignOut.make({ id: $.model.current, name: 'this device' })),
    ClickedSignOutOther: ($, { id, name }) => $.evolve({ confirming: true, error: '' }).run(AskSignOut.make({ id, name })),
    Cancelled: $ => $.evolve({ confirming: false }),
    SignOut: ($, { id }) => $.evolve({ confirming: false, busy: true, error: '' }).run(RevokeSession.make({ id })),
    SignedOut: ($, { id }) =>
      $.evolve({
        busy: false,
        signedOutId: id === $.model.current ? id : $.model.signedOutId,
        confirming: false,
        loading: false,
        sessions: $.model.sessions.filter(row => row.id !== id),
      }),
    ClickedSignInElsewhere: ($, { origin }) => $.evolve({ busy: true, error: '' }).run(SignInElsewhere.make({ origin })),
    ClickedSavePasskey: $ => $.evolve({ busy: true, error: '' }).run(SavePasskey.make()),
    ClickedRemovePasskey: ($, { id, name }) => $.evolve({ confirming: true, error: '' }).run(AskRemovePasskey.make({ id, name })),
    RemovePasskey: ($, { id }) => $.evolve({ confirming: false, busy: true, error: '' }).run(RemovePasskey.make({ id })),
    PasskeyChanged: $ => $.evolve({ busy: false }).run(LoadSessions.make()),
    Failed: ($, { message }) => $.evolve({ busy: false, loading: false, confirming: false, error: message }),
  },
  view: (h, model) =>
    h.section
      .attr('id', 'sessions-panel')
      .attr('aria-busy', String(model.busy))
      .class(settingsPanel)
      .children(
        model.error === '' ? h.p.attr('id', 'sessions-error') : h.p.attr('id', 'sessions-error').attr('role', 'alert').class(inlineError).children(model.error),
        model.signedOutId !== null
          ? h.p
              .attr('id', 'sessions-signed-out')
              .attr('role', 'status')
              .class(settingsNote)
              .children(
                'This device is signed out. The sign-in page opens within five seconds, or get a new link with notre web sign-in on the server.',
              )
          : [],
        model.current === null
          ? model.loading || model.error !== ''
            ? []
            : h.p
                .attr('id', 'sessions-none')
                .class(settingsNote)
                .children('This page did not sign in with a sign-in link, so it holds no browser session to end.')
          : model.signedOutId !== null
            ? []
            : h.p
                .attr('id', 'sessions-current')
                .class(settingsNote)
                .children('This device holds a browser session. Signing it out ends it here and on every call it makes.'),
        model.sessions.length === 0
          ? model.loading
            ? PanelParts.loading(h, { label: 'Reading the browser sessions…', rows: 3, marker: 'data-sessions-loading' }).attr('id', 'sessions-loading')
            : []
          : h.ul
              .attr('id', 'sessions-list')
              .class(styles.list)
              .children(...model.sessions.map(row => sessionRow(h, model, row))),
        model.current === null || model.signedOutId !== null
          ? []
          : h.div.class(styles.actions).children(
              Button(h, { props: { type: 'button', disabled: model.busy }, onPress: SessionsMessage.ClickedSignOut() })
                .attr('data-sessions-action', 'sign-out')
                .class(buttonClasses.secondarySm)
                .children('Sign out this device'),
            ),
      ),
})

/** What the section tells the shell: the one upward event an island has (`effect-ui/island.ts`). */
export const SessionsEvents = IslandEvents

/**
 * Settings › Signed-in browsers on Effect UI: its Commands read and revoke through the page's own connection, and the id comes
 * from the page's stored session. Nested provides, because an array is merged flat and its elements never see each
 * other: the outer `CurrentSession` is what the two command layers read.
 */
export const Sessions = SessionsNoDeps.pipe(
  Component.provide([
    LoadSessions.layer,
    RevokeSession.layer,
    SignInElsewhere.layer,
    SavePasskey.layer,
    RemovePasskey.layer,
    AskSignOut.layer.pipe(Layer.provide(PageDialog.layer)),
    AskRemovePasskey.layer.pipe(Layer.provide(PageDialog.layer)),
  ]),
  Component.provide(CurrentSession.layer),
)

export default { component: Sessions, events: SessionsEvents } satisfies IslandModule
