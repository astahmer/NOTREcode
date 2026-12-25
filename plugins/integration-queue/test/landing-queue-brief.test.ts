import { assert, describe, it } from '@effect/vitest'
import { renderOutput } from '@notrecode/runtime-contracts/render'
import type { LandingQueueEntry, OpenLandingLine } from '../src/contracts.ts'
import { landingExposureEntries } from '../src/landing-exposures.ts'

const now = Date.parse('2026-12-08T23:30:00')

const brief = (entries: ReadonlyArray<LandingQueueEntry>, open: ReadonlyArray<OpenLandingLine> = []) => {
  const entry = landingExposureEntries.find(exposure => exposure._tag === 'Tool' && exposure.operation === 'landing.queue')
  const spec = entry?._tag === 'Tool' ? entry.brief : undefined
  return spec === undefined ? [] : (renderOutput({ spec, output: { entries, open }, now })?.lines ?? []).map(line => line.text)
}

const entry = {
  position: 1,
  id: 'd8162c4a9f70',
  since: null,
  detail: 'by=lead',
  lander: null,
  gate: null,
  firstRed: null,
  sha: null,
  reds: [],
  by: 'lead',
  attention: null,
}

describe('landing queue --brief', () => {
  it('prints one line per entry: name, seq, state, lane and age, and no detail', () => {
    assert.deepStrictEqual(
      brief([
        { ...entry, bookmark: 'l-r124-alpha', status: 'running', lane: 1, seq: 32, sinceAt: now - 3 * 60_000 },
        { ...entry, bookmark: 'l-r124-never-seen', status: 'queued', lane: null, seq: null, sinceAt: null },
      ]),
      ['l-r124-alpha                 land:32    running lane:1 3m ago', 'l-r124-never-seen            land:-     queued  lane:- -'],
    )
    assert.deepStrictEqual(brief([]), ['the fleet landing queue is empty'])
    const stopped = { state: 'refused', stoppedAt: '2026-12-08 22:00:00', reason: 'NOT_PUSHED', by: null, thread: null, commits: [] } as const
    assert.deepStrictEqual(brief([], [{ ...stopped, seq: 7, bookmark: 'l-lost' }]), [
      'the fleet landing queue is empty',
      'l-lost                       land:7     refused, not on main',
    ])
  })
})
