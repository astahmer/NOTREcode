import { assert, describe, it } from '@effect/vitest'
import { parseWorkersFile, withoutPaused } from '../worker.ts'

const now = 1_800_000_000_000

describe('a host paused on the fleet takes no test run', () => {
  it('leaves out the workers the live roster holds paused, by fleet host or by name, and says why', () => {
    // What `HostRoster.pausedIn` reads from the live roster (plugins/fleet/test/host-roster.test.ts proves the decode).
    const paused = [
      { id: 'emi-fixe', name: 'emi-fixe', until: null },
      { id: 'cachyos', name: 'cachyos', until: now + 30 * 60_000 },
    ]
    const parsed = parseWorkersFile(
      JSON.stringify({
        workers: [
          { name: 'emi', ssh: 'emi-wsl', host: 'emi-fixe' },
          { name: 'cachyos', ssh: 'cachyos-lan' },
          { name: 'm1', ssh: 'm1-perso', host: 'm1-perso' },
        ],
      }),
    )
    assert.equal(parsed._tag, 'Workers')
    const workers = parsed._tag === 'Workers' ? parsed.workers : []
    const result = withoutPaused({ workers, paused, now })

    assert.deepEqual(
      result.kept.map(worker => worker.workerId),
      ['m1'],
      'an unpaused host keeps its runs',
    )
    assert.deepEqual(result.skipped, [
      { workerId: 'emi', message: 'fleet host emi-fixe is paused (until resumed); `notre fleet resume emi-fixe` lets runs in' },
      { workerId: 'cachyos', message: 'fleet host cachyos is paused (30 min left); `notre fleet resume cachyos` lets runs in' },
    ])
  })

  it('keeps every worker when the roster names no pause', () => {
    const workers = [{ workerId: 'emi', sshTarget: 'emi-wsl', slots: 1 }]
    assert.deepEqual(withoutPaused({ workers, paused: [], now }).kept, workers)
  })
})
