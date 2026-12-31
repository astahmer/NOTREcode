// @vitest-environment happy-dom
import { HtmlPlay, HtmlScene } from '@effect/ui/html/testing'
import { Locator, Story, TestHost } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { KernelClient } from '@notrecode/web-plugin/client'
import { pageLayout } from '@notrecode/web-plugin/page-sources'
import { Effect, Schema } from 'effect'
import { SceneKernel } from '@notrecode/ui-scenes/kernel'
import { CopyShare, type Exported, ExportSetup, ImportSetup, Portable, PortableMessage, PortableNoDeps, Preview } from '../src/ui/portable.ts'

/**
 * Settings › Export and import as scenes: Export asks for exactly the ticked parts, then offers the file and the share
 * string; an import is previewed part by part, an unticked part is left out of the apply, and nothing is written before
 * the person clicks Apply.
 */

const byId = (id: string) => Locator.attr('id', id)

const exported: Exported = {
  json: '{"format":"notrecode.config"}',
  share: 'notre1.abc',
  bytes: 812,
  settings: 3,
  secrets: ['CLI_TOKEN'],
  redacted: [],
  skipped: [{ section: 'packs', reason: 'plugin-manager is off here.' }],
  machinePaths: [],
}

const preview: Preview = {
  applied: false,
  changes: [{ key: 'server.port', scope: 'installation', action: 'set', from: 3000, to: 8080 }],
  sections: [
    { section: 'layouts', item: 'Review', action: 'set', hint: null },
    { section: 'skills', item: 'checklist', action: 'set', hint: null },
    { section: 'compositions', item: 'active composition', action: 'propose', hint: 'stored as a proposal' },
  ],
  unknownPlugins: [{ id: 'acme', hint: 'acme is not installed here: install it.' }],
  pendingGrants: [],
  missingSecrets: ['CLI_TOKEN'],
  hint: 'Nothing was written. 4 changes would apply: re-run with apply and confirm (`notre config import <file> --apply --yes`).',
}

