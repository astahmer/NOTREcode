import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import type { OriginReach } from '../src/contracts.ts'
import { pairPhoneLauncher, pairPhonePanel } from '../src/ui-metadata.ts'
import { EnablePairing, MintPairing, PairingFlow, PairPhoneMessage, PairPhoneNoDeps } from '../src/ui/pair-phone.ts'
import { Configure, Enable, Mint, PairPhonePopoverNoDeps, PairPopoverMessage } from '../src/ui/pair-phone-popover.ts'
import { IslandEvents } from '@notrecode/web-plugin'
import { Popover, PopoverEvents } from '@effect/ui-kit'
import { encodeQr } from '@notrecode/web-plugin/qr-encode'

const opened = PopoverEvents.RequestedOpen({ triggerId: 'pair-phone', reason: 'trigger-press' })
const closed = PopoverEvents.RequestedClose({ reason: 'outside-press' })

/**
 * Pair a phone (owner round 9, DSH's sidebar QR): the rail foot's QR opens the panel, and only a person's press mints the
 * one-time sign-in link (`web.signIn`) it draws as a QR code.
 */

const now = 1_764_800_000_000

const code = (input: { reach?: 'tailnet' | 'lan'; host?: string; warnings?: ReadonlyArray<string>; plainHttp?: boolean } = {}) => ({
  reach: input.reach ?? 'tailnet',
  host: input.host ?? 'box-a.tail0000.ts.net:8444',
  qr: encodeQr('https://box-a.tail0000.ts.net:8444/#login=abc'),
  expiresAt: now + 10 * 60_000,
  warnings: [...(input.warnings ?? [])],
  plainHttp: input.plainHttp ?? false,
})

const pairing = (input: { reaches?: ReadonlyArray<'tailnet' | 'lan'>; warnings?: ReadonlyArray<string> } = {}) => ({
  choices: (input.reaches ?? ['tailnet']).map(reach => ({ reach, operation: null })),
  picked: 'tailnet' as const,
  code: code({ warnings: input.warnings ?? [] }),
})

const offLan = { reach: 'lan' as const, operation: 'web.listenOnLan' }

