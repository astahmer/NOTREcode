import { contribute } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { Effect } from 'effect'
import { viewerGoto, viewerOpen, viewerOperations, viewerWatch } from './contracts.ts'
import { exposures } from './exposures.ts'
import { makeRegistry, type RegistryOptions } from './registry.ts'
import { viewerUi } from './ui-metadata.ts'

/**
 * The code viewer (research/code-viewer-2026-12-20.md, slice 3): the `viewer` panel kind and the three operations that
 * drive it. The panels themselves read through the workspace's `vcs.resolveSource` and `vcs.file` and code-intel's
 * `code.*` navigation, called by id from the page, so this server side only routes `viewer.open` and `viewer.goto` to
 * the panels that `viewer.watch` says are open.
 */
export const codeViewerPlugin = (options: Partial<RegistryOptions> = {}) =>
  definePlugin({
    id: 'code-viewer',
    version: '0.1.0',
    operations: viewerOperations,
    setup: Effect.gen(function* () {
      const registry = yield* makeRegistry({ openWait: options.openWait ?? '15 seconds' })

      return [
        contribute(viewerOpen).impl({ name: 'panels', strength: 'default', run: registry.open }),
        contribute(viewerGoto).impl({ name: 'panels', strength: 'default', run: registry.goto }),
        contribute(viewerWatch).impl({ name: 'panels', strength: 'default', run: registry.watch }),
        exposures,
        contributeUi({ plugin: 'code-viewer', entries: viewerUi }),
      ]
    }),
  })
