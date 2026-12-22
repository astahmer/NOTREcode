import { assert, describe, it } from 'vitest'
import { ownedCall } from '../src/on-server.ts'

/**
 * `notre landing enqueue --thread <thread>` queues the same integration entry as `notre integrations enqueue`, so it goes to
 * the live `notre serve` that pumps the queue. A revision (`notre landing enqueue <id12> <bookmark>`) goes to the fleet
 * ledger, which has no pump: it stays in the calling process, where the turn's thread still signs its `by=` column.
 */
describe('landing.enqueue: which calls the installation owns', () => {
  // What the integration-queue exposures declare in `cli.server`: `landing.enqueue` routes a thread source, the
  // integrations queue mutations route every call.
  const route = { set: ['thread'], only: { source: ['thread'] } }
  const always = {}

  it('sends a thread source to the installation, named by its field or by `source`', () => {
    assert.isTrue(ownedCall({ route, input: { thread: 'th-1' } }))
    assert.isTrue(ownedCall({ route, input: { source: 'thread', thread: 'th-1', description: 'd' } }))
  })

  it('keeps a revision in this process, whatever else the input carries', () => {
    assert.isFalse(ownedCall({ route, input: { id: 'abcdef012345', bookmark: 'l-x' } }))
    assert.isFalse(ownedCall({ route, input: { source: 'revision', id: 'abcdef012345', bookmark: 'l-x' } }))
    assert.isFalse(ownedCall({ route, input: { source: 'revision', thread: 'th-1' } }))
  })

  it('owns the integrations queue mutations', () => {
    assert.isTrue(ownedCall({ route: always, input: { thread: 'th-1' } }))
    assert.isTrue(ownedCall({ route: always, input: { id: 'e-1' } }))
  })

  it('keeps an operation that declares no route in this process', () => {
    assert.isFalse(ownedCall({ route: undefined, input: { thread: 'th-1' } }))
  })
})
