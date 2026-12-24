import { Schema } from 'effect'

const ThreadNotifyConfig = Schema.Struct({
  /** How much of a finished turn's last answer one notification quotes. Default 320 characters. */
  previewChars: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 80, maximum: 2_000 }))).annotate({
    description: 'How much of a finished turn’s last answer one turn-end notification quotes. Default 320 characters.',
    default: 320,
  }),
  questions: Schema.optionalKey(Schema.Boolean).annotate({
    description: 'Tell the creator or watcher of a thread when that thread asks a question and waits for the answer. Default true.',
    default: true,
  }),
  goals: Schema.optionalKey(Schema.Boolean).annotate({
    description: 'Tell the creator or watcher of a thread when that thread’s goal completes, blocks or pauses. Default true.',
    default: true,
  }),
})
type ThreadNotifyConfig = typeof ThreadNotifyConfig.Type

/** The `thread-notify` built-in entry, as data: a watched thread reports each finished turn back to the creating thread. */
export const threadNotifyBuiltin = {
  id: 'thread-notify',
  description: 'A thread an agent creates or asks to watch reports each finished turn back to the creating thread: status and a bounded answer.',
  enabledByDefault: true,
  config: ThreadNotifyConfig,
  manifest: {
    tags: ['agents'] as const,
    area: 'models' as const,
    requires: { plugins: ['threads', 'runs', 'agent-loop'] },
    capabilities: { operations: ['threads.subscribe', 'threads.unsubscribe'] },
  },
  // Imported lazily: a boot never evaluates the plugin until the entry is enabled.
  load: async (config: ThreadNotifyConfig) => {
    const { threadNotifyPlugin } = await import('./plugin.ts')
    return [threadNotifyPlugin(config)]
  },
}
