import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { inlineError, phoneTargets, settingsNote, settingsPanel } from '@notrecode/web-plugin/design'
import { Effect, Option, Redacted, Schema } from 'effect'
import { PhonePinStatus } from '../contracts.ts'
import { LoginStore } from '../login-store.ts'
import { PhoneLock, PhoneLockFailed } from '../web/phone-lock.ts'

/**
 * Settings › Phone lock: the optional four-digit PIN that locks this person's phones after some minutes unused. A phone
 * types the current PIN to change anything; a computer signed in as the same person does not, which is the way back from
 * a forgotten PIN. The digits leave this section once, in the request that sets or proves them.
 */
const Pin = Schema.Redacted(Schema.String)

export const PhoneLockSettingsMessage = UiSchema.TaggedEnum({
  Loaded: { status: PhonePinStatus },
  /** This browser holds no session of its own (the page on the server's machine), so it has no phone lock to set. */
  NoSession: {},
  LoadFailed: { message: Schema.String },
  TypedPin: { value: Schema.String },
  TypedAgain: { value: Schema.String },
  TypedCurrent: { value: Schema.String },
  TypedMinutes: { value: Schema.String },
  PressedSave: {},
  PressedOff: {},
  PressedLock: {},
  Saved: { status: PhonePinStatus, notice: Schema.String },
  Failed: { message: Schema.String },
})

const refused = (failure: PhoneLockFailed): string => `${failure.message}. ${failure.hint}`

const step = (input: Omit<Parameters<typeof PhoneLock.step>[0], 'token'>): Effect.Effect<PhonePinStatus, PhoneLockFailed> =>
  Option.match(LoginStore.stored(), {
    onNone: () => Effect.fail(new PhoneLockFailed({ message: 'this browser is signed out', hint: 'Reload the page and sign in again.', status: 401 })),
    onSome: session => PhoneLock.step({ ...input, token: session.token }),
  })

export class LoadPhoneLock extends Command.Service<LoadPhoneLock>()('phone-lock-settings/Load', {
  args: {},
  success: PhoneLockSettingsMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.succeed((_args: {}) =>
      Option.isNone(LoginStore.stored())
        ? Effect.succeed(PhoneLockSettingsMessage.NoSession())
        : step({ step: 'status' }).pipe(
            Effect.match({
              onSuccess: status => PhoneLockSettingsMessage.Loaded({ status }),
              onFailure: failure => PhoneLockSettingsMessage.LoadFailed({ message: refused(failure) }),
            }),
          ),
    ),
  )
}

export class SavePhoneLock extends Command.Service<SavePhoneLock>()('phone-lock-settings/Save', {
  args: { pin: Pin, current: Pin, afterMinutes: Schema.Int },
  success: PhoneLockSettingsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.succeed((args: { readonly pin: Redacted.Redacted<string>; readonly current: Redacted.Redacted<string>; readonly afterMinutes: number }) => {
      const pin = Redacted.value(args.pin)
      const current = Redacted.value(args.current)
      return step({ step: 'save', body: { afterMinutes: args.afterMinutes, ...(pin === '' ? {} : { pin }), ...(current === '' ? {} : { current }) } }).pipe(
        Effect.tap(status => Effect.sync(() => PhoneLock.changed(status))),
        Effect.match({
          onSuccess: status => PhoneLockSettingsMessage.Saved({ status, notice: 'Saved. It covers every phone you are signed in on.' }),
          onFailure: failure => PhoneLockSettingsMessage.Failed({ message: refused(failure) }),
        }),
      )
    }),
  )
}

export class ClearPhoneLock extends Command.Service<ClearPhoneLock>()('phone-lock-settings/Clear', {
  args: { current: Pin },
  success: PhoneLockSettingsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.succeed((args: { readonly current: Redacted.Redacted<string> }) => {
      const current = Redacted.value(args.current)
      return step({ step: 'clear', body: current === '' ? {} : { current } }).pipe(
        Effect.tap(status => Effect.sync(() => PhoneLock.changed(status))),
        Effect.match({
          onSuccess: status => PhoneLockSettingsMessage.Saved({ status, notice: 'The phone lock is off. Your phones no longer ask for a PIN.' }),
          onFailure: failure => PhoneLockSettingsMessage.Failed({ message: refused(failure) }),
        }),
      )
    }),
  )
}

/** Locks this phone at once; the reload draws its PIN screen. */
export class LockPhoneNow extends Command.Service<LockPhoneNow>()('phone-lock-settings/LockNow', {
  args: {},
  success: PhoneLockSettingsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.succeed((_args: {}) =>
      step({ step: 'activity', body: { lock: true } }).pipe(
        Effect.tap(() => Effect.sync(() => globalThis.location.reload())),
        Effect.match({
          onSuccess: status => PhoneLockSettingsMessage.Saved({ status, notice: 'Locking this phone…' }),
          onFailure: failure => PhoneLockSettingsMessage.Failed({ message: refused(failure) }),
        }),
      ),
    ),
  )
}

