import type { ThreadBandView } from '@notrecode/runtime-contracts/thread-bands'
import { makePanelChannels } from '@notrecode/web-plugin/panel-channel'

const unread: ReadonlyArray<ThreadBandView> = []

/**
 * What the bands of each thread this page showed said last, one channel per thread: the thread's line reads them, and the
 * composer's edge names the first that failed or needs the person. A thread opened again draws its line on the first
 * frame, and a reconnect keeps it while the next read runs.
 */
export const lineViews = {
  ...makePanelChannels<ReadonlyArray<ThreadBandView>>({ empty: unread, same: (left, right) => left === right }),
  /** Whether a read of this thread's bands answered yet. */
  read: (threadId: string): boolean => lineViews.of(threadId).current() !== unread,
}

/**
 * What the context cards that need the person said last, per thread, beside the bands (`lineViews`): read apart, so a late
 * card never holds the bands, and the edge names a card's need only when no band failed or needs.
 */
export const lineCards = {
  ...makePanelChannels<ReadonlyArray<ThreadBandView>>({ empty: unread, same: (left, right) => left === right }),
  /** Whether a read of this thread's cards answered yet: a card that answered with no need is absent from the answer. */
  read: (threadId: string): boolean => lineCards.of(threadId).current() !== unread,
}
