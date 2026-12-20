import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { Effect } from 'effect'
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
          // The composer's `@` lists the agents the Agents panel shows (`available` not false: a CLI agent whose CLI this
          // machine lacks is left out of both), minus the ones turned off there; each row wears its agent's glyph.
          {
            _tag: 'MentionSource',
            plugin: 'agent-loop',
            id: 'agent-loop.agents',
            kind: 'agent',
            title: 'Agents',
            icon: 'bot',
            iconField: 'glyph',
            rank: 40,
            operation: 'agents.list',
            input: {},
            target: 'id',
            // The Agents panel's row: its name, its @handle beside it, then its description.
            label: ['{name}', '{id}'],
            handle: ['@{id}'],
            detail: ['{description}'],
            search: ['{id} {name} {description}'],
            skip: [
              { field: 'enabled', equals: false },
              { field: 'available', equals: false },
            ],
            chip: {
              read: { operation: 'agents.list', input: {}, match: 'id' },
              label: ['{name}', '{id}'],
              prefix: '@',
              card: ['{description}', '{model}'],
              tone: 'tone',
              glyph: 'glyph',
            },
          },
          {
            _tag: 'ComposerCommand',
            plugin: 'agent-loop',
            id: 'agent-loop.plan',
            slash: 'plan',
            title: 'Plan mode',
            description: 'Enter or leave plan mode',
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
