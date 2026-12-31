import { assert, describe, it } from '@effect/vitest'
import { LanderKnownReds } from '../src/lander-known-reds.ts'
import { LanderTestLog } from '../src/lander-test-log.ts'
import { LanderTriage } from '../src/lander-triage.ts'

const file = 'plugins/example/test/mixed.test.ts'
const skipped = `${file} > waits for a worker`
const passed = `${file} > saves a draft`
const failing = `${file} > opens a draft`
const previous = LanderKnownReds.forNewMain({ main: 'abc', time: '12:00', carried: [skipped, passed, failing] })
const log = [
  ` ❯ |unit| ${file} (3 tests | 1 failed | 1 skipped) 15ms`,
  '   ↓ waits for a worker',
  '   ✓ saves a draft 5ms',
  '   × opens a draft 10ms',
  '⎯⎯⎯ Failed Tests 1 ⎯⎯⎯',
  ` FAIL  |unit| ${failing}`,
  ' Test Files  1 failed (1)',
].join('\n')

const afterMixedRun = () => {
  const ranFiles = LanderTestLog.ranFiles(log)
  const failingIds = LanderTestLog.failingIds(log)
  assert.deepStrictEqual(ranFiles, [file])
  assert.deepStrictEqual(failingIds, [failing])

  return LanderKnownReds.mainRun({
    knownReds: previous,
    main: 'abc',
    time: '12:01',
    newer: false,
    rows: [...ranFiles.map(path => `checked ${path}`), ...failingIds.map(id => `red ${id}`)],
  })
}

describe('known reds after a file with a skip, a pass and a failure', () => {
  // SKP1 characterizes the gap: the checked row loses the skip's identity before the next gate.
  it('currently calls the skipped test new when it fails again, while the failing sibling stays known', () => {
    const knownReds = afterMixedRun()
    assert.deepStrictEqual(LanderKnownReds.redIds(knownReds), [failing])
    const mainReds = LanderKnownReds.mainReds({ knownReds, greenFiles: [] })
    assert.deepStrictEqual(LanderTriage.newReds({ failing: [skipped, failing], mainReds }), [skipped])
  })

  it('does not let a skip preserve a stale row that would excuse a new failure of the passing sibling', () => {
    const knownReds = afterMixedRun()
    assert.notInclude(LanderKnownReds.redIds(knownReds), passed)
    const mainReds = LanderKnownReds.mainReds({ knownReds, greenFiles: [] })
    assert.deepStrictEqual(LanderTriage.newReds({ failing: [passed], mainReds }), [passed])
  })
})
