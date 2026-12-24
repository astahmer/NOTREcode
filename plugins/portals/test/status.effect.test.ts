import * as NodeServices from '@effect/platform-node/NodeServices'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { Popover, PopoverEvents } from '@effect/ui-kit'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { temporaryDatabase } from '@notrecode/kernel-test/database'
import { toolsExposed } from '@notrecode/runtime-contracts/exposure'
import { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { Effect, Layer } from 'effect'
import type { PortalListed } from '../src/contracts.ts'
import { portalsPlugin } from '../src/index.ts'
import { ClosePortal, CopyTicket, LoadPortals, OpenPortal, PortalsStatusMessage, PortalsStatusNoDeps } from '../src/ui/status.ts'

/**
 * The status bar's count of the focused thread's open portals (`portals.status`, `src/ui/status.ts`): it counts only the
 * portals still open, draws nothing for a thread with none or a caller who may not read the list, follows a focus
 * switch and the poll, and asks before a close ends every viewer's session. Two chips keep their own list and state.
 */

const now = 1_700_000_000_000

const portal = (id: string, title: string): PortalListed => ({
  id,
  thread: 't1',
  owner: 'alice',
  port: 5173,
  process: 'dev',
  title,
  createdAt: now - 60_000,
  expiresAt: now + 90 * 60_000,
  closedAt: null,
  status: 'open',
})

const web = portal('ptl_web', 'Web dev server')
const api = portal('ptl_api', 'API')

const chip = Locator.attr('id', 'portals-chip')
const hidden = Locator.attr('data-portals-status', 'hidden')
const list = Locator.attr('data-portals-list', '')
/** The kit's Popover is a child a scene does not run: its press on the chip is the open it asks for. */
const pressed = PopoverEvents.RequestedOpen({ triggerId: 'portals-chip', reason: 'trigger-press' })

/** `ui.contributions` and `tools.exposed` with no entries: the bases every plugin's contributions add to. */
const bases = definePlugin({
  id: 'bases',
  version: '1.0.0',
  operations: [uiContributions, toolsExposed],
  setup: Effect.succeed([
    contribute(uiContributions).impl({ name: 'base', strength: 'default', run: () => Effect.succeed([]) }),
    contribute(toolsExposed).impl({ name: 'base', strength: 'default', run: () => Effect.succeed([]) }),
  ]),
})

describe('the portals status chip', () => {
  it.live('is contributed to statusbar.items as an Effect UI island', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([bases, portalsPlugin({ owner: { id: 'alice', kind: 'human' }, gateway: false })])
      const entries = yield* kernel.invoke(uiContributions, { slot: 'statusbar.items' })
      const status = entries.find(entry => entry.id === 'portals.status')
      assert.deepInclude(status, { plugin: 'portals', _tag: 'SlotItem', slot: 'statusbar.items' })
      assert.deepEqual(status?._tag === 'SlotItem' ? status.source : undefined, { _tag: 'Island', module: '@notrecode/portals/ui/status' })
    }).pipe(Effect.scoped, Effect.provide(Layer.provideMerge(temporaryDatabase('portals-status.db'), NodeServices.layer))),
  )

  it.effect('counts the open portals and draws nothing for a thread with none', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PortalsStatusNoDeps, {})
      s.expectHas(LoadPortals.make())
      s.resolve(LoadPortals, PortalsStatusMessage.Loaded({ thread: 't1', portals: [], now }))
      s.expect(hidden).toExist()
      s.expect(chip).toBeAbsent()
      s.subscription('poll', PortalsStatusMessage.Refreshed())
      s.resolve(LoadPortals, PortalsStatusMessage.Loaded({ thread: 't1', portals: [web, api], now }))
      s.expect(chip).toHaveText('2 portals')
      s.expect(list).toBeAbsent()
    }),
  )

  it.effect('hides for good when the list is denied, and stops polling', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PortalsStatusNoDeps, {})
      s.resolve(LoadPortals, PortalsStatusMessage.Failed({ denied: true }))
      s.expect(hidden).toExist()
      s.subscription('focused', PortalsStatusMessage.Followed({ thread: 't2' }))
      s.expectNone()
    }),
  )

  it.effect('opens, copies, and closes only after a second press', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PortalsStatusNoDeps, {})
      s.resolve(LoadPortals, PortalsStatusMessage.Loaded({ thread: 't1', portals: [web], now }))
      s.childEmit(Popover, 'portals-list', pressed)
      s.expect(list).toExist()
      s.expect(Locator.text('127.0.0.1:5173 · 1 h 30 min left')).toExist()
      s.click(Locator.attr('aria-label', 'Open Web dev server'))
      s.expectHas(OpenPortal.make({ id: 'ptl_web' }))
      s.resolve(OpenPortal, PortalsStatusMessage.Noticed({ notice: '' }))
      s.click(Locator.attr('aria-label', 'Copy the link to Web dev server'))
      s.expectHas(CopyTicket.make({ id: 'ptl_web' }))
      s.resolve(CopyTicket, PortalsStatusMessage.Noticed({ notice: 'Link copied. It opens this portal for one viewer for 60 seconds.' }))
      s.expect(Locator.text('Link copied. It opens this portal for one viewer for 60 seconds.')).toExist()
      s.click(Locator.attr('aria-label', 'Close Web dev server'))
      s.expectNone()
      s.expect(Locator.text('Close Web dev server for everyone?')).toExist()
      s.click(Locator.attr('aria-label', 'Close Web dev server for everyone'))
      s.expectHas(ClosePortal.make({ id: 'ptl_web' }))
      s.resolve(ClosePortal, PortalsStatusMessage.Closed({ id: 'ptl_web' }))
      s.resolve(LoadPortals, PortalsStatusMessage.Loaded({ thread: 't1', portals: [], now }))
      s.expect(hidden).toExist()
    }),
  )

  it.effect('a focus switch reads the next thread and closes the open list', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PortalsStatusNoDeps, {})
      s.resolve(LoadPortals, PortalsStatusMessage.Loaded({ thread: 't1', portals: [web], now }))
      s.childEmit(Popover, 'portals-list', pressed)
      s.expect(list).toExist()
      // The thread the mount already read, said again when the chip starts following: no second read.
      s.subscription('focused', PortalsStatusMessage.Followed({ thread: '' }))
      s.expectNone()
      s.subscription('focused', PortalsStatusMessage.Followed({ thread: 't2' }))
      s.resolve(LoadPortals, PortalsStatusMessage.Loaded({ thread: 't2', portals: [{ ...api, thread: 't2' }], now }))
      s.expect(chip).toHaveText('1 portal')
      s.expect(list).toBeAbsent()
    }),
  )

  // Writing-plugins rule 7: two chips keep their own list, popover and pending close.
  it.effect('two chips keep their own state: asking to close in one leaves the other alone', () =>
    Effect.gen(function* () {
      const first = yield* HtmlScene.make(PortalsStatusNoDeps, {})
      const second = yield* HtmlScene.make(PortalsStatusNoDeps, {})
      first.resolve(LoadPortals, PortalsStatusMessage.Loaded({ thread: 't1', portals: [web, api], now }))
      second.resolve(LoadPortals, PortalsStatusMessage.Loaded({ thread: 't2', portals: [{ ...api, thread: 't2' }], now }))
      first.childEmit(Popover, 'portals-list', pressed)
      first.click(Locator.attr('aria-label', 'Close API'))
      first.expect(Locator.text('Close API for everyone?')).toExist()
      first.expect(chip).toHaveText('2 portals')
      second.expect(chip).toHaveText('1 portal')
      second.expect(list).toBeAbsent()
      second.childEmit(Popover, 'portals-list', pressed)
      second.expect(Locator.text('Close API for everyone?')).toBeAbsent()
      second.expect(Locator.attr('aria-label', 'Close API')).toExist()
    }),
  )
})
