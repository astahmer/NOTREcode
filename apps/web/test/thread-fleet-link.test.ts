import { assert, describe, it } from '@effect/vitest'
import { FleetLinks } from '@notrecode/paired-servers/fleet-link'
import { showThread, ThreadPanelMessage, ThreadPanelPart } from '@notrecode/threads/web/thread-panel-part'
import { ThreadViewMessage } from '@notrecode/threads/web/thread-view-part'

/**
 * An open thread of a paired server whose machine stopped answering (plugins/web-app/README.md): the composer's
 * place says the machine is offline and since when, instead of a send that would only fail.
 */

const onThread = (threadId: string) => showThread(ThreadPanelPart.init().model, { threadId, title: 'Fix the precheck', choice: undefined, runId: '' })
const keysOf = (threadId: string) => ThreadPanelPart.subscriptions(onThread(threadId), message => message, 'p1').map(each => each.key)

describe('the machine an open fleet thread lives on', () => {
  it('is followed while a paired server’s thread is open', () => {
    assert.isTrue(keysOf('server:build-box/t1').some(key => key.startsWith('p1/fleet')))
  })

  it('an offline link replaces the composer with the reason, and a link that answers again gives it back', () => {
    const model = onThread('server:build-box/t1')
    const offline = { host: 'build-box', status: 'connecting', lastSeenAt: 1_000, readAt: 1_000 + 3 * 60_000 }
    const down = ThreadPanelPart.update(
      model,
      ThreadPanelMessage.GotThreadViewMessage({ message: ThreadViewMessage.ReceivedFleetLink({ thread: 'server:build-box/t1', link: offline }) }),
    ).model
    assert.isTrue(FleetLinks.down(down.threadView.fleetLink))
    assert.strictEqual(
      FleetLinks.down(down.threadView.fleetLink) ? FleetLinks.sentence(down.threadView.fleetLink) : '',
      'build-box is offline · last answered 3m ago',
    )
    const back = ThreadPanelPart.update(
      down,
      ThreadPanelMessage.GotThreadViewMessage({
        message: ThreadViewMessage.ReceivedFleetLink({ thread: 'server:build-box/t1', link: { ...offline, status: 'online' } }),
      }),
    ).model
    assert.isFalse(FleetLinks.down(back.threadView.fleetLink))
  })
})
