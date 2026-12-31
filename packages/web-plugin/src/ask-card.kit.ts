import { askCard, askChoice } from './ask-card.ts'
import { type KitEntry, kitLayout } from './kit.ts'

export const askCardKit: KitEntry = {
  id: 'ask-card',
  title: 'Ask card',
  group: 'Feedback',
  source: "import { askCard, askChoice, AskNumbers } from '@notrecode/web-plugin/ask-card'",
  covers: ['@notrecode/web-plugin/ask-card'],
  description:
    'One question on the composer: the amber edge, the question whole, one row per choice that a press or its number answers, and the quiet ways past it. It has no text field: the composer under it takes typed answers.',
  keywords: ['question', 'answer', 'choice', 'waiting', 'composer', 'needs you'],
  usage: 'h.div.class(askCard.card).children(h.div.class(askCard.head).children(…), h.div.class(askCard.choices).children(askChoice(h, choice)))',
  examples: [
    {
      id: 'choices',
      label: 'A question with a recommended choice',
      states: ['default'],
      code: "askChoice(h, { index: 0, label: 'Reuse the exporter', hint: [], recommended: true, pressed: false, disabled: false, behind: false }).on('click', answered)",
      render: (h, act) =>
        h.div.class(kitLayout.stack).children(
          h.div.class(askCard.card).children(
            h.div
              .class(askCard.head)
              .children(
                h.span.class(askCard.mark).attr('aria-hidden', 'true'),
                h.p.class(askCard.question).children('Which exporter should the new report use?'),
              ),
            h.div
              .class(askCard.choices)
              .attr('role', 'group')
              .attr('aria-label', 'Choices')
              .children(
                askChoice(h, { index: 0, label: 'Reuse the exporter', hint: [], recommended: true, pressed: false, disabled: false, behind: false }).on(
                  'click',
                  act('Chose Reuse the exporter'),
                ),
                askChoice(h, {
                  index: 1,
                  label: 'Write a new one',
                  hint: ['Two files more to keep'],
                  recommended: false,
                  pressed: false,
                  disabled: false,
                  behind: false,
                }).on('click', act('Chose Write a new one')),
              ),
            h.div.class(askCard.foot).children(h.button.attr('type', 'button').class(askCard.quiet).on('click', act('Pressed Skip')).children('Skip')),
          ),
        ),
    },
  ],
}