describe('Export and import on Effect UI', () => {
  it.effect('scene: export asks for the ticked parts and offers the file, the share string and what was left out', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PortableNoDeps, {})
      s.expect(byId('portable-download'))
        .toBeAbsent()
        .click(byId('portable-part-packs'))
        .click(byId('portable-export-run'))
        .expectExact(ExportSetup.make({ parts: ['plugins', 'layouts', 'skills', 'compositions'] }))
        .resolve(ExportSetup, PortableMessage.Exported({ exported }))
        .expect(byId('portable-download'))
        .toHaveAttribute('download', 'notrecode-setup.json')
        .expect(byId('portable-export-summary'))
        .toHaveText('3 settings, 812 B · secrets as references only: CLI_TOKEN')
        .expect(Locator.attr('data-portable-skipped', 'packs'))
        .toHaveText('Left out packs: plugin-manager is off here.')
        .click(byId('portable-copy'))
        .expectExact(CopyShare.make({ text: 'notre1.abc' }))
        .resolve(CopyShare, PortableMessage.Copied({ ok: true }))
        .expect(byId('portable-copy'))
        .toHaveText('Copied')
    }),
  )

  it.effect('scene: an import previews every part, an unticked section is left out, and only Apply writes', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PortableNoDeps, {})
      s.type(byId('portable-import-text'), 'notre1.abc')
        .click(byId('portable-preview-run'))
        .expectExact(ImportSetup.make({ text: 'notre1.abc', apply: false, sections: null }))
        .resolve(ImportSetup, PortableMessage.Previewed({ preview }))
        .expect(byId('portable-preview-settings'))
        .toHaveText('server.port [installation] 3000 → 8080')
        .expect(byId('portable-preview-notes'))
        .toHaveText('acme is not installed here: install it.Provide NOTRECODE_SECRET_CLI_TOKEN: the import names secret:CLI_TOKEN.')
        .expect(byId('portable-apply'))
        .toHaveText('Apply 4 changes')
        .expect(byId('portable-import-hint'))
        .toHaveText('Nothing was written. 4 changes would apply.')
        .expect(Locator.attr('data-portable-section', 'skills'))
        .toBeChecked()
        .click(Locator.attr('data-portable-section', 'skills'))
        .expect(byId('portable-apply'))
        .toHaveText('Apply 3 changes')
        .expect(byId('portable-import-hint'))
        .toHaveText('Nothing was written. 3 changes would apply.')
        .click(byId('portable-apply'))
        .expectExact(ImportSetup.make({ text: 'notre1.abc', apply: true, sections: ['layouts', 'compositions'] }))
        .resolve(ImportSetup, PortableMessage.Previewed({ preview: { ...preview, applied: true, hint: 'Wrote 2 changes.' } }))
        .expect(byId('portable-apply'))
        .toBeAbsent()
        .expect(byId('portable-import-hint'))
        .toHaveText('Wrote 2 changes.')
    }),
  )

  it.effect('a reset shows the old value and pending grants point to Permissions without the CLI hint', () =>
    Effect.gen(function* () {
      const reset = yield* Schema.decodeUnknownEffect(Preview)({
        ...preview,
        changes: [{ key: 'demo.enabled', scope: 'project', action: 'unset', from: false, to: null }],
        pendingGrants: [{ id: 'demo', permissions: ['read', 'write'], hint: 'notre plugins enable demo --grant read --grant write' }],
        unknownPlugins: [],
        missingSecrets: [],
      })
      const s = yield* HtmlScene.make(PortableNoDeps, {})
      s.type(byId('portable-import-text'), 'notre1.abc')
        .click(byId('portable-preview-run'))
        .resolve(ImportSetup, PortableMessage.Previewed({ preview: reset }))
        .expect(byId('portable-preview-settings'))
        .toHaveText('demo.enabled [project] false → Not set')
        .expect(byId('portable-preview-notes'))
        .toHaveText('Review read, write in Plugins → demo → Permissions. Importing does not grant access.')
    }),
  )

  it.effect('scene: a dropped file is read and previewed at once, its name kept for the drop zone', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(PortableNoDeps, {})
      s.send(PortableMessage.FileRead({ name: 'notrecode-setup.json', text: '{"format":"notrecode.config"}' })).expectExact(
        ImportSetup.make({ text: '{"format":"notrecode.config"}', apply: false, sections: null }),
      )
      assert.deepInclude(s.model, { fileName: 'notrecode-setup.json', busy: 'preview' })
      s.resolve(ImportSetup, PortableMessage.Previewed({ preview }))
      assert.strictEqual(s.model.preview?.hint, preview.hint)
    }),
  )

  it.effect('export saves the arrangement on screen before config.export reads this device’s stored layout', () =>
    Effect.gen(function* () {
      const calls: Array<string> = []
      const answer: Schema.Json = {
        document: { format: 'notrecode.config', settings: [], secrets: [] },
        share: null,
        bytes: 40,
        redacted: [],
        skipped: [],
        machinePaths: [],
      }
      const kernel = yield* SceneKernel.make({ scene: 'portable-export', fixtures: [{ operation: 'config.export', reply: { ok: true, output: answer } }] })
      const client: typeof kernel.client = {
        ...kernel.client,
        invokeById: (operation, input) => {
          calls.push(`${operation} ${JSON.stringify(input)}`)
          return kernel.client.invokeById(operation, input)
        },
      }
      // The shell's save of its live layout, answering the device it saved under: a layout saved only after a change, or one
      // still waiting for its save delay, is not what config.export reads unless the island asks for this save first.
      pageLayout.provide(
        Effect.sync(() => {
          calls.push('layout saved')
          return 'web-laptop'
        }),
      )
      const play = yield* HtmlPlay.make(Portable, {}).pipe(Effect.provide(TestHost.layer()), Effect.provideService(KernelClient, KernelClient.of(client)))
      yield* play.click(byId('portable-export-run'))
      yield* play.expect(byId('portable-download')).toHaveAttribute('download', 'notrecode-setup.json')
      assert.deepStrictEqual(calls, [
        'layout saved',
        'config.export {"includePlugins":true,"sections":["layouts","skills","packs","compositions"],"device":"web-laptop"}',
      ])
      pageLayout.provide(Effect.succeed(''))
    }),
  )
})
