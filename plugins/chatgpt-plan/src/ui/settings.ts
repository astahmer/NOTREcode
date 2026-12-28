import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes, inlineError, phoneTargets, settingsNote, settingsPanel } from '@notrecode/web-plugin/design'
import { describeError } from '@notrecode/web-plugin/errors'
import { externalLink } from '@notrecode/web-plugin/link-nodes'
import { openLink } from '@notrecode/web-plugin/open-link'
import { PageVisibility } from '@notrecode/web-plugin/visibility'
import { Effect, Redacted, Schema, Stream } from 'effect'
import { planCancelSignIn, planCompleteSignIn, planSignIn, planSignOut, PlanStatus, planStatus } from '../contracts.ts'

/**
 * Settings › ChatGPT plan. A person signs in on OpenAI's own page: this section opens it, then says where the sign-in
 * stands. The page's last address is pasted only when the browser is on another machine than the server; it holds a
 * one-time code, so it stays out of every readable state and is emptied once sent.
 */
const Secret = Schema.Redacted(Schema.String)
const blank = Redacted.make('')

export const PlanSettingsMessage = UiSchema.TaggedEnum({
  Loaded: { status: PlanStatus },
  LoadFailed: { message: Schema.String },
  PressedRetry: {},
  PressedSignIn: { differentAccount: Schema.Boolean },
  SignInStarted: { address: Secret },
  TypedAddress: { value: Secret },
  PressedFinish: {},
  PressedCancel: {},
  PressedSignOut: {},
  SignedOut: { status: PlanStatus, notice: Schema.String },
  PressedGotIt: {},
  Failed: { message: Schema.String },
})

const failed = (error: unknown) => PlanSettingsMessage.Failed({ message: describeError(error) })

const readStatus = Effect.gen(function* () {
  const client = yield* KernelClient

  return yield* client.invoke(planStatus, {}).pipe(
    Effect.match({
      onSuccess: status => PlanSettingsMessage.Loaded({ status }),
      onFailure: error => PlanSettingsMessage.LoadFailed({ message: describeError(error) }),
    }),
  )
})

export class LoadPlan extends Command.Service<LoadPlan>()('chatgpt-plan-settings/Load', { args: {}, success: PlanSettingsMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () => readStatus.pipe(Effect.provideService(KernelClient, client))
    }),
  )
}

export class StartSignIn extends Command.Service<StartSignIn>()('chatgpt-plan-settings/SignIn', {
  args: { differentAccount: Schema.Boolean },
  success: PlanSettingsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ differentAccount }: { readonly differentAccount: boolean }) =>
        client.invoke(planSignIn, differentAccount ? { differentAccount } : {}).pipe(
          Effect.tap(({ address }) => Effect.sync(() => openLink(address))),
          Effect.match({ onSuccess: ({ address }) => PlanSettingsMessage.SignInStarted({ address: Redacted.make(address) }), onFailure: failed }),
        )
    }),
  )
}

export class FinishSignIn extends Command.Service<FinishSignIn>()('chatgpt-plan-settings/Finish', {
  args: { address: Secret },
  success: PlanSettingsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ address }: { readonly address: Redacted.Redacted<string> }) =>
        client.invoke(planCompleteSignIn, { address }).pipe(Effect.match({ onSuccess: status => PlanSettingsMessage.Loaded({ status }), onFailure: failed }))
    }),
  )
}

export class CancelSignIn extends Command.Service<CancelSignIn>()('chatgpt-plan-settings/Cancel', { args: {}, success: PlanSettingsMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () => client.invoke(planCancelSignIn, {}).pipe(Effect.match({ onSuccess: status => PlanSettingsMessage.Loaded({ status }), onFailure: failed }))
    }),
  )
}

const signedOutNotices = {
  withdrawn: 'Signed out. OpenAI confirmed that this app may no longer use the plan.',
  unconfirmed: 'Signed out here, but OpenAI did not confirm it. Disconnect NOTREcode in ChatGPT’s settings to be sure.',
  'nothing-held': 'Nothing was signed in.',
} as const

export class SignOut extends Command.Service<SignOut>()('chatgpt-plan-settings/SignOut', { args: {}, success: PlanSettingsMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        client.invoke(planSignOut, {}).pipe(
          Effect.match({
            onSuccess: ({ outcome, status }) => PlanSettingsMessage.SignedOut({ status, notice: signedOutNotices[outcome] }),
            onFailure: failed,
          }),
        )
    }),
  )
}

