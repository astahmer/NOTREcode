// @vitest-environment happy-dom
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Redacted } from 'effect'
import type { PlanStatus } from '../src/contracts.ts'
import { PlanLine, PlanLineMessage, showsPlan } from '../src/ui/composer-line.ts'
import PlanIsland, {
  CancelSignIn,
  FinishSignIn,
  LoadPlan,
  PlanSettings,
  PlanSettingsMessage,
  PlanSettingsNoDeps,
  SignOut,
  StartSignIn,
} from '../src/ui/settings.ts'
import { planComposerLine, planSettingsSection } from '../src/ui-metadata.ts'

const button = (name: string) => HtmlLocator.role('button', { name })
const at = (id: string) => Locator.attr('id', id)
const state = at('chatgpt-plan-state')
const status = (over: Partial<PlanStatus> = {}): PlanStatus => ({
  state: 'signed-out',
  email: null,
  problem: null,
  usage: 'https://chatgpt.com/settings/usage',
  ...over,
})
const loaded = (over: Partial<PlanStatus> = {}) => PlanSettingsMessage.Loaded({ status: status(over) })
const signedIn = { state: 'signed-in', email: 'person@example.test' } as const
const page = 'https://auth.openai.test/authorize?state=s'
const pasted = 'http://127.0.0.1:9/auth/callback?code=c&state=s'

