import type { ComposerOffer } from '@notrecode/runtime-contracts/composer-suggestions'
import { makePanelChannels } from './panel-channel.ts'

/**
 * The text a plugin offers in a thread tab's composer (`ComposerSuggestion`), one channel per tab: the offer the composer
 * shows now, which it publishes, and the one the person dismissed, which Escape or the page's
 * `page.composer.suggestion.dismiss` sets. The page's `page.composer.suggestion.accept` reads `shown`.
 */
interface ComposerOffers {
  readonly shown: ComposerOffer | null
  /** `ComposerSuggestions.keyOf` of the dismissed offer; `''` when none is. */
  readonly dismissed: string
}

export const composerOffers = makePanelChannels<ComposerOffers>({
  empty: { shown: null, dismissed: '' },
  same: (left, right) => left.shown === right.shown && left.dismissed === right.dismissed,
})
