import * as NodeServices from '@effect/platform-node/NodeServices'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { IslandEvents } from '@notrecode/web-plugin'
import { Effect } from 'effect'
import { processesPlugin } from '../src/index.ts'
import { FramePolicy } from '../src/frame-probe.ts'
import { PreviewAddress } from '../src/preview-address.ts'
import Island, { LoadServers, PreviewMessage, PreviewNoDeps, Probe, ReadParams } from '../src/ui/preview.ts'
import { installation } from './harness.ts'

/**
 * The preview panel (owner r21 item 9): what it must never get wrong is drawing a frame it was told cannot work. Every
 * address is probed before the frame is drawn, a refusal and a dead port each say so with the way out, the address and
 * its history are written to the panel's params (what a reload restores), and two panels keep their own state.
 */

const threadId = 't-preview'
const app = 'http://localhost:5173/'
const frame = Locator.attr('data-preview-frame')
const notice = (state: string) => Locator.attr('data-preview-notice', state)
const action = (name: string) => Locator.attr('data-preview-action', name)

const restored = (over: Partial<Omit<Extract<typeof PreviewMessage.Type, { _tag: 'Restored' }>, '_tag'>> = {}) =>
  PreviewMessage.Restored({ threadId, url: app, back: [], forward: [], width: 'desktop', ...over })

/** The panel as it mounts on its params, its dev servers read. */
const mounted = (params: typeof PreviewMessage.Type = restored()) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(PreviewNoDeps, {})

    const url = params._tag === 'Restored' ? params.url : ''
    return s
      .resolve(ReadParams, params)
      .emitted(IslandEvents.TitleChanged({ title: PreviewAddress.hostOf(url) }))
      .resolve(LoadServers, PreviewMessage.ServersLoaded({ servers: [{ process: 'web', name: 'app', port: 5173 }] }))
  })

describe('the preview panel kind', () => {
  it.effect('is contributed by the processes plugin as one retargeting panel per thread, with its open and reload commands', () =>
    Effect.gen(function* () {
      const layout = definePlugin({
        id: 'layout',
        version: '1.0.0',
        operations: [uiContributions],
        setup: Effect.succeed([contribute(uiContributions).impl({ name: 'base', strength: 'default', run: () => Effect.succeed([]) })]),
      })
      const { home } = yield* installation
      const kernel = yield* makeKernel([layout, processesPlugin({ home })], {}).pipe(Effect.provide(NodeServices.layer))
      const entries = yield* kernel.invoke(uiContributions, {})
      const panel = entries.find(entry => entry._tag === 'PanelKind' && entry.id === 'preview')
      assert.deepInclude(panel, {
        params: ['threadId'],
        retargets: true,
        multiple: true,
        source: { _tag: 'Island', module: '@notrecode/processes/ui/preview' },
      })
      const commands = entries.flatMap(entry => (entry._tag === 'PageCommand' && entry.plugin === 'processes' ? [[entry.id, entry.authority, entry.run]] : []))
      assert.deepStrictEqual(commands, [
        ['page.processes.preview.open', 'any', { _tag: 'OpenPanel', kind: 'preview', params: { threadId: '{threadId}', url: '{input.url}' } }],
        ['page.processes.preview.reload', 'any', { _tag: 'OpenPanel', kind: 'preview', params: { threadId: '{threadId}' } }],
      ])
      assert.isDefined(Island.component)
    }).pipe(Effect.scoped),
  )
})

