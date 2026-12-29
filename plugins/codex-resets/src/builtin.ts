import { Schema } from 'effect'

const config = Schema.Struct({
  savedResets: Schema.optionalKey(Schema.Boolean).annotate({
    description: 'Show the saved resets of local Codex accounts and let a person use them, by hand or with the switch on each account. Off by default.',
  }),
  pollMinutes: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(30))).annotate({
    description: 'Minutes between tracker requests, at least 30. Defaults to 30.',
  }),
  windowHours: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))).annotate({
    description: 'Hours before an announced regular reset when opted-in accounts may use their remaining plan. Defaults to 12.',
  }),
})

export const codexResetsBuiltin = {
  id: 'codex-resets',
  description: 'Check unofficial Codex reset announcements at https://codex-resets.com/ without sending account details.',
  enabledByDefault: false,
  personSettings: ['enabled', 'windowHours', 'savedResets'],
  config,
  manifest: { capabilities: { operations: ['codexResets.*'] }, area: 'models' as const, tags: ['integrations'] as const },
  notificationKinds: async () => (await import('./notice.ts')).kinds,
  load: async (options: typeof config.Type) => {
    const { codexResetsPlugin } = await import('./plugin.ts')
    return [codexResetsPlugin(options.pollMinutes ?? 30, options.windowHours ?? 12, options.savedResets === true)]
  },
}
