import { builtin, type BuiltinPlugin } from '@notrecode/runtime/builtin-kit'
import { Schema } from 'effect'

/** `plugins.builtin.config.config`: read on every export, so a change applies live. */
const ConfigPluginSettings = Schema.Struct({
  shareMaxBytes: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1_048_576 })).annotate({
      description: 'Largest export, in share-string characters, that config.export also returns as a pasteable notre1. string.',
      default: 4096,
    }),
  ),
})

/**
 * The built-in list plus the `config` entry, whose registry covers every entry in it (itself included). The plugin
 * module is imported only when the entry is enabled, so a boot that turns it off never evaluates it.
 */
export const withConfigBuiltin = (
  builtins: ReadonlyArray<BuiltinPlugin>,
  options: {
    readonly enabledByDefault?: boolean
    /**
     * The default switches the registry reports, by built-in id, when this boot's own are narrower than what a person
     * gets: a one-shot command turns on only what it needs, and that is not what `<id>.enabled` defaults to.
     */
    readonly defaults?: Readonly<Record<string, boolean>>
  } = {},
): ReadonlyArray<BuiltinPlugin> => {
  const entry: BuiltinPlugin = builtin({
    id: 'config',
    description:
      'Settings registry: config.get, config.set, config.unset, config.compare, config.search and config.schema, export and import, and named profiles (profiles.*).',
    enabledByDefault: options.enabledByDefault ?? true,
    config: ConfigPluginSettings,
    manifest: {
      tags: ['ui'],
      area: 'general',
      name: 'Settings and profiles',
      capabilities: { operations: ['config.*', 'profiles.*'] },
      onboarding: [
        {
          id: 'profile',
          title: 'Pick a profile',
          hint: 'minimal keeps the defaults; full turns on every first-party plugin that makes sense for one person; a project may carry its collaborators’ own.',
          check: { operation: 'profiles.list', path: 'chosen', anyOf: [true] },
          // The default answer is minimal, the solo set, which `profiles.use` now reaches by going back to solo (M64, D155):
          // `notre setup --yes` on a home that shares would turn sharing off unasked. Sharing already decides its set.
          settledBy: { operation: 'sharing.status', path: 'on', anyOf: [true] },
          action: {
            operation: 'profiles.use',
            input: { name: '{{profile}}' },
            label: 'Use profile',
            prompts: [{ key: 'profile', label: 'Profile', default: 'minimal', choicesFrom: { operation: 'profiles.list', path: 'profiles' } }],
          },
          command: 'notre profiles use <name>',
          optional: true,
        },
        {
          id: 'own-profile',
          title: 'Make your own profile',
          hint: 'Save what you set up as a profile with your name, in the project so collaborators can add theirs next to it.',
          check: { operation: 'profiles.list', path: 'active.source', anyOf: ['home', 'project'] },
          action: {
            operation: 'profiles.create',
            input: { name: '{{name}}', fromCurrent: true },
            label: 'Create profile',
            prompts: [{ key: 'name', label: 'Profile name (lower-case, e.g. your first name)' }],
          },
          command: 'notre profiles create <name> --from-current && notre profiles use <name>',
          optional: true,
          // Naming it is the user's call.
          unattended: 'leave',
        },
      ],
    },
    load: async () => [(await import('./plugin.ts')).configPlugin({ builtins: reported })],
  })
  const list = [...builtins, entry]
  const reported = list.map(each => ({ ...each, enabledByDefault: options.defaults?.[each.id] ?? each.enabledByDefault }))
  return list
}
