import { assert, describe, it } from 'vitest'
import { integrationExposureEntries } from '../src/exposures.ts'

const serverRouteOf = (operation: string) => {
  const entry = integrationExposureEntries.find(each => each._tag === 'Tool' && each.operation === operation)
  return entry?._tag === 'Tool' ? entry.cli?.server : undefined
}

/**
 * The CLI sends a local call to this home's `notre serve` by what the exposure declares (`cli.server`): the queue's pump
 * lives there, and a landing forked into a one-shot `notre` dies with the process. A typo here would keep it local.
 */
describe('the integration-queue exposures declare the calls the installation owns', () => {
  it('routes every integrations queue mutation, and a landing only for a thread source', () => {
    assert.deepStrictEqual(serverRouteOf('integrations.enqueue'), {})
    assert.deepStrictEqual(serverRouteOf('integrations.cancel'), {})
    assert.deepStrictEqual(serverRouteOf('landing.enqueue'), { set: ['thread'], only: { source: ['thread'] } })
  })

  it('declares no route for a call that stays in the calling process', () => {
    assert.isUndefined(serverRouteOf('landing.drop'))
    assert.isUndefined(serverRouteOf('integrations.list'))
  })
})
