import { assert, describe, it } from '@effect/vitest'
import type { HostMetrics } from '../src/contracts.ts'
import { HostStatusFeed } from '../src/status-feed.ts'

/**
 * The status bar's feed: the three readings it draws, never the dashboard's history, processes and threads, and a new
 * one only when the words it shows would change, as Stats and iStat Menus redraw a menu bar item.
 */

const gib = 1024 ** 3

const disk = { path: '/Users/me/.notrecode', totalBytes: 994 * gib, availableBytes: 24 * gib }

const metrics: HostMetrics = {
  host: { name: 'mac-1', platform: 'darwin', cores: 10 },
  at: 1_700_000_004_000,
  cpuPercent: 34.5,
  load: { one: 3.2, five: 2.8, fifteen: 2.1 },
  memory: { totalBytes: 32 * gib, usedBytes: 21.4 * gib },
  disk,
  network: { receivedPerSecond: 1_000, sentPerSecond: 2_000 },
  history: [],
  notrecode: [],
  threads: [],
  unavailable: [],
}

describe('the host status feed', () => {
  it('carries the host, CPU, load, memory and disk, and nothing the status bar does not draw', () => {
    assert.deepStrictEqual(Object.keys(HostStatusFeed.statusOf(metrics)).sort(), ['cpuPercent', 'disk', 'host', 'load', 'memory'])
  })

  it('a reading is news only when a value the items show reads differently', () => {
    const shown = HostStatusFeed.statusOf(metrics)
    const same = (next: HostMetrics) => HostStatusFeed.sameShown(shown, HostStatusFeed.statusOf(next))
    assert.isTrue(same({ ...metrics, cpuPercent: 34.6, load: { one: 9, five: 9, fifteen: 9 } }), '35% stays 35%, and load is only the tooltip')
    assert.isTrue(same({ ...metrics, memory: { totalBytes: 32 * gib, usedBytes: 21.45 * gib } }), '21 GB stays 21 GB')
    assert.isFalse(same({ ...metrics, cpuPercent: 36 }), '35% to 36%')
    assert.isFalse(same({ ...metrics, memory: { totalBytes: 32 * gib, usedBytes: 22 * gib } }), '21 GB to 22 GB')
    assert.isFalse(same({ ...metrics, disk: { ...disk, availableBytes: 23 * gib } }), '24 GB free to 23 GB free')
    assert.isFalse(same({ ...metrics, cpuPercent: null }), 'a probe that stops answering')
  })
})
