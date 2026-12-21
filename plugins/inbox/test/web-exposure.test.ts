import { assert, describe, it } from '@effect/vitest'
import {
  inboxAct,
  inboxArchive,
  inboxChanges,
  inboxCounts,
  inboxList,
  inboxMarkAllRead,
  inboxMarkRead,
  inboxThreadBadges,
  inboxWatch,
} from '../src/contracts.ts'

/**
 * Every operation the inbox's web islands call (the rail bell, the Notifications panel, the thread rows' badges). The
 * shell hides a rail entry whose island is refused one of its calls as not exposed, so an operation missing here from
 * the `default` and `ui` audiences takes the bell off the rail of every web session bound to `server.expose` (M68).
 */
const webOperations = [inboxChanges, inboxCounts, inboxList, inboxAct, inboxMarkRead, inboxMarkAllRead, inboxArchive, inboxWatch, inboxThreadBadges]

describe('the inbox web islands', () => {
  it('reach every operation they call through the default or ui audience', () => {
    const unreachable = webOperations.filter(operation => !(operation.exposure ?? []).some(audience => audience === 'default' || audience === 'ui'))
    assert.deepStrictEqual(
      unreachable.map(operation => operation.id),
      [],
    )
  })

  it('stay out of the guest ceiling, so a guest draws no bell', () => {
    const guest = webOperations.filter(operation => (operation.exposure ?? []).some(audience => audience === 'guest'))
    assert.deepStrictEqual(
      guest.map(operation => operation.id),
      [],
    )
  })
})
