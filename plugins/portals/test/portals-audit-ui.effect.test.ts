// @vitest-environment happy-dom
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator, Story } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { HintActions } from '@notrecode/web-plugin/hint-actions'
import type { Portal, PortalEvent } from '../src/contracts.ts'
import { PortalListed } from '../src/contracts.ts'
import { Effect } from 'effect'
import { ExtendPortal, LoadAudit, LoadPortals, LoadProcesses, PortalsMessage, PortalsNoDeps } from '../src/ui/portals.ts'

/**
 * The Portals panel's Audit tab (`portals.audit`) and its extend presets: the trail of who opened, connected to,
 * extended and closed each portal and when, and `+1 h` / `+1 day` / the configured maximum as one press inside the
 * extend confirmation — disabled, with the maximum named, when a preset would reach past `portals.maxTtlSeconds`.
 *
 * The trail names a participant and the carrier they came in on, never a ticket: a gateway ticket is a single-use
 * secret and has no place in a list a thread's readers can open.
 */

/** A portal as `portals.open` and the other writes answer it: a full record. */
const portalRecord = (change: Partial<Portal> & Pick<Portal, 'id'>): Portal => ({
  thread: 't1',
  owner: 'web-dev',
  port: 5173,
  process: 'dev',
  title: 'Web dev server',
  createdAt: 1_700_000_000_000,
  expiresAt: 1_700_028_800_000,
  closedAt: null,
  status: 'open',
  ...change,
})

const portal = (change: Partial<PortalListed> & Pick<PortalListed, 'id'>): PortalListed => portalRecord(change)

/** One row of the trail: the owner opening it, a viewer connecting through the gateway, an extend, a close. */
const event = (change: Partial<PortalEvent> & Pick<PortalEvent, 'id' | 'kind' | 'at'>): PortalEvent => ({
  portal: 'ptl_a',
  thread: 't1',
  participant: 'web-dev',
  carrier: null,
  streams: 0,
  bytesIn: 0,
  bytesOut: 0,
  ...change,
})

const button = (name: string) => HtmlLocator.role('button', { name })

const inPortal = (id: string, locator: Parameters<typeof Locator.inside>[1]) => Locator.inside(Locator.attr('data-portal', id), locator)

const auditTab = Locator.attr('data-portal-tab', 'audit')

/** A thread's list, with the maximum `portals.maxTtlSeconds` the panel read alongside it (`0`: it could not). */
const loaded = (portals: ReadonlyArray<PortalListed>, maxTtlSeconds = 604_800, now = 1_700_000_100_000) =>
  PortalsMessage.Loaded({ threadId: 't1', portals: [...portals], now, maxTtlSeconds })

const noProcesses = PortalsMessage.LoadedProcesses({ processes: [], error: '' })

/** Two connected-ish rows: a nameless owner event and a viewer that came in through the gateway. */
const trail = [
  event({ id: 1, kind: 'opened', at: 1_700_000_000_000 }),
  event({ id: 2, kind: 'connected', at: 1_700_000_300_000, participant: 'pat', carrier: 'gateway', streams: 3, bytesIn: 2_048, bytesOut: 4_096 }),
]

