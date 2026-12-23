import { assert, describe, it } from '@effect/vitest'
import { drainedLine } from '../src/worker-main.ts'

/** A drain is an operator taking a machine out of the fleet, so the line names the token that brings it back. */
describe('the line a drained worker prints', () => {
  it('says the worker stays down until a person enrolls it, and how', () => {
    const line = drainedLine({ workerId: 'm1', url: 'ws://127.0.0.1:7340' })
    assert.include(line, 'fleet worker m1: drained at ws://127.0.0.1:7340, so it stays down')
    assert.include(line, 'notre fleet enroll --worker-id m1')
  })
})
