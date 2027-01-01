import { definePlugin } from '@notrecode/kernel/plugin'
import { Secrets } from '@notrecode/runtime-contracts/secrets'
import { Effect, Schema } from 'effect'
import { BacklogSettings } from './settings.ts'

const hasSources = Schema.is(Schema.Struct({ sources: Schema.Json }))

/**
 * The backlog (`backlog.*`): a board of items linked to threads, runs, reviews and workspaces, with claims, `b:<id>`
 * references and tracker sync. Off by default like the prompt library (its setup migrates SQLite tables); configuring a
 * tracker source enables it. Tracker tokens resolve through the runtime's `Secrets`, server-side only.
 */
export const backlogBuiltin = {
  id: 'backlog',
  description: 'Backlog and kanban: an item becomes a thread with its workspace and agent run, then a review, then done; b:<id> references and GitHub or Linear sync.',
  enabledByDefault: false,
  enabledWhen: (config: Schema.Json) => hasSources(config),
  config: BacklogSettings,
  manifest: {
    tags: ['collaboration'] as const,
    area: 'general' as const,
    name: 'Backlog',
    requires: { plugins: ['threads', 'runs'] },
    capabilities: { operations: ['backlog.*', 'outsideSync.*'], permissions: ['process', 'net'] as const },
  },
  load: async (config: BacklogSettings) => {
    const { backlogOperations, backlogPlugin } = await import('./plugin.ts')
    return [
      definePlugin({
        id: 'backlog',
        version: '0.1.0',
        operations: backlogOperations,
        setup: Effect.gen(function* () {
          const secrets = yield* Secrets
          return yield* backlogPlugin({ ...config, resolveSecret: ref => secrets.resolve(ref) }).setup
        }),
      }),
    ]
  },
}
