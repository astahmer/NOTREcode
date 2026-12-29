import { instructionsResolve } from '@notrecode/instructions/contracts'
import { contribute } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect } from 'effect'

/**
 * A plugin adds a document to `instructions.resolve` (NOTREui's cards, attached references, pinned pages); the fixtures
 * here add one each, so a case can change the words between turns and read what a session was told.
 */

/** Two plugins that each add one document, whose words a case changes between turns. */
export const contributors = (documents: Map<string, string>) =>
  ['cards', 'pins'].map(name =>
    definePlugin({
      id: `fixture-${name}`,
      version: '1.0.0',
      operations: [],
      setup: Effect.succeed([
        contribute(instructionsResolve).finalize({
          name: `fixture-${name}`,
          map: output =>
            Effect.sync(() => {
              const content = documents.get(name)
              if (content === undefined) return output
              const document = {
                path: `fixture:${name}`,
                scope: 'global' as const,
                content,
                reason: { _tag: 'Contributed' as const, plugin: name },
                hash: content,
              }
              return { ...output, documents: [...output.documents, document] }
            }),
        }),
      ]),
    }),
  )
