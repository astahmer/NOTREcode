import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { Effect } from 'effect'
import type { HostMetrics } from '../src/contracts.ts'
import { hostMonitorUi, hostStatusItems } from '../src/ui-metadata.ts'
import { HostStatus } from '../src/ui/status.ts'

/**
 * This machine in the status bar (owner round 35, r35-img7): CPU %, memory used and free disk, one declared item each,
 * offered hidden because each keeps a `machine.status` feed open while it is shown; a press opens the Host panel.
 */

const gib = 1024 ** 3

const metrics: HostMetrics = {
  host: { name: 'mac-1', platform: 'darwin', cores: 10 },
  at: 1_700_000_004_000,
  cpuPercent: 34.5,
  load: { one: 3.2, five: 2.8, fifteen: 2.1 },
  memory: { totalBytes: 32 * gib, usedBytes: 21.4 * gib },
  disk: { path: '/Users/me/.notrecode', totalBytes: 994 * gib, availableBytes: 24 * gib },
  network: null,
  history: [],
  notrecode: [],
  threads: [],
  unavailable: [],
}

describe('the host status items', () => {
  it('declares CPU, memory and free disk in the status bar, each offered hidden', () => {
    assert.deepStrictEqual(
      hostStatusItems.map(item => [item.slot, item.id, item.title, item.hiddenByDefault]),
      [
        ['statusbar.items', 'host-monitor.cpu', 'CPU', true],
        ['statusbar.items', 'host-monitor.memory', 'Memory', true],
        ['statusbar.items', 'host-monitor.disk', 'Free disk', true],
      ],
    )
    for (const item of hostStatusItems) assert.include(hostMonitorUi, item)
  })

  it('reads each metric as Stats words it, and nothing for a probe that did not answer', () => {
    assert.deepInclude(HostStatus.readingOf('cpu', metrics), { label: 'CPU', value: '35%', fill: 34.5 })
    assert.deepInclude(HostStatus.readingOf('memory', metrics), { label: 'RAM', value: '21 GB' })
    assert.deepInclude(HostStatus.readingOf('disk', metrics), { label: 'Disk', value: '24 GB free' })
    assert.match(HostStatus.readingOf('disk', metrics)?.detail ?? '', /^Disk 24 GB free of 994 GB · \/Users\/me\/\.notrecode$/u)
    assert.isNull(HostStatus.readingOf('cpu', { ...metrics, cpuPercent: null }))
    assert.isNull(HostStatus.readingOf('disk', { ...metrics, disk: null }))
  })

  it.effect('scene: follows the host while it is shown, draws each reading pushed, and a press opens the Host panel', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(HostStatus.scene('cpu'), {})
      assert.deepStrictEqual([...s.subscriptions], ['status'], 'one feed, no polling tick')
      s.expect(Locator.attr('data-host-status', 'cpu'))
        .toBeAbsent()
        .subscription('status', HostStatus.message.Seen({ reading: HostStatus.readingOf('cpu', metrics), meters: false }))
        .expect(Locator.attr('data-host-status', 'cpu'))
        .toHaveText('CPU35%')
        .subscription('status', HostStatus.message.Seen({ reading: HostStatus.readingOf('cpu', { ...metrics, cpuPercent: 61 }), meters: false }))
        .expect(Locator.attr('data-host-status', 'cpu'))
        .toHaveText('CPU61%')
        .click(Locator.attr('data-host-status', 'cpu'))
        .emitted(IslandEvents.OpenPanel({ kind: 'host', params: {} }))
    }),
  )

  it.effect('scene: draws the text alone by default, and the meter only once the statusMeters setting is on', () =>
    Effect.gen(function* () {
      const plain = yield* HtmlScene.make(HostStatus.scene('memory'), {})
      plain
        .subscription('status', HostStatus.message.Seen({ reading: HostStatus.readingOf('memory', metrics), meters: false }))
        .expect(Locator.attr('data-part', 'host-status-value'))
        .toHaveText('21 GB')
        .expect(Locator.attr('data-part', 'host-status-meter'))
        .toBeAbsent()
      const metered = yield* HtmlScene.make(HostStatus.scene('memory'), {})
      metered
        .subscription('status', HostStatus.message.Seen({ reading: HostStatus.readingOf('memory', metrics), meters: true }))
        .expect(Locator.attr('data-part', 'host-status-meter'))
        .toExist()
    }),
  )

  it.effect('scene: a feed that fails hides the item, stops following and follows again after a wait', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(HostStatus.scene('disk'), {})
      s.subscription('status', HostStatus.message.Seen({ reading: HostStatus.readingOf('disk', metrics), meters: false }))
        .subscription('status', HostStatus.message.Failed())
        .expect(Locator.attr('data-host-status', 'disk'))
        .toBeAbsent()
      assert.deepStrictEqual([...s.subscriptions], [], 'nothing followed while it waits')
      s.expectExact(HostStatus.retry).resolve(HostStatus.retry, HostStatus.message.Retried())
      assert.deepStrictEqual([...s.subscriptions], ['status'], 'following again')
    }),
  )

  it('declares the meters setting off by default', () => {
    assert.isFalse(HostStatus.metersByDefault)
    assert.strictEqual(HostStatus.metersKey, 'host-monitor.statusMeters')
  })
})