describe('the preview panel on Effect UI', () => {
  it.effect('scene: probes the address before it frames it, and names its tab after the host', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PreviewNoDeps, {})
      s.resolve(ReadParams, restored())
        .emitted(IslandEvents.TitleChanged({ title: 'localhost:5173' }))
        .expect(frame)
        .toBeAbsent()
        .expect(notice('checking'))
        .toExist()
        .resolve(LoadServers, PreviewMessage.ServersLoaded({ servers: [] }))
        .resolve(Probe, PreviewMessage.Probed({ url: app, verdict: 'open', detail: '' }))
        .expect(frame)
        .toHaveAttribute('src', app)
        .expect(frame)
        .toHaveAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms allow-popups allow-modals allow-downloads')
        .expect(Locator.attr('data-preview-loading'))
        .toExist()
      s.expect(Locator.attr('id', 'preview-address')).toHaveValue(app)
    }),
  )

  it.effect('scene: a refusal names the header and offers the tab, and draws no frame', () =>
    Effect.gen(function* () {
      const s = yield* mounted()
      s.resolve(Probe, PreviewMessage.Probed({ url: app, verdict: 'refused', detail: 'X-Frame-Options: deny' }))
        .expect(frame)
        .toBeAbsent()
        .expect(notice('refused'))
        .toHaveText(/^localhost:5173 does not allow being shown inside another page.*X-Frame-Options: deny/)
        .expect(Locator.attr('data-preview-open-tab', app))
        .toHaveAttribute('target', '_blank')
    }),
  )

  it.effect('scene: a dead port says so, offers the dev servers, and Reload asks again', () =>
    Effect.gen(function* () {
      const s = yield* mounted(restored({ url: 'http://localhost:4000/' }))
      s.resolve(Probe, PreviewMessage.Probed({ url: 'http://localhost:4000/', verdict: 'unreachable', detail: '' }))
        .expect(notice('unreachable'))
        .toHaveText(/^Nothing answers at localhost:4000/)
        .expect(Locator.attr('data-preview-server', '5173'))
        .toExist()
        .click(action('retry'))
        .expect(notice('checking'))
        .toExist()
        .resolve(Probe, PreviewMessage.Probed({ url: 'http://localhost:4000/', verdict: 'open', detail: '' }))
        .expect(frame)
        .toHaveAttribute('src', 'http://localhost:4000/')
    }),
  )

  it.effect('scene: a dev server on loopback only is named with what to change, not left as a broken URL', () =>
    Effect.gen(function* () {
      const s = yield* mounted(restored({ url: 'http://192.168.1.44:5173/' }))
      const hint = FramePolicy.loopbackOnlyHint('http://192.168.1.44:5173/')
      s.resolve(Probe, PreviewMessage.Probed({ url: 'http://192.168.1.44:5173/', verdict: 'unreachable', detail: '', hint }))
        .expect(frame)
        .toBeAbsent()
        .expect(notice('unreachable'))
        .toHaveText(/listens only on its loopback.*--host 0\.0\.0\.0.*notre portals open <thread> --port 5173/)
    }),
  )

  it.effect('scene: a typed address loads with Back to the last one, writes both to the params, and Back and Forward walk them', () =>
    Effect.gen(function* () {
      const s = yield* mounted()
      s.resolve(Probe, PreviewMessage.Probed({ url: app, verdict: 'open', detail: '' }))
      s.type(Locator.attr('id', 'preview-address'), 'localhost:3000/docs')
        .submit(Locator.attr('role', 'toolbar'))
        .emitted(IslandEvents.ParamsChanged({ params: { url: 'http://localhost:3000/docs', back: [app], forward: [], width: 'desktop' } }))
        .emitted(IslandEvents.TitleChanged({ title: 'localhost:3000' }))
        .resolve(Probe, PreviewMessage.Probed({ url: 'http://localhost:3000/docs', verdict: 'open', detail: '' }))
        .expect(frame)
        .toHaveAttribute('src', 'http://localhost:3000/docs')
        .click(action('back'))
        .emitted(IslandEvents.ParamsChanged({ params: { url: app, back: [], forward: ['http://localhost:3000/docs'], width: 'desktop' } }))
        .emitted(IslandEvents.TitleChanged({ title: 'localhost:5173' }))
        .resolve(Probe, PreviewMessage.Probed({ url: app, verdict: 'open', detail: '' }))
        .expect(action('back'))
        .toHaveAttribute('disabled', '')
        .click(action('forward'))
        .emitted(IslandEvents.ParamsChanged({ params: { url: 'http://localhost:3000/docs', back: [app], forward: [], width: 'desktop' } }))
        .emitted(IslandEvents.TitleChanged({ title: 'localhost:3000' }))
        .resolve(Probe, PreviewMessage.Probed({ url: 'http://localhost:3000/docs', verdict: 'open', detail: '' }))
    }),
  )

  it.effect('scene: an address that is not a web one is refused with an example, and nothing loads', () =>
    Effect.gen(function* () {
      const s = yield* mounted()
      s.resolve(Probe, PreviewMessage.Probed({ url: app, verdict: 'open', detail: '' }))
      s.type(Locator.attr('id', 'preview-address'), 'file:///etc/passwd')
        .submit(Locator.attr('role', 'toolbar'))
        .expect(Locator.attr('data-preview-error', ''))
        .toHaveText('file:///etc/passwd is not a web address: type one such as localhost:5173.')
    }),
  )

  it.effect('scene: an empty panel offers the thread dev servers, and the phone width is kept in the params', () =>
    Effect.gen(function* () {
      const s = yield* mounted(restored({ url: '' }))
      s.expect(notice('empty'))
        .toHaveText(/^Open a dev server/)
        .click(Locator.attr('data-preview-server', '5173'))
        .emitted(IslandEvents.ParamsChanged({ params: { url: app, back: [], forward: [], width: 'desktop' } }))
        .emitted(IslandEvents.TitleChanged({ title: 'localhost:5173' }))
        .resolve(Probe, PreviewMessage.Probed({ url: app, verdict: 'open', detail: '' }))
      s.click(Locator.attr('data-preview-width', 'phone'))
        .emitted(IslandEvents.ParamsChanged({ params: { width: 'phone' } }))
        .expect(Locator.attr('data-preview-width', 'phone'))
        .toHaveAttribute('aria-pressed', 'true')
    }),
  )

  it.effect('scene: two panels keep their own address and width', () =>
    Effect.gen(function* () {
      const first = yield* mounted()
      const second = yield* mounted(restored({ url: 'http://localhost:4000/' }))
      first.resolve(Probe, PreviewMessage.Probed({ url: app, verdict: 'open', detail: '' }))
      second.resolve(Probe, PreviewMessage.Probed({ url: 'http://localhost:4000/', verdict: 'open', detail: '' }))
      first.click(Locator.attr('data-preview-width', 'phone')).emitted(IslandEvents.ParamsChanged({ params: { width: 'phone' } }))
      first.expect(Locator.attr('data-preview-width-now', 'phone')).toExist()
      second.expect(Locator.attr('data-preview-width-now', 'desktop')).toExist()
      second.expect(Locator.attr('id', 'preview-address')).toHaveValue('http://localhost:4000/')
    }),
  )
})

describe('preview addresses', () => {
  it('reads localhost as the server machine when the page was reached over the network, and flags mixed content', () => {
    const remote = { protocol: 'http:', hostname: '192.168.1.44', origin: 'http://192.168.1.44:7340' }
    assert.strictEqual(PreviewAddress.reach({ input: 'localhost:5173/a', page: remote }), 'http://192.168.1.44:5173/a')
    assert.strictEqual(PreviewAddress.reach({ input: 'localhost:5173', page: { ...remote, hostname: 'localhost' } }), 'http://localhost:5173/')
    assert.strictEqual(PreviewAddress.reach({ input: 'https://example.com', page: remote }), 'https://example.com/')
    assert.strictEqual(PreviewAddress.blocked({ url: 'http://localhost:5173/', page: { ...remote, protocol: 'https:' } }), 'mixed')
    assert.strictEqual(PreviewAddress.blocked({ url: 'http://localhost:5173/', page: remote }), undefined)
    assert.isTrue(PreviewAddress.sameOrigin({ url: 'http://192.168.1.44:7340/x', page: remote }))
  })
})
