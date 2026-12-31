import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { webExtend, webSessions } from '../contracts.ts'
import { Effect, Option, Schema } from 'effect'
import { inlineError, settingsNote, settingsPanel } from '@notrecode/web-plugin/design'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { describeError } from '@notrecode/web-plugin/errors'
import { KernelClient } from '@notrecode/web-plugin/client'
import { LoginStore } from '../login-store.ts'
import { PanelParts } from '@notrecode/web-plugin/panel'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'

/**
 * Settings › Session (tracker O13): when the browser sitting in front of this page signs out, and two ways to push that
 * out by a day or a week (`web.extend`). The page knows only its own session — the id and expiry `web.signIn` handed it
 * when it signed in — so this section never lists anyone else's. Past the server's
 * `plugins.builtin.web-auth.config.sessionMaxDays` the extension asks a person on the server, which is what the refusal
 * says, and an expired session cannot be extended at all: a session stored before the page recorded its id says so and
 * names the sign-in that fixes it, instead of guessing.
 *
 * An Effect UI island (`effect-ui/island.ts`) opened as a Settings tab. It costs the entry bundle nothing: it loads with
 * its Settings tab.
 *
 * An installation that set `plugins.builtin.web-auth.config.sessionIdleHours` signs a browser out after that many hours
 * without a call, before its date: the section says so, and how long ago this browser last called. The window is not a
 * separate answer — `web.sessions` carries its `idleAt`, and the section reads the hours back from the gap between it and
 * the last call, so the one number a person set is the one number this line names.
 */

/** `2026-11-26 18:02` in UTC: the same moment in every reader's browser, and the same text a test can pin. */
const moment = (at: number): string => new Date(at).toISOString().slice(0, 16).replace('T', ' ')

/** `8 hours`, `1 hour`: the window as a person set it. */
const hours = (count: number): string => (count === 1 ? '1 hour' : `${String(count)} hours`)

const staleSignInHint = 'Sign in again with a fresh link from `notre web sign-in`, and this section can extend the new session.'

/**
 * The idle window one session lives under (`plugins.builtin.web-auth.config.sessionIdleHours`, when this installation set
 * it): the hours, and the last call those hours count from. Absent when this server configured no window, and when the
 * page signed in before it kept a session id and so has no row to read.
 */
export const SessionIdle = Schema.Struct({
  hours: Schema.Int,
  lastSeenAt: Schema.NullOr(Schema.Int),
})
export type SessionIdle = typeof SessionIdle.Type

export const SessionMessage = UiSchema.TaggedEnum({
  Loaded: { id: Schema.String, who: Schema.String, expiresAt: Schema.Int, idle: Schema.optionalKey(SessionIdle) },
  ClickedExtend: { days: Schema.Int },
  Extended: { expiresAt: Schema.Int },
  Failed: { message: Schema.String },
  /** Retry, after a first read that failed. */
  Retried: {},
})

/**
 * The session this browser keeps: its id and expiry, or empty strings and 0 when it signed in before they were kept — and,
 * from the row `web.sessions` holds for that id, the idle window it lives under. The window is read back from the row's
 * `idleAt` and last call rather than answered separately, so the one number a person configured is the number this section
 * names. An unreadable list, or a list without this page's row, says nothing about hours and leaves the date as the only
 * ending the section knows.
 */
export class LoadSession extends Command.Service<LoadSession>()('session-island/LoadSession', {
  args: {},
  success: SessionMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      /** The hours `idleAt` is measured with, from the last authenticated call or from creation while there was none. */
      const windowOf = (id: string): Effect.Effect<{ readonly idle: Option.Option<SessionIdle> }> =>
        client.invoke(webSessions, {}).pipe(
          Effect.map(({ sessions }) => {
            const own = sessions.find(row => row.id === id)
            if (own === undefined || own.idleAt === undefined) return { idle: Option.none<SessionIdle>() }
            const anchor = own.lastSeenAt ?? own.createdAt
            return { idle: Option.some({ hours: Math.round((own.idleAt - anchor) / (60 * 60 * 1000)), lastSeenAt: own.lastSeenAt }) }
          }),
          Effect.orElseSucceed(() => ({ idle: Option.none<SessionIdle>() })),
        )
      return (_args: {}) =>
        Effect.gen(function* () {
          const kept = LoginStore.stored()
          if (Option.isNone(kept)) return SessionMessage.Loaded({ id: '', who: '', expiresAt: 0 })
          const id = kept.value.sessionId ?? ''
          const { idle } = id === '' ? { idle: Option.none<SessionIdle>() } : yield* windowOf(id)

          const base = { id, who: kept.value.participant.id, expiresAt: kept.value.expiresAt ?? 0 }
          return Option.match(idle, {
            onNone: () => SessionMessage.Loaded(base),
            onSome: value => SessionMessage.Loaded({ ...base, idle: value }),
          })
        })
    }),
  )
}

