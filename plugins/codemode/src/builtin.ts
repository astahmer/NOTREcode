import { CodemodeSettings } from './contracts.ts'

/**
 * The `codemode` built-in entry, as data: code mode (`codemode.run`, `codemode.api`) and its tool modes for the agent loop.
 * On by default: Claude Code turns of Claude Opus 5.6 get one code tool unless `cliTurns` is `off`, which gives the list back; the own agent loop keeps
 * `toolMode` `tools`, and the sandbox is loaded on the first program. `toolMode` and `cliTurns` may be set per thread; the
 * decorators read them through `config.resolve`.
 */
export const codemodeBuiltin = {
  id: 'codemode',
  description: 'Code mode: an agent writes one TypeScript program that calls its tools through their typed API.',
  enabledByDefault: true,
  config: CodemodeSettings,
  threadSettings: ['toolMode', 'cliTurns'],
  manifest: {
    area: 'advanced' as const,
    tags: ['agents', 'experimental'] as const,
    requires: { plugins: ['models'] },
    capabilities: { operations: ['codemode.*'] },
  },
  load: async (config: CodemodeSettings) => {
    const [{ codemodeEntryPlugin }, { codemodeToolModePlugin }, { resolveSetting }, { ToolMode }] = await Promise.all([
      import('./entry-plugin.ts'),
      import('./plugin.ts'),
      import('@notrecode/runtime-contracts/config-resolve'),
      import('./contracts.ts'),
    ])
    return [
      codemodeEntryPlugin(config),
      codemodeToolModePlugin(config, {
        threadMode: thread => resolveSetting({ key: 'codemode.toolMode', threadId: thread, schema: ToolMode, threadOnly: true }),
      }),
    ]
  },
}
