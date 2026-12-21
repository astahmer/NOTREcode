// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { SceneKernel } from '@notrecode/web-testing/scenes/kernel'
import { KernelClient } from '../src/web/kernel-client.ts'
import { makePluginContributions } from '../src/web/shell/plugin-contributions.ts'
import { shellRegistry } from './fixtures/shell-root.ts'

/**
 * The drafts plugin contributes no panel kind of its own (owner decision 2026-12-07): its CRDT is the thread composer's
 * (and annotations', members' and spaces'), so the shell registers no view for it even with the plugin on. Before this,
 * the shell registered a `draft` kind whose tabs were the standalone Shared drafts panel.
 */

/** A `plugins.list` row for the drafts plugin, enabled: the generation the shell reads first. */
const draftsPlugin = {
  id: 'drafts',
  name: 'Drafts',
  description: '',
  kind: 'hot',
  status: 'enabled',
  version: '0.0.0',
  source: 'installation/drafts.plugin.ts',
  exposes: [],
  calls: [],
  permissions: [],
  missing: [],
  placement: 'local',
  configurable: true,
  area: null,
  tags: [],
  icon: null,
  screenshots: 0,
  core: false,
  hosts: [],
  onboarding: 0,
  diagnostics: [],
}

describe('web: the plugin contributions, with the drafts plugin on', () => {
  it.effect('the drafts plugin adds no panel kind, so nothing offers a standalone Shared drafts view', () =>
    Effect.gen(function* () {
      const scene = yield* SceneKernel.make({
        scene: 'drafts-enabled',
        fixtures: [
          { operation: 'plugins.list', reply: { ok: true, output: [draftsPlugin] } },
          { operation: 'ui.contributions', reply: { ok: true, output: [] } },
        ],
      })
      const registry = shellRegistry()
      const contributed = yield* makePluginContributions(registry)({ plugins: [{ id: 'drafts', version: '0.0.0' }] }).pipe(
        Effect.provideService(KernelClient, KernelClient.of(scene.client)),
      )
      assert.deepStrictEqual(contributed.enabled, ['drafts'], 'the page read the drafts plugin as on')
      assert.deepStrictEqual(
        registry
          .kinds()
          .filter(kind => kind.plugin === 'drafts')
          .map(kind => kind.id),
        [],
        'the drafts plugin owns no panel kind: its co-editing is the thread composer, not a view of its own',
      )
    }).pipe(Effect.scoped),
  )
})