/** `web.extend`: the server moves this session's expiry, and the page keeps the answer so the date is right at once. */
export class ExtendSession extends Command.Service<ExtendSession>()('session-island/ExtendSession', {
  args: { id: Schema.String, days: Schema.Int },
  success: SessionMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ id, days }: { readonly id: string; readonly days: number }) =>
        client.invoke(webExtend, { id, days }).pipe(
          Effect.tap(session => Effect.sync(() => LoginStore.touch(session.expiresAt))),
          Effect.match({
            onSuccess: session => SessionMessage.Extended({ expiresAt: session.expiresAt }),
            onFailure: error => SessionMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

const styles = {
  expiry: css.class({ margin: 0, fontSize: 'md', fontVariantNumeric: 'tabular-nums', overflowWrap: 'anywhere' }),
  lastActivity: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm', fontVariantNumeric: 'tabular-nums' }),
  actions: css.class({ display: 'flex', flexWrap: 'wrap', gap: 1 }),
}

const SessionModel = Schema.Struct({
  id: Schema.String,
  who: Schema.String,
  expiresAt: Schema.Int,
  /** The idle window this session lives under, read back from its own row; `null` when this server configured none. */
  idle: Schema.NullOr(SessionIdle),
  /** True until `LoadSession` answers: an empty expiry then means "not read yet", not "not known here". */
  reading: Schema.Boolean,
  busy: Schema.Boolean,
  notice: Schema.String,
  error: Schema.String,
})

type SessionModel = typeof SessionModel.Type

const SessionDef = Html.component({ name: 'Session', model: SessionModel, message: SessionMessage, events: IslandEvents })

/** One way to push the expiry out, in the words a person reads: a day, or a week. */
const extendButton = SessionDef.fragment((h, model: SessionModel, days: number) =>
  Button(h, { props: { type: 'button', disabled: model.busy || model.id === '' }, onPress: SessionMessage.ClickedExtend({ days }) })
    .attr('data-session-extend', String(days))
    .class(buttonClasses.secondarySm)
    .children(days === 1 ? 'Extend by 1 day' : `Extend by ${String(days)} days`),
)

/** What this session's ending reads as: the earlier of the idle window and the date, or the date alone. */
const ending = (model: SessionModel): string =>
  model.idle === null
    ? `This browser signs out at ${moment(model.expiresAt)} UTC.`
    : `This browser signs out after ${hours(model.idle.hours)} idle, or at ${moment(model.expiresAt)} UTC, whichever comes first.`

/** Where the idle window counts from: the last call this browser made, or the first one it will make. */
const lastActivity = (idle: SessionIdle): string =>
  idle.lastSeenAt === null
    ? 'This browser has made no call yet, so the idle window starts at its first one.'
    : `Last activity from this browser: ${moment(idle.lastSeenAt)} UTC.`

export const SessionNoDeps = SessionDef.make({
  init: $ => $.set({ id: '', who: '', expiresAt: 0, idle: null, reading: true, busy: false, notice: '', error: '' }).run(LoadSession.make({})),
  update: {
    // A page signed in before it kept a session id has no row to read a window from, so the date is the only ending.
    Loaded: ($, { id, who, expiresAt, idle }) => $.evolve({ id, who, expiresAt, idle: idle ?? null, reading: false }),
    ClickedExtend: ($, { days }) => $.evolve({ busy: true, notice: '', error: '' }).run(ExtendSession.make({ id: $.model.id, days })),
    Extended: ($, { expiresAt }) => $.evolve({ busy: false, expiresAt, notice: `This browser now signs out at ${moment(expiresAt)} UTC.` }),
    Failed: ($, { message }) => $.evolve({ busy: false, error: message }),
    Retried: $ => $.evolve({ error: '' }).run(LoadSession.make({})),
  },
  view: (h, model) =>
    h.section
      .attr('id', 'session-panel')
      .attr('aria-busy', String(model.busy))
      .class(settingsPanel)
      .children(
        model.error === ''
          ? h.p.attr('id', 'session-error')
          : model.reading
            ? h.div.attr('id', 'session-error').children(
                PanelParts.failedRead(h, {
                  title: 'Couldn’t read this browser’s session. Nothing was changed.',
                  reason: model.error,
                  retry: SessionMessage.Retried(),
                }),
              )
            : h.p.attr('id', 'session-error').attr('role', 'alert').class(inlineError).children(model.error),
        model.notice === '' ? [] : h.p.attr('id', 'session-notice').attr('role', 'status').class(settingsNote).children(model.notice),
        model.reading
          ? model.error === '' && h.p.attr('id', 'session-reading').attr('role', 'status').class(settingsNote).children('Reading this browser’s session…')
          : model.expiresAt === 0
            ? h.p
                .attr('id', 'session-unknown')
                .class(settingsNote)
                .children(`This browser’s session expiry is not known here, so it cannot be extended from this page. ${staleSignInHint}`)
            : h.div.children(
                h.p
                  .attr('id', 'session-expiry')
                  .attr('data-session-expires', String(model.expiresAt))
                  .attr('data-session-idle-hours', model.idle === null ? 'none' : String(model.idle.hours))
                  .class(styles.expiry)
                  .children(`Signed in as ${model.who}. ${ending(model)}`),
                model.idle === null ? [] : h.p.attr('id', 'session-last-activity').class(styles.lastActivity).children(lastActivity(model.idle)),
                h.div.class(styles.actions).children(extendButton(h, model, 1), extendButton(h, model, 7)),
              ),
        h.p
          .attr('id', 'session-note')
          .class(settingsNote)
          .children(
            'Extending keeps this browser signed in from now on. Past the longest session this server allows (the Sign-out timer setting), the extension waits for a person on the server to approve it, and a session that already ended cannot be extended.',
          ),
      ),
})

/** What the section tells the shell: the one upward event an island has. */
export const SessionEvents = IslandEvents

/** Session on Effect UI: its Commands read the stored session, its idle window and its extension through the page's connection. */
export const Session = SessionNoDeps.pipe(Component.provide([LoadSession.layer, ExtendSession.layer]))

export default { component: Session, events: SessionEvents } satisfies IslandModule
