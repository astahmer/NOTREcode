import { Command, Component, UiSchema } from '@effect/ui'
import { BrowserHost, Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { inlineError } from '@notrecode/web-plugin/design'
import { Effect, Redacted, Schema } from 'effect'
import { PhoneLock } from './phone-lock.ts'

/**
 * The PIN screen of a locked phone: the whole page, drawn instead of the app, so nothing of a thread is in the document
 * behind it. The fourth digit sends the PIN; the right one reloads the address the phone was on.
 */
export const PhoneLockMessage = UiSchema.TaggedEnum({
  Typed: { value: Schema.String },
  Submitted: {},
  Unlocked: {},
  Refused: { message: Schema.String, hint: Schema.String },
})

const Pin = Schema.Redacted(Schema.String)

export class UnlockPhone extends Command.Service<UnlockPhone>()('phone-lock/Unlock', {
  args: { token: Pin, pin: Pin },
  success: PhoneLockMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ token, pin }: { readonly token: Redacted.Redacted<string>; readonly pin: Redacted.Redacted<string> }) =>
      PhoneLock.step({ step: 'unlock', token: Redacted.value(token), body: { pin: Redacted.value(pin) } }).pipe(
        Effect.tap(() => Effect.sync(() => globalThis.location.reload())),
        Effect.match({
          onSuccess: () => PhoneLockMessage.Unlocked(),
          onFailure: failure => PhoneLockMessage.Refused({ message: failure.message, hint: failure.hint }),
        }),
      ),
    ),
  )
}

const styles = {
  page: css.class({
    boxSizing: 'border-box',
    display: 'flex',
    flexDirection: 'column',
    gap: 2,
    maxWidth: '20rem',
    marginInline: 'auto',
    paddingBlock: 6,
    paddingInline: 3,
    color: 'fg',
    backgroundColor: 'bg',
  }),
  title: css.class({ margin: 0, fontSize: 'lg', fontWeight: 'semibold' }),
  lead: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm' }),
  label: css.class({ color: 'fg-muted', fontSize: 'xs', fontWeight: 'medium' }),
  input: css.class({
    boxSizing: 'border-box',
    width: '100%',
    height: '56px',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
    color: 'fg',
    fontFamily: 'mono',
    fontSize: 'lg',
    textAlign: 'center',
    letterSpacing: 'open',
    _focus: { borderColor: 'accent' },
  }),
}

const PhoneLockDef = Html.component({
  name: 'PhoneLock',
  props: Schema.Struct({ token: Schema.String, error: Schema.String }),
  model: Schema.Struct({ pin: Pin, busy: Schema.Boolean, error: Schema.String, hint: Schema.String }),
  message: PhoneLockMessage,
})

export const PhoneLockNoDeps = PhoneLockDef.make({
  init: $ => $.set({ pin: Redacted.make(''), busy: false, error: $.props.error, hint: '' }),
  update: {
    Typed: ($, { value }) => {
      if ($.model.busy) return $
      const pin = Redacted.make(PhoneLock.digitsOf(value, 4))
      const next = $.evolve({ pin, error: '', hint: '' })
      return Redacted.value(pin).length === 4 ? next.evolve({ busy: true }).run(UnlockPhone.make({ token: Redacted.make($.props.token), pin })) : next
    },
    Submitted: $ => {
      if ($.model.busy) return $
      if (Redacted.value($.model.pin).length !== 4) return $.evolve({ error: 'Type the four digits of your PIN.', hint: '' })
      return $.evolve({ busy: true, error: '', hint: '' }).run(UnlockPhone.make({ token: Redacted.make($.props.token), pin: $.model.pin }))
    },
    // The page reloads into the app: it stays busy until it does.
    Unlocked: $ => $,
    Refused: ($, { message, hint }) => $.evolve({ busy: false, pin: Redacted.make(''), error: message, hint }),
  },
  view: (h, model) =>
    h.form
      .attr('id', 'phone-lock')
      .attr('aria-busy', String(model.busy))
      .class(styles.page)
      .on('submit', () => PhoneLockMessage.Submitted(), { preventDefault: true })
      .children(
        h.h1.class(styles.title).children('NOTREcode is locked'),
        h.p.class(styles.lead).children('Type your PIN to go on where you were.'),
        h.label.attr('for', 'phone-lock-pin').class(styles.label).children('Four-digit PIN'),
        h.input
          .attr('id', 'phone-lock-pin')
          .attr('type', 'password')
          .attr('inputmode', 'numeric')
          .attr('pattern', '[0-9]*')
          .attr('maxlength', '4')
          .attr('autocomplete', 'off')
          .attr('autofocus', '')
          .attr('data-webmcp-sensitive', '')
          .attr('aria-describedby', 'phone-lock-error')
          .class(styles.input)
          .value(Redacted.value(model.pin))
          .on('input', ({ value }) => PhoneLockMessage.Typed({ value })),
        Button(h, { props: { type: 'submit', disabled: model.busy } })
          .attr('id', 'phone-lock-submit')
          .class(buttonClasses.primary)
          .children(model.busy ? 'Unlocking…' : 'Unlock'),
        model.error === '' ? h.p.attr('id', 'phone-lock-error') : h.p.attrs({ id: 'phone-lock-error', role: 'alert' }).class(inlineError).children(model.error),
        model.hint === '' ? [] : h.p.attr('id', 'phone-lock-hint').class(styles.lead).children(model.hint),
      ),
})

const LockScreen = PhoneLockNoDeps.pipe(Component.provide(UnlockPhone.layer))

/** Mounts the PIN screen in place of the app; it owns `#app` until the PIN is right and the page reloads. */
export const mountPhoneLock = (container: HTMLElement, props: { readonly token: string; readonly error: string }): void => {
  // The mount's Scope is the page's: its finalizers unmount the root, so the fiber must outlive the first render.
  Effect.runFork(
    Effect.scoped(
      Effect.gen(function* () {
        yield* BrowserHost.mountEffect(LockScreen, props, container, { head: false })
        yield* Effect.never
      }),
    ),
  )
}
