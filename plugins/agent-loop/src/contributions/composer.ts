import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { Effect } from 'effect'
import { agentsMentionSource } from '../ui-metadata.ts'
import type { ContributionDomain } from './sources.ts'

/**
 * DSH's `/plan` and `/compact` in the composer's menus, the `@` agent list and `/context`: the composer's declarative
 * additions, no implementation of its own.
 */
export const composerDomain: ContributionDomain = {
  file: 'composer.ts',
  order: 6,
  build: () =>
    Effect.succeed([
      contributeUi({
        plugin: 'agent-loop',
        part: 'commands',
        entries: [
          agentsMentionSource,
          {
            _tag: 'ComposerCommand',
            plugin: 'agent-loop',
            id: 'agent-loop.plan',
            slash: 'plan',
            title: 'Only reads',
            description: 'Turn only reads on or off',
            icon: 'plan',
            section: 'commands',
            run: { _tag: 'Operation', operation: 'agent.mode', input: { threadId: '{threadId}', mode: 'toggle' } },
            needsThread: true,
            more: true,
          },
          {
            _tag: 'ComposerCommand',
            plugin: 'agent-loop',
            id: 'agent-loop.compact',
            slash: 'compact',
            title: 'Compact',
            description: 'Compact older messages',
            icon: 'compact',
            section: 'commands',
            // Asked for by name, so it compacts now: below the threshold `context.compact` would do nothing.
            run: { _tag: 'Operation', operation: 'context.compact', input: { threadId: '{threadId}', force: true } },
            needsThread: true,
          },
          {
            _tag: 'ComposerCommand',
            plugin: 'agent-loop',
            id: 'agent-loop.context',
            slash: 'context',
            title: 'Context',
            description: 'What the next model call sends and how much of the window it fills',
            icon: 'gauge',
            section: 'commands',
            run: { _tag: 'Operation', operation: 'agent.context', input: { threadId: '{threadId}' } },
            needsThread: true,
          },
        ],
      }),
    ]),
}
