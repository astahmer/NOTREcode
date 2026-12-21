// @vitest-environment happy-dom
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { OpenApp, PairMessage, PairNoDeps, PairThisDevice } from '../src/web/pair-page.ts'

/**
 * The page a phone opens from a pairing link (`notre pair`), drawn by Effect UI. `pair-browser.system.test.ts` drives the
 * same ids in a browser against a real relay; here the handshake and the app's opening are Commands the scene answers.
 */

const link = {
  relay: 'wss://relay.example',
  rendezvous: 'rv-1',
  installation: 'did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK',
  pairing: 'p-1',
  secret: 's-1',
}

const page = Locator.attr('id', 'pair')
const name = Locator.attr('id', 'pair-name')
const submit = Locator.attr('id', 'pair-submit')

describe('the pairing page on Effect UI', () => {
  it.effect('shows the installation and relay the link names, with a default device name', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PairNoDeps, link)
      s.expect(page).toHaveAttribute('data-phase', 'ready')
      s.expect(HtmlLocator.role('heading', { name: 'Pair this device' })).toExist()
      s.expect(Locator.attr('id', 'pair-installation')).toHaveText('did:key:z6MkhaXg…EGta2doK')
      s.expect(Locator.attr('id', 'pair-installation')).toHaveAttribute('title', link.installation)
      s.expect(Locator.attr('id', 'pair-relay')).toHaveText('wss://relay.example')
      s.expect(HtmlLocator.label('Device name')).toExist()
      assert.strictEqual(HtmlLocator.value(s.get(name)), 'Phone')
      s.expect(submit).toHaveText('Pair')
      s.expect(Locator.text('End-to-end encrypted: the relay forwards ciphertext only. The link works once.')).toExist()
    }),
  )

  it.effect('an empty name cannot pair', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PairNoDeps, link)
      s.type(name, '   ')
      s.expect(submit).toHaveAttribute('disabled')
      s.submit(Locator.tag('form'))
      s.expectNone()
      s.expect(page).toHaveAttribute('data-phase', 'ready')
    }),
  )

  it.effect('pairs under the trimmed name, then shows the match code and opens the app', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PairNoDeps, link)
      s.type(name, ' Pixel 9')
      s.click(submit)
      s.expectExact(PairThisDevice.make({ link, name: 'Pixel 9' }))
      s.expect(page).toHaveAttribute('data-phase', 'pairing')
      s.expect(submit).toHaveText('Pairing…')
      s.expect(submit).toHaveAttribute('disabled')
      s.resolve(PairThisDevice, PairMessage.Paired({ deviceId: 'dev-1', sas: 'AB12-CD34' }))
      s.expect(page).toHaveAttribute('data-phase', 'paired')
      s.expect(Locator.attr('id', 'pair-status')).toHaveText('Paired as Pixel 9.')
      s.expect(Locator.attr('id', 'pair-status')).toHaveAttribute('role', 'status')
      s.expect(Locator.attr('id', 'pair-sas')).toHaveText('AB12-CD34')
      s.expect(Locator.attr('id', 'pair-sas-note')).toHaveText(
        'Compare this code with the installation before it lets this device in; the installation confirms the device with notre devices confirm.',
      )
      s.expect(name).toBeAbsent()
      s.click(Locator.attr('id', 'pair-open'))
      s.expectExact(OpenApp.make({}))
      s.resolve(OpenApp, PairMessage.Left())
    }),
  )

  it.effect('a link from an invitation tells the guest who lets it in, and opens only the invited thread', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PairNoDeps, { ...link, thread: 'thr-42' })
      s.click(submit)
      s.expectExact(PairThisDevice.make({ link, name: 'Phone' }))
      s.resolve(PairThisDevice, PairMessage.Paired({ deviceId: 'dev-1', sas: 'AB12-CD34' }))
      s.expect(Locator.attr('id', 'pair-sas')).toHaveText('AB12-CD34')
      s.expect(Locator.attr('id', 'pair-sas-note')).toHaveText(
        'Read this code to the person who invited you: they let this device in from Share, and it opens only the thread they shared.',
      )
      s.expect(Locator.attr('id', 'pair-open')).toHaveText('Open the shared thread')
      s.click(Locator.attr('id', 'pair-open'))
      s.expectExact(OpenApp.make({ thread: 'thr-42' }))
      s.resolve(OpenApp, PairMessage.Left())
    }),
  )

  it.effect('a failed handshake says why and lets the person try again', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PairNoDeps, link)
      s.submit(Locator.tag('form'))
      s.expectExact(PairThisDevice.make({ link, name: 'Phone' }))
      s.resolve(PairThisDevice, PairMessage.Failed({ message: 'the relay refused the pairing — Run `notre pair` for a fresh link.' }))
      s.expect(page).toHaveAttribute('data-phase', 'failed')
      s.expect(HtmlLocator.role('alert')).toHaveText('the relay refused the pairing — Run `notre pair` for a fresh link.')
      s.expect(submit).toHaveText('Pair')
      s.click(submit)
      s.expectExact(PairThisDevice.make({ link, name: 'Phone' }))
      s.expect(Locator.attr('id', 'pair-error')).toBeAbsent()
      s.resolve(PairThisDevice, PairMessage.Paired({ deviceId: 'dev-1', sas: 'AB12-CD34' }))
    }),
  )
})
