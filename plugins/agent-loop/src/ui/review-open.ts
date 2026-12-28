import { PanelUrl } from '@notrecode/web-plugin/url-state'
import { Schema } from 'effect'
import type { Question } from '../question-contracts.ts'

/**
 * A visual review away from the card that asks it: the address bar names the one open over its thread, the page command
 * `page.agentloop.review.open` asks for one from elsewhere (an inbox row's Open, a notification), and the opener island
 * (`review-opener.ts`) hands it to the card that draws its question. The card keeps this state to itself
 * (`question-card.ts`); the opener only needs what is here, so its own code stays small.
 */

/**
 * The review open over the thread, in the address bar (`p.agent-loop.review`, its question's id): the browser's or the
 * phone's Back closes it and stays on the thread instead of leaving the page. A reload or a plain link open nothing: the
 * name is only a name there, and the card that asks the review is what draws it. Back and Forward do move it — Back
 * closes, Forward re-opens it on that card — and so does any view putting stashed parameters back, which the card reads
 * as it draws: a review asked for from elsewhere (`page.agentloop.review.open`, the inbox, a notification) opens this way.
 * `question` names a question opened large the same way (`question-large.ts`).
 */
export const reviewUrl = PanelUrl.make({
  plugin: 'agent-loop',
  fields: { review: Schema.String, question: Schema.String },
  defaults: { review: '', question: '' },
})

/** The open questions a card only points at, because they are answered over the whole window. */
export class OverWindow {
  /** A visual review nobody answered yet. */
  static readonly review = (question: Question) => question.review !== undefined && question.status === 'open'

  /** A mockup set nobody sent yet (`mockup.ts`), named in the address the same way. */
  static readonly mockup = (question: Question) => question.mockup !== undefined && question.status === 'open'

  static readonly any = (question: Question) => OverWindow.review(question) || OverWindow.mockup(question)
}
