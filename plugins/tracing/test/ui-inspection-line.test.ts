import type { InspectorEvent } from '../src/traces-schemas.ts'
import { assert, describe, it } from '@effect/vitest'
import { inspectionLine } from '../src/ui/traces.ts'

const entry = (over: Partial<InspectorEvent>): InspectorEvent => ({
  kind: 'activity',
  name: 'step',
  status: 'committed',
  startedAt: 0,
  endedAt: 1,
  offset: '+0ms',
  duration: '1ms',
  attempts: 1,
  detail: null,
  ...over,
})

describe('inspectionLine', () => {
  it('shows the attempt count and the first line of the failure detail', () => {
    assert.strictEqual(
      inspectionLine(
        entry({
          kind: 'activity',
          name: 'flaky',
          status: 'committed',
          startedAt: 0,
          endedAt: 5,
          offset: '+0ms',
          duration: '5ms',
          attempts: 3,
          detail: 'attempt 2 failed\nstack',
          childRunId: null,
        }),
      ),
      '+0ms activity flaky — committed (5ms) ×3 · attempt 2 failed',
    )
  })

  it('points a child entry at the run it started', () => {
    assert.strictEqual(
      inspectionLine(
        entry({
          kind: 'child',
          name: 'fixture.lines',
          status: 'running',
          offset: '+1ms',
          duration: null,
          attempts: 1,
          detail: null,
          childRunId: 'r/child:1',
        }),
      ),
      '+1ms child fixture.lines — running → r/child:1',
    )
  })
})