describe('Portals audit and extend presets', () => {
  it.effect('scene: the Audit tab reads portals.audit and draws who opened and who connected, and when', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PortalsNoDeps, {})
      s.resolve(LoadPortals, loaded([portal({ id: 'ptl_a' })])).resolve(LoadProcesses, noProcesses)
      s.expect(auditTab).toExist()
      s.click(auditTab)
        .expectExact(LoadAudit)
        .resolve(LoadAudit, PortalsMessage.LoadedAudit({ events: trail }))
        // Each row is who and where, never a ticket: the trail has no gateway URL in it.
        .expect(Locator.text('opened · web-dev · this machine · 2023-11-14 22:13'))
        .toExist()
        .expect(Locator.text('connected · pat · gateway · 2023-11-14 22:18'))
        .toExist()
        .expect(Locator.text('__notre_portal'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: the Portals tab comes back with the rows it read, and its form', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PortalsNoDeps, {})
      s.resolve(LoadPortals, loaded([portal({ id: 'ptl_a' })])).resolve(LoadProcesses, noProcesses)
      s.click(auditTab)
        .resolve(LoadAudit, PortalsMessage.LoadedAudit({ events: trail }))
        .click(Locator.attr('data-portal-tab', 'portals'))
        .expect(inPortal('ptl_a', button('Extend')))
        .toExist()
        .expect(Locator.attr('data-portal-audit-list'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: a trail that could not be read says why, and the rows it read come back', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PortalsNoDeps, {})
      s.resolve(LoadPortals, loaded([portal({ id: 'ptl_a' })])).resolve(LoadProcesses, noProcesses)
      s.click(auditTab)
        .resolve(LoadAudit, PortalsMessage.AuditFailed({ message: 'PortalRefused: the audit trail needs the manage right on this thread' }))
        .expect(Locator.attr('data-portal-audit-error'))
        .toHaveText('PortalRefused: the audit trail needs the manage right on this thread')
        // The list is its own read: a refused trail says nothing about the portals the thread can still show.
        .click(Locator.attr('data-portal-tab', 'portals'))
        .expect(inPortal('ptl_a', Locator.text('127.0.0.1:5173')))
        .toExist()
    }),
  )

  it.effect('scene: past the maximum, +1 day is disabled and the panel raises the setting that bounds it in one press', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PortalsNoDeps, {})
      // The installation tops a portal out at an hour: a day is past it, and a person is told what bounds it.
      s.resolve(LoadPortals, loaded([portal({ id: 'ptl_a' })], 3_600)).resolve(LoadProcesses, noProcesses)
      s.click(inPortal('ptl_a', button('Extend')))
        .expect(inPortal('ptl_a', button('+1 h')))
        .toExist()
        .expect(inPortal('ptl_a', button('+1 day')))
        .toBeDisabled()
        .expect(Locator.text('+1 day is past portals.maxTtlSeconds (1 h)'))
        .toExist()
        // Raising it is one press, to exactly the preset's lifetime.
        .expect(Locator.attr(HintActions.attribute, HintActions.encode({ _tag: 'ConfigSet', key: 'portals.maxTtlSeconds', value: '86400' })))
        .toHaveText('Set portals.maxTtlSeconds')
    }),
  )

  it.effect('scene: a preset extends by exactly its own lifetime, in one press', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PortalsNoDeps, {})
      s.resolve(LoadPortals, loaded([portal({ id: 'ptl_a' })])).resolve(LoadProcesses, noProcesses)
      s.click(inPortal('ptl_a', button('Extend')))
        .click(inPortal('ptl_a', button('+1 h')))
        .expectExact(ExtendPortal.make({ portal: 'ptl_a', ttlSeconds: 3_600 }))
        .resolve(ExtendPortal, PortalsMessage.Extended({ portal: portalRecord({ id: 'ptl_a', expiresAt: 1_700_003_700_000 }) }))
        .expect(Locator.text('Web dev server now expires 2023-11-14 23:15.'))
        .toExist()
        // Extending reads the list again: the row's time left comes from the read, never from the answer.
        .expectExact(LoadPortals)
        .resolve(LoadPortals, loaded([portal({ id: 'ptl_a', expiresAt: 1_700_003_700_000 })]))
    }),
  )

  it.effect('scene: the last preset reaches exactly the configured maximum', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PortalsNoDeps, {})
      s.resolve(LoadPortals, loaded([portal({ id: 'ptl_a' })], 604_800)).resolve(LoadProcesses, noProcesses)
      s.click(inPortal('ptl_a', button('Extend')))
        .click(inPortal('ptl_a', button('To the maximum (7 d)')))
        .expectExact(ExtendPortal.make({ portal: 'ptl_a', ttlSeconds: 604_800 }))
        .resolve(ExtendPortal, PortalsMessage.Extended({ portal: portalRecord({ id: 'ptl_a', expiresAt: 1_700_604_900_000 }) }))
        .resolve(LoadPortals, loaded([portal({ id: 'ptl_a', expiresAt: 1_700_604_900_000 })]))
    }),
  )

  it.effect('scene: a run that could not read the maximum offers both presets, and no invented one', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PortalsNoDeps, {})
      s.resolve(LoadPortals, loaded([portal({ id: 'ptl_a' })], 0)).resolve(LoadProcesses, noProcesses)
      s.click(inPortal('ptl_a', button('Extend')))
        .expect(inPortal('ptl_a', button('+1 day')))
        .toBeDisabled(false)
        .expect(Locator.text('To the maximum', { exact: false }))
        .toBeAbsent()
        .expect(Locator.text('past portals.maxTtlSeconds'))
        .toBeAbsent()
    }),
  )

  it.effect('story: the trail lives in the Model, in the order the read answered it', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(PortalsNoDeps, {})
      s.resolve(LoadPortals, loaded([portal({ id: 'ptl_a' })])).resolve(LoadProcesses, noProcesses)
      s.send(PortalsMessage.SelectedTab({ tab: 'audit' }))
      s.resolve(LoadAudit, PortalsMessage.LoadedAudit({ events: trail }))
      assert.strictEqual(s.model.tab, 'audit')
      assert.deepStrictEqual(
        s.model.trail.map(row => row.kind),
        ['opened', 'connected'],
      )
      s.send(PortalsMessage.SelectedTab({ tab: 'portals' }))
      assert.strictEqual(s.model.tab, 'portals')
      // The trail stays in the Model across a tab switch: coming back draws it without a second read.
      assert.strictEqual(s.model.trail.length, 2)
    }),
  )
})
