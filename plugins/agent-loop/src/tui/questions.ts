import type { TuiChoiceAsk, TuiChoiceCard, TuiFeatureSpec } from '@notrecode/cli-plugin/tui'
import { Effect } from 'effect'
import { questionsAnswer, questionsList } from '../question-contracts.ts'

/**
 * The question card's plugin half: the ask the open thread's agent waits on, and the answer the person sends. The shell
 * owns the card's drawing, its digits and its Enter -- this module only says what waits and what an answer carries, so an
 * agent still has no way to answer: `questions.answer` runs only from the person's key.
 */

/** The first open question of a thread, or none: the ask the card draws. */
const ask: TuiChoiceCard['ask'] = Effect.fn('tui question ask')(function* (options) {
  const attempts = Math.max(1, options.attempts)
  for (let attempt = 0; attempt < attempts; attempt++) {
    const open = yield* options.connection.invoke(questionsList, { threadId: options.thread, status: 'open', limit: 1 })
    const first = open[0]
    if (first !== undefined) {
      const drawn: TuiChoiceAsk = {
        id: first.id,
        question: first.question,
        options: first.options.map(option => ({ label: option.label, ...(option.description === undefined ? {} : { description: option.description }) })),
        multiSelect: first.multiSelect,
        allowCustom: first.allowCustom,
      }

      return drawn
    }
    // The ask lands just after the message that names it: the next read is what finds it.
    if (attempt + 1 < attempts) yield* Effect.yieldNow
  }

  return null
})

/** Answers the ask the person picked: the labels they chose and their own words; neither skips it, both empty does. */
const answer: TuiChoiceCard['answer'] = options =>
  Effect.asVoid(
    options.connection.invoke(questionsAnswer, {
      id: options.id,
      ...(options.selected.length === 0 ? {} : { selected: [...options.selected] }),
      ...(options.custom === '' ? {} : { custom: options.custom }),
    }),
  )

const choices: TuiChoiceCard = { ask, answer }

/** The `./tui/questions` module `notrecode.tui` declares: the TUI loads it the first time a card has something to draw. */
const questionsFeature: TuiFeatureSpec = {
  id: 'questions',
  choices,
}

export default questionsFeature