const Model = Schema.Struct({
  status: Schema.NullOr(PlanStatus),
  /** OpenAI's page for the sign-in this section started; empty when another page started it. */
  page: Secret,
  pasted: Secret,
  busy: Schema.Boolean,
  /** The person has just signed in here for the first time and has not yet pressed Got it. */
  confirm: Schema.Boolean,
  /** Whether the sign-in under way began signed out: only then is its end confirmed. */
  first: Schema.Boolean,
  notice: Schema.String,
  error: Schema.String,
})
type Model = typeof Model.Type

const styles = {
  block: css.class({ display: 'flex', flexDirection: 'column', gap: 1 }),
  title: css.class({ margin: 0, fontSize: 'md', fontWeight: 'medium', overflowWrap: 'anywhere' }),
  actions: css.class({ display: 'flex', flexWrap: 'wrap', gap: 1 }),
  field: css.class({ display: 'flex', flexDirection: 'column', gap: 0.75, maxWidth: '32rem' }),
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
    phone: { height: '44px' },
  }),
}

const PlanDef = Html.component({ name: 'ChatGptPlanSettings', model: Model, message: PlanSettingsMessage, events: IslandEvents })
type Pressed = typeof PlanSettingsMessage.Type

const button = PlanDef.fragment((h, model: Model, input: { readonly id: string; readonly label: string; readonly press: Pressed; readonly main?: boolean }) =>
  Button(h, { props: { type: 'button', disabled: model.busy }, onPress: input.press })
    .attr('id', input.id)
    .class(input.main === true ? buttonClasses.primarySm : buttonClasses.secondarySm)
    .children(input.label),
)

const manageUsage = PlanDef.fragment((h, status: PlanStatus) =>
  h.p
    .attr('id', 'chatgpt-plan-usage')
    .class(settingsNote)
    .children(
      externalLink(h, status.usage, ['Manage usage']),
      ' in ChatGPT: what is left of the plan, a weekly limit for this app, and whether it may use credits after the plan’s limit.',
    ),
)

const continueButton = PlanDef.fragment((h, model: Model) =>
  button(h, model, {
    id: 'chatgpt-plan-sign-in',
    label: 'Continue with ChatGPT',
    press: PlanSettingsMessage.PressedSignIn({ differentAccount: false }),
    main: true,
  }),
)

const signOutButton = PlanDef.fragment((h, model: Model) =>
  button(h, model, { id: 'chatgpt-plan-sign-out', label: 'Sign out', press: PlanSettingsMessage.PressedSignOut() }),
)

const signedOutView = PlanDef.fragment((h, model: Model, status: PlanStatus) =>
  h.div.class(styles.block).children(
    h.p.attr('id', 'chatgpt-plan-state').class(styles.title).children('Use your ChatGPT plan'),
    h.p.class(settingsNote).children('Use the models of your ChatGPT plan in this app.'),
    h.p
      .attr('id', 'chatgpt-plan-money')
      .class(settingsNote)
      .children(
        'When the plan is used up, ChatGPT may go on with credits you paid for. You can switch that off for this app in ChatGPT, once it is connected: ',
        externalLink(h, status.usage, ['Manage usage']),
        '.',
      ),
    h.p.class(settingsNote).children('OpenAI’s page asks you to allow it. NOTREcode itself charges nothing, and an OpenAI API key you added stays separate.'),
    h.div.class(styles.actions).children(continueButton(h, model)),
  ),
)

