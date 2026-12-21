import { instructionsResolve } from '@notrecode/instructions/contracts'
import { contribute } from '@notrecode/kernel/contribution'
import { ContentHash } from '@notrecode/kernel/hash'
import { Effect } from 'effect'
import { Catalog } from './ui/registry.ts'

const { names: catalogNames } = Catalog

/**
 * The one paragraph every thread's instructions carry while BetterUI is on: when a hidden `<!--betterui` comment helps and when
 * plain text is better, where the full language lives (the `betterui` skill) and how to validate a program first
 * (`betterui.check`). Short on purpose; the syntax and the catalog details stay in the skill.
 */
export const instructionsText = (): string =>
  [
    '## BetterUI cards',
    '',
    'Your replies can draw interactive cards: put a BetterUI program in a hidden HTML comment that starts with `<!--betterui` on its own line and ends with `-->` on its own line, at the end of the reply. The page hides the comment and draws the card where it stands; never put the program in a code fence. Write no `-->` inside the program (in a string, `--\\>` reads as `-->`).',
    'Use one when the answer is structured data (tables, metrics, charts), when you ask the person to choose between options or fill a small form, or when a dashboard summarises state better than prose. A button can send its label back as the next message, so a choice card replaces "reply with 1, 2 or 3".',
    'Do not use one for ordinary explanations, code, short answers, or anything the person must copy as text; never ask for passwords or secrets in a card.',
    'Read the `betterui` skill for the language and the catalog before writing your first card, and validate a program with the `betterui.check` tool before sending it: it lists unknown components and every line left out.',
    `Components: ${catalogNames().join(', ')}.`,
  ].join('\n')

/** Adds the paragraph to every resolution, as a global document of its own. */
export const betteruiInstructions = () => {
  const content = instructionsText()
  const document = {
    path: 'notrecode:betterui',
    scope: 'global' as const,
    content,
    reason: { _tag: 'GlobalRoot' as const, root: 'betterui' },
    hash: ContentHash.short(content),
  }
  return contribute(instructionsResolve).finalize({
    name: 'betterui-paragraph',
    map: output => Effect.succeed({ ...output, documents: [...output.documents, document] }),
  })
}