describe('Pair a phone', () => {
  it('the rail foot item is the popover island, right before Settings; the panel stays for a tab', () => {
    assert.deepStrictEqual(pairPhoneLauncher.source, { _tag: 'Island', module: '@notrecode/web-auth/ui/pair-phone-popover' })
    assert.strictEqual(pairPhoneLauncher.slot, 'shell.rail-foot')
    assert.isTrue(pairPhoneLauncher.rank > 500 && pairPhoneLauncher.rank < 600, 'after the theme switch (500), before Settings (600)')
    assert.strictEqual(pairPhonePanel.source.module, '@notrecode/web-auth/ui/pair-phone')
  })

  it.effect('scene: mints nothing until the press, then draws the QR code, the host it opens on and its expiry, never the token', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PairPhoneNoDeps, {})
      s.expect(Locator.attr('data-pair-phone', 'qr'))
        .toBeAbsent()
        .click(HtmlLocator.role('button', { name: 'Show a pairing code' }))
        .expectExact(MintPairing.make({ reach: null }))
        // The page reads its clock a few milliseconds before the server stamps the code.
        .resolve(MintPairing, PairPhoneMessage.Minted({ pairing: pairing(), now: now - 5 }))
        .expect(Locator.attr('data-pair-phone', 'qr'))
        .toHaveAttribute('data-qr-modules', String(code().qr.modules))
        .expect(Locator.attr('data-pair-phone', 'host'))
        .toHaveText('box-a.tail0000.ts.net:8444')
        .expect(Locator.text('#login=abc'))
        .toBeAbsent()
        .expect(Locator.attr('data-pair-reach', 'tailnet'))
        .toBeAbsent()
        .expect(Locator.attr('data-pair-phone', 'expiry'))
        .toHaveText('One use · expires in 10:00')
        .subscription('tick', PairPhoneMessage.Ticked({ now: now + 19_000 }))
        .expect(Locator.attr('data-pair-phone', 'expiry'))
        .toHaveText('One use · expires in 9:41')
        .subscription('tick', PairPhoneMessage.Ticked({ now: now + 10 * 60_000 }))
        .expect(Locator.attr('data-pair-phone', 'qr'))
        .toBeAbsent()
        .expect(Locator.attr('data-pair-phone', 'expired'))
        .toHaveText('This code expired.')
        .click(HtmlLocator.role('button', { name: 'New code' }))
        .expectExact(MintPairing.make({ reach: 'tailnet' }))
        .resolve(MintPairing, PairPhoneMessage.Minted({ pairing: pairing(), now }))
    }),
  )

  it('Wi-Fi comes first; a kind a plugin can turn on is a choice too, reachable ones open at once', () => {
    const listed = {
      origins: [
        { reach: 'tailnet' as const, origin: 'https://box-a.tail0000.ts.net:8444' },
        { reach: 'lan' as const, origin: 'http://192.168.1.44:7340' },
      ],
      enable: [],
    }
    assert.deepStrictEqual(PairingFlow.choices(listed), {
      choices: [
        { reach: 'lan', operation: null },
        { reach: 'tailnet', operation: null },
      ],
      origins: new Map<OriginReach, string>([
        ['lan', 'http://192.168.1.44:7340'],
        ['tailnet', 'https://box-a.tail0000.ts.net:8444'],
      ]),
    })
    const loopbackOnly = { origins: [], enable: [{ reach: 'tailnet' as const, operation: 'tailscale.serve.start' }, offLan] }
    assert.deepStrictEqual(PairingFlow.choices(loopbackOnly).choices, [offLan, { reach: 'tailnet', operation: 'tailscale.serve.start' }])
  })

  it('Tailscale is the default pick when a phone reaches it now, else the first choice', () => {
    const tailnetUp = { reach: 'tailnet' as const, operation: null }
    const tailnetOff = { reach: 'tailnet' as const, operation: 'tailscale.serve.start' }
    assert.strictEqual(PairingFlow.defaultReach([{ reach: 'lan', operation: null }, tailnetUp]), 'tailnet')
    assert.strictEqual(PairingFlow.defaultReach([{ reach: 'lan', operation: null }, tailnetOff]), 'lan')
    assert.strictEqual(PairingFlow.defaultReach([offLan, tailnetOff]), 'lan')
    assert.strictEqual(PairingFlow.defaultReach([]), null)
  })

  it.effect('scene: with Wi-Fi and Tailscale both reachable, Wi-Fi is drawn first and the picker mints on the one picked', () =>
    Effect.gen(function* () {
      const both = [
        { reach: 'lan' as const, operation: null },
        { reach: 'tailnet' as const, operation: null },
      ]
      const s = yield* HtmlScene.make(PairPhoneNoDeps, {})
      s.click(HtmlLocator.role('button', { name: 'Show a pairing code' }))
        .resolve(
          MintPairing,
          PairPhoneMessage.Minted({ pairing: { choices: both, picked: 'lan', code: code({ reach: 'lan', host: '192.168.1.44:7340' }) }, now }),
        )
        .expect(Locator.attr('data-pair-reach', 'lan'))
        .toHaveAttribute('aria-checked', 'true')
        .click(HtmlLocator.role('radio', { name: 'Tailscale' }))
        .expectExact(MintPairing.make({ reach: 'tailnet' }))
        // The press shows at once: the segment moves and the Wi-Fi code dims until Tailscale's arrives.
        .expect(Locator.attr('data-pair-reach', 'tailnet'))
        .toHaveAttribute('aria-checked', 'true')
        .expect(Locator.attr('data-pair-phone', 'qr'))
        .toHaveAttribute('data-stale', 'true')
        .expect(Locator.attr('data-pair-phone', 'host'))
        .toBeAbsent()
        .resolve(MintPairing, PairPhoneMessage.Minted({ pairing: { choices: both, picked: 'tailnet', code: code() }, now }))
        .expect(Locator.attr('data-pair-reach', 'tailnet'))
        .toHaveAttribute('aria-checked', 'true')
        .expect(Locator.attr('data-pair-phone', 'qr'))
        .toHaveAttribute('data-stale', 'false')
        .expect(Locator.attr('data-pair-phone', 'host'))
        .toHaveText('box-a.tail0000.ts.net:8444')
    }),
  )

  it.effect('scene: Wi-Fi not listening yet draws its button; its press is the consent, and Tailscale stays one click away', () =>
    Effect.gen(function* () {
      const choices = [offLan, { reach: 'tailnet' as const, operation: null }]
      const s = yield* HtmlScene.make(PairPhoneNoDeps, {})
      s.click(HtmlLocator.role('button', { name: 'Show a pairing code' }))
        .resolve(MintPairing, PairPhoneMessage.Minted({ pairing: { choices, picked: 'lan', code: null }, now }))
        .expect(Locator.attr('data-pair-reach', 'lan'))
        .toHaveAttribute('aria-checked', 'true')
        .expect(Locator.attr('data-pair-phone', 'qr'))
        .toBeAbsent()
        .click(HtmlLocator.role('radio', { name: 'Tailscale' }))
        .expectExact(MintPairing.make({ reach: 'tailnet' }))
        .resolve(MintPairing, PairPhoneMessage.Minted({ pairing: { choices, picked: 'tailnet', code: code() }, now }))
        .expect(Locator.attr('data-pair-phone', 'qr'))
        .toExist()
        .click(HtmlLocator.role('radio', { name: 'Wi-Fi' }))
        .expectExact(MintPairing.make({ reach: 'lan' }))
        .resolve(MintPairing, PairPhoneMessage.Minted({ pairing: { choices, picked: 'lan', code: null }, now }))
        .click(HtmlLocator.role('button', { name: 'Listen on Wi-Fi' }))
        .expectExact(EnablePairing.make({ operation: 'web.listenOnLan', reach: 'lan' }))
        .resolve(
          EnablePairing,
          PairPhoneMessage.Minted({
            pairing: { choices: [{ reach: 'lan', operation: null }, choices[1]!], picked: 'lan', code: code({ reach: 'lan', host: '192.168.1.44:7340' }) },
            now,
          }),
        )
        .expect(Locator.attr('data-pair-phone', 'host'))
        .toHaveText('192.168.1.44:7340')
    }),
  )

  it.effect('scene: with no address a phone reaches, no code is drawn and one press turns on what a plugin offers', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PairPhoneNoDeps, {})
      s.click(HtmlLocator.role('button', { name: 'Show a pairing code' }))
        .resolve(
          MintPairing,
          PairPhoneMessage.Minted({ pairing: { choices: [{ reach: 'tailnet', operation: 'tailscale.serve.start' }], picked: 'tailnet', code: null }, now }),
        )
        .expect(Locator.attr('data-pair-phone', 'qr'))
        .toBeAbsent()
        .expect(Locator.attr('data-pair-phone', 'unreachable'))
        .toExist()
        .click(HtmlLocator.role('button', { name: 'Enable Tailscale' }))
        .expectExact(EnablePairing.make({ operation: 'tailscale.serve.start', reach: 'tailnet' }))
        .resolve(EnablePairing, PairPhoneMessage.Minted({ pairing: pairing(), now }))
        .expect(Locator.attr('data-pair-phone', 'qr'))
        .toExist()
    }),
  )

  it('with the Tailscale plugin off, Tailscale is still a choice: its press turns the plugin on, never a command to type', () => {
    const lanOnly = { origins: [{ reach: 'lan' as const, origin: 'http://192.168.1.44:7340' }], enable: [] }
    assert.deepStrictEqual(PairingFlow.choices(lanOnly).choices, [
      { reach: 'lan', operation: null },
      { reach: 'tailnet', operation: 'plugins.enable' },
    ])
  })

  it.effect('scene: plain HTTP over Wi-Fi offers the one press that moves the code to Tailscale, whatever Tailscale needs first', () =>
    Effect.gen(function* () {
      const wifi = code({ reach: 'lan', host: '192.168.1.44:7340', plainHttp: true })
      const withChoices = (tailnet: string | null) => ({
        choices: [
          { reach: 'lan' as const, operation: null },
          { reach: 'tailnet' as const, operation: tailnet },
        ],
        picked: 'lan' as const,
        code: wifi,
      })
      const s = yield* HtmlScene.make(PairPhoneNoDeps, {})
      s.click(HtmlLocator.role('button', { name: 'Show a pairing code' }))
        .resolve(MintPairing, PairPhoneMessage.Minted({ pairing: withChoices(null), now }))
        .expect(Locator.attr('data-notice', 'plain-http'))
        .toHaveAttribute('data-notice-tone', 'warning')
        .expect(Locator.text('plugins.builtin.web-auth.config.publicUrl'))
        .toBeAbsent()
        .click(HtmlLocator.role('button', { name: 'Use Tailscale' }))
        .expectExact(MintPairing.make({ reach: 'tailnet' }))
        .resolve(MintPairing, PairPhoneMessage.Minted({ pairing: withChoices(null), now }))
        .click(HtmlLocator.role('radio', { name: 'Wi-Fi' }))
        .resolve(MintPairing, PairPhoneMessage.Minted({ pairing: withChoices('tailscale.serve.start'), now }))
        .click(HtmlLocator.role('button', { name: 'Use Tailscale' }))
        .expectExact(EnablePairing.make({ operation: 'tailscale.serve.start', reach: 'tailnet' }))
        .resolve(EnablePairing, PairPhoneMessage.Minted({ pairing: withChoices('plugins.enable'), now }))
        .click(HtmlLocator.role('button', { name: 'Use Tailscale' }))
        .expectExact(EnablePairing.make({ operation: 'plugins.enable', reach: 'tailnet' }))
        .resolve(EnablePairing, PairPhoneMessage.Minted({ pairing: withChoices(null), now }))
        .click(HtmlLocator.role('button', { name: 'Set public URL' }))
        .emitted(IslandEvents.RunCommand({ command: 'settings.section', input: { section: 'general', query: 'web-auth.publicUrl' } }))
    }),
  )

  // Owner round 35 #2: the QR opens a popover with the code drawn inline, not a panel (dshfiles' PairingQrButton): each
  // open mints one code, closing forgets it, and the panel is one press away.
  it.effect('scene: the rail QR opens a popover that mints a code per open, draws it inline and forgets it on close', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PairPhonePopoverNoDeps, {})
      s.resolve(Configure, PairPopoverMessage.Configured({ compact: true }))
      s.expect(Locator.attr('data-pair-phone', 'popover')).toBeAbsent()
      s.expect(Locator.attr('data-tip', 'Pair a phone')).toExist()
      s.childEmit(Popover, 'pair-phone', opened).expectExact(Mint.make({ reach: null }))
      s.expect(Locator.attr('data-tip', 'Pair a phone')).toBeAbsent()
      s.expect(Locator.text('Making a pairing code\u2026')).toExist()
      s.resolve(Mint, PairPopoverMessage.Minted({ pairing: pairing(), now }))
      s.expect(Locator.attr('data-pair-phone', 'qr')).toHaveAttribute('data-qr-modules', String(code().qr.modules))
      s.expect(Locator.attr('data-pair-phone', 'host')).toHaveText('box-a.tail0000.ts.net:8444')
      s.expect(Locator.attr('data-pair-phone', 'expiry')).toHaveText('One use · expires in 10:00')
      s.subscription('tick', PairPopoverMessage.Ticked({ now: now + 60_000 }))
      s.expect(Locator.attr('data-pair-phone', 'expiry')).toHaveText('One use · expires in 9:00')
      s.childEmit(Popover, 'pair-phone', closed)
      s.expect(Locator.attr('data-pair-phone', 'qr')).toBeAbsent()
      s.childEmit(Popover, 'pair-phone', opened).expectExact(Mint.make({ reach: null }))
      s.resolve(Mint, PairPopoverMessage.Failed({ message: 'web.signIn is not exposed to this page.' }))
      s.expect(Locator.attr('data-pair-phone', 'error')).toHaveText('web.signIn is not exposed to this page.')
      s.click(Locator.attr('data-pair-phone', 'retry'))
      s.resolve(
        Mint,
        PairPopoverMessage.Minted({ pairing: { choices: [{ reach: 'tailnet', operation: 'tailscale.serve.start' }], picked: 'tailnet', code: null }, now }),
      )
      s.click(Locator.attr('data-pair-phone', 'enable')).expectExact(Enable.make({ operation: 'tailscale.serve.start', reach: 'tailnet' }))
      s.resolve(Enable, PairPopoverMessage.Minted({ pairing: pairing(), now }))
      s.click(Locator.attr('data-pair-phone', 'tab')).emitted(IslandEvents.OpenPanel({ kind: 'pair-phone', params: {} }))
    }),
  )

  it.effect('scene: says what the link needs and why minting failed, with the operation’s own words', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PairPhoneNoDeps, {})
      s.click(HtmlLocator.role('button', { name: 'Show a pairing code' }))
        .resolve(MintPairing, PairPhoneMessage.Failed({ message: 'web.signIn is not exposed to this page: run `notre serve` as the owner.' }))
        .expect(Locator.attr('id', 'pair-phone-error'))
        .toHaveText('web.signIn is not exposed to this page: run `notre serve` as the owner.')
        .click(HtmlLocator.role('button', { name: 'Show a pairing code' }))
        .resolve(MintPairing, PairPhoneMessage.Minted({ pairing: pairing({ warnings: ['plain http over a tailnet is not a secure context'] }), now }))
        .expect(Locator.attr('id', 'pair-phone-error'))
        .toBeAbsent()
        .expect(Locator.text('plain http over a tailnet is not a secure context'))
        .toExist()
    }),
  )
})