const waitingView = PlanDef.fragment((h, model: Model) => {
  const page = Redacted.value(model.page)
  return h.form
    .attr('id', 'chatgpt-plan-waiting')
    .class(styles.block)
    .on('submit', () => PlanSettingsMessage.PressedFinish(), { preventDefault: true })
    .children(
      h.p.attrs({ id: 'chatgpt-plan-state', role: 'status' }).class(styles.title).children('Finish the sign-in on ChatGPT’s page'),
      page === ''
        ? h.p.class(settingsNote).children('It was started in another tab. This section updates by itself; to get a new page, cancel and start again.')
        : h.p.class(settingsNote).children('This section updates by itself. No page? ', externalLink(h, page, ['Open the sign-in page'])),
      h.div.class(styles.field).children(
        h.label.attr('for', 'chatgpt-plan-address').class(styles.label).children('Page did not load at the end? Paste its address'),
        h.input
          .attr('id', 'chatgpt-plan-address')
          .attr('type', 'text')
          .attr('inputmode', 'url')
          .attr('autocomplete', 'off')
          .attr('spellcheck', 'false')
          .attr('placeholder', 'http://127.0.0.1:…/auth/callback?…')
          .attr('data-webmcp-sensitive', '')
          .attr('disabled', model.busy ? '' : undefined)
          .class(styles.input)
          .value(Redacted.value(model.pasted))
          .on('input', ({ value }) => PlanSettingsMessage.TypedAddress({ value: Redacted.make(value.trim()) })),
      ),
      h.p
        .class(settingsNote)
        .children('Needed only when this browser is on another machine than NOTREcode. Close that page afterwards. The sign-in ends after ten minutes.'),
      h.div.class(styles.actions).children(
        Button(h, { props: { type: 'submit', disabled: model.busy } })
          .attr('id', 'chatgpt-plan-finish')
          .class(buttonClasses.secondarySm)
          .children('Finish sign-in'),
        button(h, model, { id: 'chatgpt-plan-cancel', label: 'Cancel', press: PlanSettingsMessage.PressedCancel() }),
      ),
    )
})

const signedInView = PlanDef.fragment((h, model: Model, status: PlanStatus) =>
  h.div.class(styles.block).children(
    model.confirm &&
      h.div
        .attrs({ id: 'chatgpt-plan-confirm', role: 'status' })
        .class(styles.block)
        .children(
          h.p.class(styles.title).children('You’re using your ChatGPT plan'),
          h.p.class(settingsNote).children('Eligible requests you choose it for use the plan. You can change that at any time in ChatGPT’s settings.'),
          h.div
            .class(styles.actions)
            .children(button(h, model, { id: 'chatgpt-plan-got-it', label: 'Got it', press: PlanSettingsMessage.PressedGotIt(), main: true })),
        ),
    h.p
      .attr('id', 'chatgpt-plan-state')
      .class(styles.title)
      .children(status.email === null ? 'Signed in with ChatGPT' : `Signed in as ${status.email}`),
    h.p
      .class(settingsNote)
      .children(
        'To use it, choose a ChatGPT plan model in a thread’s model picker. Only you can choose it. After that, everything in that thread uses the plan, including messages from agents and automations.',
      ),
    manageUsage(h, status),
    h.div
      .class(styles.actions)
      .children(
        button(h, model, { id: 'chatgpt-plan-other', label: 'Use another account', press: PlanSettingsMessage.PressedSignIn({ differentAccount: true }) }),
        signOutButton(h, model),
      ),
  ),
)

const notGrantedView = PlanDef.fragment((h, model: Model, status: PlanStatus) =>
  h.div
    .class(styles.block)
    .children(
      h.p.attr('id', 'chatgpt-plan-state').class(styles.title).children('Signed in, but this app may not use the plan'),
      h.p.class(settingsNote).children('Continue with ChatGPT again and allow the use of your plan on its page.'),
      manageUsage(h, status),
      h.div.class(styles.actions).children(continueButton(h, model), signOutButton(h, model)),
    ),
)

const unknownView = PlanDef.fragment((h, model: Model) =>
  h.div.class(styles.block).children(
    h.p.attr('id', 'chatgpt-plan-state').class(styles.title).children('The kept sign-in could not be read'),
    h.div.class(styles.actions).children(
      button(h, model, { id: 'chatgpt-plan-retry', label: 'Try again', press: PlanSettingsMessage.PressedRetry(), main: true }),
      button(h, model, {
        id: 'chatgpt-plan-sign-in',
        label: 'Continue with ChatGPT',
        press: PlanSettingsMessage.PressedSignIn({ differentAccount: false }),
      }),
    ),
  ),
)

const stateView = PlanDef.fragment((h, model: Model, status: PlanStatus) => {
  switch (status.state) {
    case 'signed-out':
      return signedOutView(h, model, status)
    case 'waiting':
      return waitingView(h, model)
    case 'signed-in':
      return signedInView(h, model, status)
    case 'not-granted':
      return notGrantedView(h, model, status)
    case 'unknown':
      return unknownView(h, model)
  }
})

