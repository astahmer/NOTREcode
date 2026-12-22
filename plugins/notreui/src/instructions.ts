import { instructionsResolve } from '@notrecode/instructions/contracts'
import { contribute } from '@notrecode/kernel/contribution'
import { ContentHash } from '@notrecode/kernel/hash'
import { Effect } from 'effect'
import { Catalog } from './ui/registry.ts'

const { names: catalogNames } = Catalog

/**
 * The one paragraph every thread's instructions carry while NOTREui is on: when a hidden `<!--notreui` comment helps and when
 * plain text is better, where the full language lives (the `notreui` skill) and how to validate a program first
 * (`notreui.check`). Short on purpose; the syntax and the catalog details stay in the skill.
 */
export const instructionsText = (options: { readonly advises: boolean } = { advises: false }): string =>
  [
    '## NOTREui cards',
    '',
    'Your replies can draw interactive cards: put a NOTREui program in a hidden HTML comment that starts with `<!--notreui` on its own line and ends with `-->` on its own line, at the end of the reply. The page hides the comment and draws the card where it stands; never put the program in a code fence. Write no `-->` inside the program (in a string, `--\\>` reads as `-->`).',
    'Use one when the answer is structured data (tables, metrics, charts) or when a dashboard summarises state better than prose. A card shows; it does not ask: to have the person choose, confirm or fill something in, call `questions.ask` and wait for the answer. A button or a suggestion chip can send its label back as a follow-up.',
    'Do not use one for ordinary explanations, code, short answers, or anything the person must copy as text; never ask for passwords or secrets in a card.',
    'Read the `notreui` skill for the language and the catalog before writing your first card, and validate a program with the `notreui.check` tool before sending it: it lists unknown components, every line left out and values that would draw wrong (`problems`).',
    ...(options.advises
      ? ['When a card helps but you hesitate between components, `notreui.suggest` names some from one sentence describing the data. Not for every card.']
      : []),
    'Cards follow the app theme, so use no hex colour or `theme`: a tone (`success`, `danger`…) marks a status, and `graph-1` … `graph-6` tell categories apart. Give the same thing the same `graph-N` in every card of the thread.',
    `Components: ${catalogNames().join(', ')}.`,
  ].join('\n')

/** Adds the paragraph to every resolution, as a global document of its own. */
export const notreuiInstructions = (options: { readonly advises: boolean }) => {
  const content = instructionsText(options)
  const document = {
    path: 'notrecode:notreui',
    scope: 'global' as const,
    content,
    reason: { _tag: 'GlobalRoot' as const, root: 'notreui' },
    hash: ContentHash.short(content),
  }
  return contribute(instructionsResolve).finalize({
    name: 'notreui-paragraph',
    map: output => Effect.succeed({ ...output, documents: [...output.documents, document] }),
  })
}
