import { SessionsSettings } from './contracts.ts'

/**
 * The `sessions` built-in entry, as data: the searchable archive of Claude Code, Codex, opencode, pi and DSH sessions plus
 * notrecode threads. Other tools' directories are read only once the user enables their source (the onboarding step).
 */
export const sessionsBuiltin = {
  id: 'sessions',
  description: 'Search your Claude Code, Codex, opencode, pi and DSH sessions and notrecode threads, kept on this machine.',
  enabledByDefault: false,
  config: SessionsSettings,
  manifest: {
    area: 'data' as const,
    tags: ['storage'] as const,
    name: 'Session archive',
    capabilities: { operations: ['sessions.*'], permissions: ['fs' as const] },
    onboarding: [
      {
        id: 'session-sources',
        title: 'Choose which agent sessions to search',
        hint: "Enable a source to index that tool's local session files (read only, never sent anywhere), then index them.",
        check: { operation: 'sessions.sources', path: 'enabledExternal' },
        action: {
          operation: 'sessions.enable',
          input: { source: '{{source}}', enabled: true },
          label: 'Enable source',
          prompts: [{ key: 'source', label: 'Source', default: 'claude', choices: ['claude', 'codex', 'opencode', 'pi'] }],
        },
        command: 'notre sessions enable claude && notre sessions index',
        optional: true,
        // Reading another tool's session files is the user's call, never an unattended default.
        unattended: 'leave' as const,
      },
      {
        id: 'import-recent',
        title: 'Import your most recent sessions',
        hint: 'Index the enabled sources and import the three most recent sessions as notrecode threads, to pick up where you left off.',
        check: { operation: 'sessions.sources', path: 'importedExternal' },
        action: { operation: 'sessions.importRecent', input: { limit: 3 }, label: 'Import 3 sessions' },
        command: 'notre sessions index && notre sessions import <id>',
        optional: true,
        unattended: 'leave' as const,
      },
    ],
  },
  load: async (config: SessionsSettings) => {
    const { dshLivePlugin, sessionsPlugin, settingsImportPlugin } = await import('./index.ts')
    return [sessionsPlugin(config), settingsImportPlugin({}), dshLivePlugin(config)]
  },
}