/** What the section says is wrong: its own failed press first, then what the last sign-in left. */
const problemOf = (model: Model): string => {
  if (model.error !== '') return model.error
  const problem = model.status?.problem ?? null

  return problem === null ? '' : `${problem.message} ${problem.hint}`
}

export const PlanSettingsNoDeps = PlanDef.make({
  init: $ => $.set({ status: null, page: blank, pasted: blank, busy: false, confirm: false, first: false, notice: '', error: '' }).run(LoadPlan.make({})),
  subscriptions: ({ model }) => [
    // OpenAI's page answers the server, not this page. Asked only while a sign-in waits, which is ten minutes at most.
    model.status?.state === 'waiting' && Subscription.make('waiting', PageVisibility.poll('2 seconds').pipe(Stream.mapEffect(() => readStatus))),
  ],
  update: {
    Loaded: ($, { status }) => {
      if (status.state === 'waiting') return $.evolve({ status, busy: false })
      const ended = $.model.status?.state === 'waiting'

      return $.evolve({
        status,
        busy: false,
        error: '',
        page: blank,
        pasted: blank,
        confirm: status.state === 'signed-in' && ($.model.confirm || (ended && $.model.first)),
        first: false,
      })
    },
    LoadFailed: ($, { message }) => $.evolve({ busy: false, error: message }),
    PressedRetry: $ => $.evolve({ busy: true, error: '' }).run(LoadPlan.make({})),
    PressedSignIn: ($, { differentAccount }) =>
      $.model.busy
        ? $
        : $.evolve({ busy: true, notice: '', error: '', confirm: false, first: $.model.status?.state === 'signed-out' }).run(
            StartSignIn.make({ differentAccount }),
          ),
    SignInStarted: ($, { address }) =>
      $.evolve({ busy: false, page: address, status: $.model.status === null ? null : { ...$.model.status, state: 'waiting', problem: null } }),
    TypedAddress: ($, { value }) => $.evolve({ pasted: value, error: '' }),
    PressedFinish: $ => {
      if ($.model.busy) return $
      if (Redacted.value($.model.pasted) === '') return $.evolve({ error: 'Paste the address of the page the sign-in ended on.' })

      return $.evolve({ busy: true, error: '', pasted: blank }).run(FinishSignIn.make({ address: $.model.pasted }))
    },
    PressedCancel: $ => $.evolve({ busy: true, error: '', first: false }).run(CancelSignIn.make({})),
    PressedSignOut: $ => ($.model.busy ? $ : $.evolve({ busy: true, notice: '', error: '', confirm: false }).run(SignOut.make({}))),
    SignedOut: ($, { status, notice }) => $.evolve({ busy: false, status, notice, page: blank, pasted: blank, first: false }),
    PressedGotIt: $ => $.evolve({ confirm: false }),
    Failed: ($, { message }) => $.evolve({ busy: false, error: message }),
  },
  view: (h, model) => {
    const problem = problemOf(model)
    return h.section
      .attr('id', 'chatgpt-plan-panel')
      .attr('aria-busy', String(model.busy || model.status === null))
      .class(classes(settingsPanel, phoneTargets))
      .children(
        problem !== '' && h.p.attrs({ id: 'chatgpt-plan-problem', role: 'alert' }).class(inlineError).children(problem),
        model.notice !== '' && h.p.attrs({ id: 'chatgpt-plan-notice', role: 'status' }).class(settingsNote).children(model.notice),
        model.status === null && model.error === '' && h.p.attr('role', 'status').class(settingsNote).children('Reading the ChatGPT sign-in…'),
        model.status === null &&
          model.error !== '' &&
          h.div
            .class(styles.actions)
            .children(button(h, model, { id: 'chatgpt-plan-retry', label: 'Try again', press: PlanSettingsMessage.PressedRetry(), main: true })),
        model.status !== null && stateView(h, model, model.status),
      )
  },
})

export const PlanSettings = PlanSettingsNoDeps.pipe(
  Component.provide([LoadPlan.layer, StartSignIn.layer, FinishSignIn.layer, CancelSignIn.layer, SignOut.layer]),
)

export default { component: PlanSettings, events: IslandEvents } satisfies IslandModule
