import type { Html } from '@effect/ui/html'
import { secondarySm } from './button-secondary-sm.ts'

/** The attribute a hint's button carries its step in: the page's click listener reads it and runs `page.hint.run`. */
export const hintAttribute = 'data-hint-action'

/**
 * The Retry of a view whose code could not load: the page asks again for every part that failed. Its step is written out
 * (`HintActions` decodes it), so the layout, which draws it with the server away, boots without the hints' Schemas.
 */
export const retryButton = <M>(h: Html.H<M>) =>
  h.button.attr('type', 'button').attr(hintAttribute, '{"_tag":"RetryParts"}').class(secondarySm).children('Retry')