const Model = Schema.Struct({
  /** `reading` until the server answers; `none` when this browser holds no session of its own. */
  phase: Schema.Literals(['reading', 'none', 'unread', 'ready']),
  status: Schema.NullOr(PhonePinStatus),
  pin: Pin,
  again: Pin,
  current: Pin,
  minutes: Schema.String,
  busy: Schema.Boolean,
  notice: Schema.String,
  error: Schema.String,
})
type Model = typeof Model.Type

const blank = Redacted.make('')
const digits = (value: string) => Redacted.make(PhoneLock.digitsOf(value, 4))
const sizeOf = (pin: Redacted.Redacted<string>): number => Redacted.value(pin).length

/** What the form still needs before the server is asked; null when it may be sent. */
const problemOf = (model: Model, action: 'save' | 'off'): string | null => {
  const configured = model.status?.configured === true
  if (configured && model.status?.phone === true && sizeOf(model.current) !== 4) return 'Type your current PIN to change the phone lock.'
  if (action === 'off') return null
  if (!(configured && sizeOf(model.pin) === 0) && sizeOf(model.pin) !== 4) return 'Choose a PIN of exactly four digits.'
  if (Redacted.value(model.pin) !== Redacted.value(model.again)) return 'The two PINs differ. Type the same four digits twice.'
  const minutes = Number(model.minutes)
  if (model.minutes === '' || minutes < 1 || minutes > 1440) return 'Lock after 1 to 1440 minutes.'
  return null
}

const styles = {
  field: css.class({ display: 'flex', flexDirection: 'column', gap: 0.75, maxWidth: '16rem' }),
  label: css.class({ color: 'fg-muted', fontSize: 'xs', fontWeight: 'medium' }),
  input: css.class({
    boxSizing: 'border-box',
    width: '100%',
    height: '32px',
    paddingInline: 1.25,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
    color: 'fg',
    fontSize: 'md',
    _focus: { borderColor: 'accent' },
    phone: { height: 'tap' },
  }),
  state: css.class({ margin: 0, fontSize: 'md' }),
  actions: css.class({ display: 'flex', flexWrap: 'wrap', gap: 1 }),
}

const PhoneLockDef = Html.component({ name: 'PhoneLockSettings', model: Model, message: PhoneLockSettingsMessage, events: IslandEvents })

const pinField = PhoneLockDef.fragment(
  (
    h,
    model: Model,
    field: {
      readonly id: string
      readonly label: string
      readonly value: Redacted.Redacted<string>
      readonly typed: 'TypedPin' | 'TypedAgain' | 'TypedCurrent'
    },
  ) =>
    h.div.class(styles.field).children(
      h.label.attr('for', field.id).class(styles.label).children(field.label),
      h.input
        .attr('id', field.id)
        .attr('type', 'password')
        .attr('inputmode', 'numeric')
        .attr('maxlength', '4')
        .attr('autocomplete', 'off')
        .attr('data-webmcp-sensitive', '')
        .attr('disabled', model.busy ? '' : undefined)
        .class(styles.input)
        .value(Redacted.value(field.value))
        .on('input', ({ value }) => PhoneLockSettingsMessage[field.typed]({ value })),
    ),
)

const minutesWords = (count: number): string => (count === 1 ? '1 minute' : `${String(count)} minutes`)

const form = PhoneLockDef.fragment((h, model: Model, status: PhonePinStatus) =>
  h.form
    .attr('id', 'phone-lock-form')
    .class(`${settingsPanel} ${phoneTargets}`)
    .on('submit', () => PhoneLockSettingsMessage.PressedSave(), { preventDefault: true })
    .children(
      h.p
        .attr('id', 'phone-lock-state')
        .class(styles.state)
        .children(
          status.configured ? `Enabled: your phones lock after ${minutesWords(status.afterMinutes)} unused.` : 'Disabled: your phones never ask for a PIN.',
        ),
      status.configured && status.phone && pinField(h, model, { id: 'phone-lock-current', label: 'Current PIN', value: model.current, typed: 'TypedCurrent' }),
      pinField(h, model, {
        id: 'phone-lock-new',
        label: status.configured ? 'New four-digit PIN (empty keeps the current one)' : 'Four-digit PIN',
        value: model.pin,
        typed: 'TypedPin',
      }),
      pinField(h, model, { id: 'phone-lock-again', label: 'The same PIN again', value: model.again, typed: 'TypedAgain' }),
      h.div.class(styles.field).children(
        h.label.attr('for', 'phone-lock-minutes').class(styles.label).children('Lock after (minutes unused)'),
        h.input
          .attr('id', 'phone-lock-minutes')
          .attr('type', 'text')
          .attr('inputmode', 'numeric')
          .attr('autocomplete', 'off')
          .attr('disabled', model.busy ? '' : undefined)
          .class(styles.input)
          .value(model.minutes)
          .on('input', ({ value }) => PhoneLockSettingsMessage.TypedMinutes({ value })),
      ),
      h.div.class(styles.actions).children(
        Button(h, { props: { type: 'submit', disabled: model.busy } })
          .attr('id', 'phone-lock-save')
          .class(buttonClasses.primarySm)
          .children(status.configured ? 'Save' : 'Enable'),
        status.configured &&
          status.phone &&
          Button(h, { props: { type: 'button', disabled: model.busy }, onPress: PhoneLockSettingsMessage.PressedLock() })
            .attr('id', 'phone-lock-now')
            .class(buttonClasses.secondarySm)
            .children('Lock now'),
        status.configured &&
          Button(h, { props: { type: 'button', disabled: model.busy }, onPress: PhoneLockSettingsMessage.PressedOff() })
            .attr('id', 'phone-lock-off')
            .class(buttonClasses.secondarySm)
            .children('Disable'),
      ),
    ),
)

