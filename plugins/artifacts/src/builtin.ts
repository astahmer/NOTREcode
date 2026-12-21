import { Host } from '@notrecode/host'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Secrets } from '@notrecode/runtime-contracts/secrets'
import { PluginControl, RuntimeConfig } from '@notrecode/runtime-contracts/services'
import { Effect, Path } from 'effect'
import { loadNodeHttpOptions, nodeDns } from './node.ts'
import { ArtifactsOptions as ArtifactsConfig } from './options.ts'

/**
 * Content-addressed artifacts and message attachments (`artifacts.*`). On by default: attaching an image or a file is
 * part of a first chat, and the plugin spends nothing on its own (one migration and an expiry sweep at start). Bytes go
 * under `<home>/artifacts` unless `store: 'sqlite'` or `store: 'r2'` (whose credentials are `secret:` references resolved
 * by the runtime's Secrets); relative attachment paths resolve against the project.
 */
export const artifactsBuiltin = {
  id: 'artifacts',
  description: 'Files and images as content-addressed artifacts: message attachments, tool screenshots, size limits and retention.',
  enabledByDefault: true,
  // Imported with the config Schema only; the plugin module loads when the entry is enabled.
  config: ArtifactsConfig,
  manifest: {
    tags: ['storage'] as const,
    area: 'data' as const,
    name: 'Artifacts',
    requires: { plugins: ['threads'] },
    capabilities: { operations: ['artifacts.*'], permissions: ['fs', 'net'] as const },
  },
  load: async (config: ArtifactsConfig) => {
    const [{ artifactsPlugin }, { operations }] = await Promise.all([import('./plugin.ts'), import('./contracts.ts')])
    // A Node host can dial the address the guard approved (`node:http` with a guarded resolver); a host without one
    // keeps the guard-then-fetch order of the platform client.
    const layerNodeHttpOptions = await loadNodeHttpOptions()
    return [
      definePlugin({
        id: 'artifacts',
        version: '0.1.0',
        operations,
        setup: Effect.gen(function* () {
          const control = yield* PluginControl
          const path = yield* Path.Path
          const active = yield* control.active
          const secrets = yield* Secrets
          return yield* artifactsPlugin({
            ...config,
            root: path.join(control.home, 'artifacts'),
            baseDir: control.project ?? undefined,
            // `tools.exposed` belongs to the mcp built-in; marking without it would target an operation this generation lacks.
            expose: active.builtin.includes('mcp'),
            // Only the installation's own identity reads `path` sources anywhere; token, relay and MCP callers are remote.
            localParticipant: (yield* RuntimeConfig).participant,
            platform: (yield* Host).platform,
            dns: nodeDns,
            // The guarded download dials the address `nodeDns` resolved for the guard, never a second answer.
            pinnedHttp: lookup => layerNodeHttpOptions({ lookup }),
            // `store: 'r2'` keeps its credentials as references; they resolve here, server-side, never in config.
            resolveSecret: ref => secrets.resolve(ref),
          }).setup
        }),
      }),
    ]
  },
}
