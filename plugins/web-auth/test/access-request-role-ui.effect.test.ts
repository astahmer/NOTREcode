// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { RadioGroup, RadioGroupEvents } from '@effect/ui-kit'
import { afterEach, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { LoginMessage, LoginNoDeps, RequestAccessCommand } from '../src/web/login-page.ts'
import { LoginStore } from '../src/login-store.ts'
import { LoginSession } from '../src/web/session.ts'

/**
 * The sign-in page on a thread's own address asks for that thread (multiplayer D91): View is picked until the visitor
 * picks more, so an untouched request asks for the least; Comment and Full access are one press away. The page on any
 * other address asks to sign in, exactly as before, with no picker.
 */

const byId = (id: string) => Locator.attr('id', id)
const roleRow = (role: string) => Locator.attr('data-login-role', role)
const farFuture = Date.UTC(2100, 0, 1)

const requested = LoginMessage.Requested({
  requestId: 'r-secret',
  matchCode: 'amber-otter',
  host: 'notre.local',
  expiresAt: farFuture,
  approveCommand: 'notre approve amber-otter',
  otherHome: false,
})

const at = (address: string) => Effect.sync(() => globalThis.history.replaceState(null, '', address))

describe('the sign-in page asks for a role on a thread', () => {
  afterEach(() =>
    Effect.sync(() => {
      LoginSession.forgetRequest()
      globalThis.localStorage.clear()
      globalThis.history.replaceState(null, '', '/')
    }),
  )

  it.effect('on /?thread= View is picked; an untouched request asks to view, and the waiting page says so', () =>
    Effect.gen(function* () {
      yield* at('/?thread=thr_review')
      const s = yield* HtmlScene.make(LoginNoDeps, { mode: 'signin' })
      s.expect(Locator.tag('h1')).toHaveText('Ask to join this thread')
      s.expect(byId('login-role')).toExist()
      s.expect(roleRow('viewer')).toHaveAttribute('aria-checked', 'true')
      s.expect(roleRow('commenter')).toHaveAttribute('aria-checked', 'false')
      s.expect(roleRow('owner')).toHaveText(/Only for the owner’s own devices/)

      s.type(byId('login-name'), 'Bea')
      s.click(byId('login-request'))
      s.expectHas(RequestAccessCommand.make({ name: 'Bea', thread: 'thr_review', role: 'viewer' }))
      s.resolve(RequestAccessCommand, requested)
      s.expect(byId('login-asked')).toHaveText('You asked to view this thread.')
      s.expect(Locator.attr('data-access-match', 'amber-otter')).toHaveText('amber-otter')
    }),
  )

  it.effect('picking Comment asks to comment', () =>
    Effect.gen(function* () {
      yield* at('/?thread=thr_review')
      const s = yield* HtmlScene.make(LoginNoDeps, { mode: 'signin' })
      s.childEmit(RadioGroup, 'login-role', RadioGroupEvents.Picked({ value: 'commenter' }))
      s.expect(roleRow('commenter')).toHaveAttribute('aria-checked', 'true')
      s.click(byId('login-request'))
      s.expectHas(RequestAccessCommand.make({ name: '', thread: 'thr_review', role: 'commenter' }))
      s.resolve(RequestAccessCommand, requested)
      s.expect(byId('login-asked')).toHaveText('You asked to comment on this thread.')
    }),
  )

  it.effect('on / there is no picker: the request is the installation sign-in it always was', () =>
    Effect.gen(function* () {
      yield* at('/')
      const s = yield* HtmlScene.make(LoginNoDeps, { mode: 'signin' })
      s.expect(Locator.tag('h1')).toHaveText('Sign in to NOTREcode')
      s.expect(byId('login-role')).toBeAbsent()
      s.click(byId('login-request'))
      s.expectHas(RequestAccessCommand.make({ name: '', thread: '', role: 'owner' }))
      s.resolve(RequestAccessCommand, requested)
      s.expect(byId('login-asked')).toBeAbsent()
    }),
  )

  /** The session this browser held, then lost: the app keeps the open thread in the address, so the page lands there. */
  const signedOut = (participant: string) =>
    Effect.sync(() => {
      LoginStore.save({ token: 'notre_web_x', participant: { id: participant, kind: 'human' } })
      LoginStore.clear()
    })

  it.effect('the owner whose own session ended on a thread asks to sign in again, as before, with no picker', () =>
    Effect.gen(function* () {
      yield* signedOut('root')
      yield* at('/?thread=thr_review')
      const s = yield* HtmlScene.make(LoginNoDeps, { mode: 'signin' })
      s.expect(Locator.tag('h1')).toHaveText('Sign in to NOTREcode')
      s.expect(byId('login-role')).toBeAbsent()
      s.click(byId('login-request'))
      s.expectHas(RequestAccessCommand.make({ name: '', thread: '', role: 'owner' }))
      s.resolve(RequestAccessCommand, requested)
      s.expect(byId('login-asked')).toBeAbsent()
    }),
  )

  it.effect('a guest whose session ended on the thread asks to view it again, View picked', () =>
    Effect.gen(function* () {
      yield* signedOut('root')
      yield* Effect.sync(() => LoginStore.save({ token: 'notre_web_y', participant: { id: 'guest:inv_a:1', kind: 'human' } }))
      yield* Effect.sync(() => LoginStore.clear())
      yield* at('/?thread=thr_review')
      const s = yield* HtmlScene.make(LoginNoDeps, { mode: 'signin' })
      s.expect(Locator.tag('h1')).toHaveText('Ask to join this thread')
      s.expect(roleRow('viewer')).toHaveAttribute('aria-checked', 'true')
    }),
  )
})