export const PhoneLockSettingsNoDeps = PhoneLockDef.make({
  init: $ =>
    $.set({ phase: 'reading', status: null, pin: blank, again: blank, current: blank, minutes: '', busy: false, notice: '', error: '' }).run(
      LoadPhoneLock.make({}),
    ),
  update: {
    Loaded: ($, { status }) => $.evolve({ phase: 'ready', status, minutes: String(status.afterMinutes) }),
    NoSession: $ => $.evolve({ phase: 'none' }),
    LoadFailed: ($, { message }) => $.evolve({ phase: 'unread', error: message }),
    TypedPin: ($, { value }) => $.evolve({ pin: digits(value), notice: '', error: '' }),
    TypedAgain: ($, { value }) => $.evolve({ again: digits(value), notice: '', error: '' }),
    TypedCurrent: ($, { value }) => $.evolve({ current: digits(value), notice: '', error: '' }),
    TypedMinutes: ($, { value }) => $.evolve({ minutes: PhoneLock.digitsOf(value, 4), notice: '', error: '' }),
    PressedSave: $ => {
      if ($.model.busy || $.model.phase !== 'ready') return $
      const problem = problemOf($.model, 'save')
      if (problem !== null) return $.evolve({ notice: '', error: problem })
      return $.evolve({ busy: true, notice: '', error: '' }).run(
        SavePhoneLock.make({ pin: $.model.pin, current: $.model.current, afterMinutes: Number($.model.minutes) }),
      )
    },
    PressedOff: $ => {
      const problem = problemOf($.model, 'off')
      if (problem !== null) return $.evolve({ notice: '', error: problem })
      return $.evolve({ busy: true, notice: '', error: '' }).run(ClearPhoneLock.make({ current: $.model.current }))
    },
    PressedLock: $ => $.evolve({ busy: true, notice: '', error: '' }).run(LockPhoneNow.make({})),
    Saved: ($, { status, notice }) =>
      $.evolve({ busy: false, status, notice, error: '', pin: blank, again: blank, current: blank, minutes: String(status.afterMinutes) }),
    Failed: ($, { message }) => $.evolve({ busy: false, error: message, current: blank }),
  },
  view: (h, model) =>
    h.section
      .attr('id', 'phone-lock-panel')
      .attr('aria-busy', String(model.busy || model.phase === 'reading'))
      .class(settingsPanel)
      .children(
        model.error === ''
          ? h.p.attr('id', 'phone-lock-settings-error')
          : h.p.attrs({ id: 'phone-lock-settings-error', role: 'alert' }).class(inlineError).children(model.error),
        model.notice === '' ? [] : h.p.attrs({ id: 'phone-lock-notice', role: 'status' }).class(settingsNote).children(model.notice),
        model.phase === 'reading' && h.p.attr('role', 'status').class(settingsNote).children('Reading the phone lock…'),
        model.phase === 'none' &&
          h.p
            .attr('id', 'phone-lock-none')
            .class(settingsNote)
            .children(
              'This page is open on the server itself, without a sign-in of its own. Set the phone lock from your phone, or from a browser signed in with notre web sign-in.',
            ),
        model.status !== null && !model.status.offered && h.p.attr('id', 'phone-lock-guest').class(settingsNote).children('A guest session has no phone lock.'),
        model.status !== null && model.status.offered && form(h, model, model.status),
        model.status !== null &&
          model.status.offered &&
          h.p
            .attr('id', 'phone-lock-note')
            .class(settingsNote)
            .children(
              'One PIN covers every phone and tablet you are signed in on. Desktop browsers never lock. Forgot the PIN? Change it here from a desktop browser signed in as you, or run notre web pin remove on the server.',
            ),
        model.status !== null &&
          model.status.offered &&
          h.p
            .attr('id', 'phone-lock-limits')
            .class(settingsNote)
            .children(
              'What it does not cover: a browser that presents itself as a desktop browser is not locked, even on a phone, and a desktop browser signed in as you can change or remove the PIN without typing it.',
            ),
      ),
})

export const PhoneLockSettings = PhoneLockSettingsNoDeps.pipe(
  Component.provide([LoadPhoneLock.layer, SavePhoneLock.layer, ClearPhoneLock.layer, LockPhoneNow.layer]),
)

export default { component: PhoneLockSettings, events: IslandEvents } satisfies IslandModule
