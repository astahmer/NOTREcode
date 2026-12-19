import { assert, describe, it } from '@effect/vitest'
import { Effect, Option } from 'effect'
import { OnboardingChild } from '../src/web/shell/children.ts'
import { OnboardingMessage } from '../src/web/shell/chrome-parts.ts'
import { ShellMessage } from '../src/web/shell/shell-model.ts'
import { appeared } from './fixtures/appeared.ts'
import { bootShell, until } from './fixtures/shell-root.ts'
// @vitest-environment happy-dom

const loaded = (complete: boolean) =>
  ShellMessage.GotOnboardingMessage({ message: OnboardingMessage.Loaded({ report: JSON.stringify({ complete }), complete, blocking: null }) })

/** The card draws nothing for a finished or dismissed checklist, so the page never fetches its chunk for one. */
describe('web: the first-run card mounts only while it has something to show', () => {
  it.live('a complete checklist mounts no card; an incomplete one does', () =>
    Effect.gen(function* () {
      yield* Effect.promise(() => OnboardingChild.preload())
      const page = yield* bootShell()
      yield* appeared(page.element, '#onboarding-island')

      // The scene kernel answers nothing, so the page's own read may have failed first and mounted the card to retry it.
      page.root.send(loaded(true))
      const cardOf = () => page.element.querySelector('#onboarding-island #onboarding')
      const gone = yield* until(page.element, () => cardOf() === null).pipe(Effect.timeoutOption('1 second'))
      assert.isTrue(Option.isSome(gone), 'a complete checklist mounts no card')
      const back = yield* appeared(page.element, '#onboarding-island #onboarding').pipe(Effect.timeoutOption('300 millis'))
      assert.isTrue(Option.isNone(back), 'and none comes back')

      page.root.send(loaded(false))
      yield* appeared(page.element, '#onboarding-island #onboarding')
    }).pipe(Effect.scoped),
  )
})
