import { CodeIntelSettings } from './contracts.ts'

/** The `code-intel` built-in entry, as data: it reads the project's files, so a boot without a project leaves it off. */
export const codeIntelBuiltin = {
  id: 'code-intel',
  description:
    'Formatting on write and language-server problems on file edits; symbols, go to definition, references, hover and outline at any commit.',
  enabledByDefault: true,
  // Every server surface that serves a project turns it on (`ServerStarts`): it reads the project's tree.
  startsOnServer: 'with-project' as const,
  config: CodeIntelSettings,
  manifest: { area: 'advanced' as const, tags: ['agents'] as const, requires: { plugins: ['tools'] }, capabilities: { operations: ['code.*'] } },
  load: async (config: CodeIntelSettings) => {
    const { codeIntelEntryPlugin } = await import('./entry-plugin.ts')
    return [codeIntelEntryPlugin(config)]
  },
}