describe('Settings › ChatGPT plan', () => {
  it('is a section of its own, drawn by its island, with a line by the composer', () => {
    assert.deepStrictEqual(planSettingsSection.source, { _tag: 'Island', module: '@notrecode/chatgpt-plan/ui/settings' })
    assert.strictEqual(PlanIsland.component, PlanSettings)
    assert.strictEqual(planComposerLine.slot, 'thread.composer.meter')
  })

  it.effect('a first sign-in opens ChatGPT’s page, says it waits, and is confirmed once it is done', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PlanSettingsNoDeps, {})
      s.resolve(LoadPlan, loaded())
        .expect(state)
        .toHaveText('Use your ChatGPT plan')
        // Said before anything is signed in: the plan's end is not the end of what it can cost.
        .expect(at('chatgpt-plan-money'))
        .toHaveText(
          'When the plan is used up, ChatGPT may go on with credits you paid for. You can switch that off for this app in ChatGPT, once it is connected: Manage usage.',
        )
        .expect(HtmlLocator.role('link', { name: 'Manage usage' }))
        .toHaveAttribute('href', 'https://chatgpt.com/settings/usage')
        .click(button('Continue with ChatGPT'))
        .expectExact(StartSignIn.make({ differentAccount: false }))
        .resolve(StartSignIn, PlanSettingsMessage.SignInStarted({ address: Redacted.make(page) }))
        .expect(state)
        .toHaveText('Finish the sign-in on ChatGPT’s page')
        .expect(HtmlLocator.role('link', { name: 'Open the sign-in page' }))
        .toHaveAttribute('href', page)
        .type(at('chatgpt-plan-address'), ` ${pasted} `)
        .submit(at('chatgpt-plan-waiting'))
        .expectExact(FinishSignIn.make({ address: Redacted.make(pasted) }))
        .resolve(FinishSignIn, loaded(signedIn))
        .expect(state)
        .toHaveText('Signed in as person@example.test')
        .expect(HtmlLocator.role('link', { name: 'Manage usage' }))
        .toHaveAttribute('href', 'https://chatgpt.com/settings/usage')
        .expect(at('chatgpt-plan-confirm'))
        .toExist()
        .click(button('Got it'))
        .expect(at('chatgpt-plan-confirm'))
        .toBeAbsent()
    }),
  )

  it.effect('an address pasted by mistake is emptied, the reason is said, and the sign-in still waits', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PlanSettingsNoDeps, {})
      s.resolve(LoadPlan, loaded({ state: 'waiting' }))
        .submit(at('chatgpt-plan-waiting'))
        .expect(HtmlLocator.role('alert'))
        .toHaveText('Paste the address of the page the sign-in ended on.')
        .type(at('chatgpt-plan-address'), 'http://elsewhere.test')
        .submit(at('chatgpt-plan-waiting'))
        .resolve(FinishSignIn, PlanSettingsMessage.Failed({ message: 'This address does not answer it.' }))
        .expect(HtmlLocator.role('alert'))
        .toHaveText('This address does not answer it.')
        .expect(at('chatgpt-plan-address'))
        .toHaveValue('')
        .click(button('Cancel'))
        .resolve(CancelSignIn, loaded())
        .expect(HtmlLocator.role('alert'))
        .toBeAbsent()
        .expect(state)
        .toHaveText('Use your ChatGPT plan')
    }),
  )

  it.effect('signed in: another account, and a sign-out that OpenAI did not confirm says what to do', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PlanSettingsNoDeps, {})
      s.resolve(LoadPlan, loaded(signedIn))
        .expect(at('chatgpt-plan-confirm'))
        .toBeAbsent()
        .click(button('Use another account'))
        .expectExact(StartSignIn.make({ differentAccount: true }))
        .resolve(StartSignIn, PlanSettingsMessage.Failed({ message: 'Try again.' }))
        .click(button('Sign out'))
        .resolve(SignOut, PlanSettingsMessage.SignedOut({ status: status(), notice: 'Disconnect NOTREcode in ChatGPT.' }))
        .expect(at('chatgpt-plan-notice'))
        .toHaveText('Disconnect NOTREcode in ChatGPT.')
        .expect(button('Continue with ChatGPT'))
        .toExist()
    }),
  )

  it('the pasted address is a secret in the message that carries it', () => {
    const typed = PlanSettingsMessage.TypedAddress({ value: Redacted.make(pasted) })
    assert.strictEqual(typed._tag, 'TypedAddress')
    assert.notInclude(JSON.stringify(typed), 'code=c')
  })

  it.effect('a declined sign-in, a plan that was not allowed and an unreadable one each name the next step', () =>
    Effect.gen(function* () {
      const declined = yield* HtmlScene.make(PlanSettingsNoDeps, {})
      declined
        .resolve(LoadPlan, loaded({ problem: { message: 'It was declined.', hint: 'Start it again.' } }))
        .expect(HtmlLocator.role('alert'))
        .toHaveText('It was declined. Start it again.')
        .expect(button('Continue with ChatGPT'))
        .toExist()
      const refused = yield* HtmlScene.make(PlanSettingsNoDeps, {})
      refused
        .resolve(LoadPlan, loaded({ state: 'not-granted' }))
        .expect(state)
        .toHaveText('Signed in, but this app may not use the plan')
        .expect(button('Continue with ChatGPT'))
        .toExist()
      const unread = yield* HtmlScene.make(PlanSettingsNoDeps, {})
      unread
        .resolve(LoadPlan, PlanSettingsMessage.LoadFailed({ message: 'No connection.' }))
        .click(button('Try again'))
        .resolve(LoadPlan, loaded({ state: 'unknown' }))
        .expect(state)
        .toHaveText('The kept sign-in could not be read')
        .expect(button('Try again'))
        .toExist()
    }),
  )
})

describe('the line by the composer', () => {
  it.effect('says the plan is in use only while the composer shows one of its models', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PlanLine, {})
      const usage = HtmlLocator.role('link', { name: 'Manage usage' })
      s.expect(usage)
        .toBeAbsent()
        .subscription('shown-model', PlanLineMessage.Shown({ onPlan: true }))
        .expect(usage)
        .toExist()
        .subscription('shown-model', PlanLineMessage.Shown({ onPlan: false }))
        .expect(usage)
        .toBeAbsent()
    }),
  )

  it('follows its own composer: another one on the page may run on something else', () => {
    const seat = (model: string) => ({ agent: 'notrecode', model, effort: '', account: '', accountName: '' })
    const shown = { left: seat('chatgpt-plan/gpt'), right: seat('openai/gpt') }
    assert.deepStrictEqual(
      [showsPlan({ shown, anchor: 'left' }), showsPlan({ shown, anchor: 'right' }), showsPlan({ shown, anchor: undefined })],
      [true, false, false],
    )
  })
})
