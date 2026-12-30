import { makePageChannel } from '@notrecode/web-plugin/shell-channel'
import type { PromptLinkModel } from '../contracts.ts'

/** The draft one opened prompt link left for the new-thread composer to fill, never sent. */
export interface PendingDraft {
  readonly id: string
  readonly prompt: string
  readonly project: string
  readonly model: PromptLinkModel | null
}

const channel = makePageChannel<PendingDraft | null>(null, (left, right) => left?.id === right?.id)
const claimed = new Set<string>()
let tokens = 0

/**
 * Offers a resolved draft to the page's new-thread composer. The channel keeps its current value so a composer that
 * mounts after the offer still sees it; `claim` makes one draft fill at most one composer.
 */
export const pendingDrafts = {
  offer: (draft: Omit<PendingDraft, 'id'>): PendingDraft => {
    tokens += 1
    const offer = { ...draft, id: `prompt-link-${tokens}` }
    channel.publish(offer)
    return offer
  },
  claim: (id: string): boolean => {
    if (claimed.has(id)) return false
    claimed.add(id)
    return true
  },
  /** A new-thread composer follows the pending draft, including one offered before it mounted. */
  changes: channel.changes,
  /** Clears the pending draft left in a test or after a page reset. */
  clear: (): void => {
    claimed.clear()
    channel.keep(null)
  },
}
