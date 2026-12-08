// @vitest-environment happy-dom
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { KitCatalogs } from '../src/catalog.ts'

/**
 * The kit's coverage check: every shared component has an example. A shared component is a `@effect/ui-kit` component
 * some view imports, or a package export of the shared UI packages that is not listed below as something else (a
 * service, a helper, a renderer the page drives). A new export therefore fails here until it either declares a
 * `<component>.kit.ts` entry or says here why it draws nothing of its own.
 */

const notComponents = new Map<string, string>(
  Object.entries({
    '@maocode/web-plugin': 'the island contract (IslandParams, IslandEvents)',
    '@maocode/web-plugin/island-params': 'param decoding',
    '@maocode/web-plugin/shared-modules': 'what the page lends prebuilt islands, as data',
    '@maocode/web-plugin/url': 'link parameters',
    '@maocode/web-plugin/url-state': 'URL state',
    '@maocode/web-plugin/address-changes': 'address bar events',
    '@maocode/web-plugin/client': 'the kernel connection',
    '@maocode/web-plugin/module': 'module loading',
    '@maocode/web-plugin/errors': 'error wording',
    '@maocode/web-plugin/plugin-needs': 'setup data',
    '@maocode/web-plugin/chunk-load': 'chunk loading',
    '@maocode/web-plugin/dialog': 'the page dialog service; the shell draws it as the Alert dialog entry',
    '@maocode/web-plugin/ask-person': 'asks through the page dialog',
    '@maocode/web-plugin/page-panels': 'a service',
    '@maocode/web-plugin/focused-thread': 'a service',
    '@maocode/web-plugin/page-focus': 'a DOM attribute name',
    '@maocode/web-plugin/page-address': 'the origin a copied link names',
    '@maocode/web-plugin/clipboard': 'copying',
    '@maocode/web-plugin/theme-scene-resolution': 'a backdrop canvas size calculation; the theme scene draws',
    '@maocode/web-plugin/quote-marks': 'quote parsing',
    '@maocode/web-plugin/shell-channel': 'a page channel',
    '@maocode/web-plugin/toast': 'a sink; the thread list draws the toast',
    '@maocode/web-plugin/viewer': 'remote viewing',
    '@maocode/web-plugin/host-call': 'host calls',
    '@maocode/web-plugin/slot-items': 'slot data',
    '@maocode/web-plugin/menu-items': 'menu data',
    '@maocode/web-plugin/path-openers': 'opener data',
    '@maocode/web-plugin/code-block-actions': 'action data',
    '@maocode/web-plugin/query-answers': 'query cache',
    '@maocode/web-plugin/status-item': 'the renderer of declared status items; they draw as the Header chip entry',
    '@maocode/web-plugin/folder-picker': 'a request bus',
    '@maocode/web-plugin/composer': "the page's composer, lent to plugins",
    '@maocode/web-plugin/page-sources': 'page services',
    '@maocode/web-plugin/reach-edge': 'scroll prefetch',
    '@maocode/web-plugin/theme-decoration': 'theme pictures',
    '@maocode/web-plugin/theme-scene': 'theme pictures',
    '@maocode/web-plugin/theme-scene-worker': 'theme pictures',
    '@maocode/web-plugin/highlight': 'a tokenizer; drawn by the Markdown entry',
    '@maocode/web-plugin/inline-refs': 'reference parsing; drawn by the Markdown entry',
    '@maocode/web-plugin/operation-form': "a placeholder the page fills with an operation's form",
    '@maocode/web-plugin/settings-form': "a placeholder the page fills with a plugin's settings",
    '@maocode/web-plugin/kit': 'this kit',
    '@maocode/web-plugin/kit-entries': 'this kit',
    '@maocode/docklayout': 'the layout plugin',
    '@maocode/docklayout/tree': 'layout data',
    '@maocode/docklayout/contracts': 'operations',
    '@maocode/docklayout/plugin': 'the layout plugin',
    '@maocode/docklayout/sources': 'panel sources',
    '@maocode/docklayout/ui/body': 'the panel registry',
    '@maocode/docklayout/serve-ui': 'serving',
    '@maocode/docklayout/actions': 'page commands',
    '@maocode/docklayout/markdown': 'layout as text',
    '@maocode/docklayout/order': 'ordering',
    '@maocode/docklayout/ui/model': "the dock's model",
    '@maocode/docklayout/ui/update': "the dock's update",
    // Measured 2026-12-06 (`node apps/web/src/bundle-size.ts`): any lazy chunk loading the dock's view, statically or
    // through import(), makes Rolldown fold the thread view's chunk into the entry (71 kB → 111 kB gz). The page itself
    // is the dock's live example until that is solved (plans/31-deferred.md).
    '@maocode/docklayout/ui/view': 'the page draws it around every panel',
  }),
)

const Manifest = Schema.fromJsonString(Schema.Struct({ name: Schema.String, exports: Schema.Record(Schema.String, Schema.Json) }))

const exportsOf = (manifest: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const parsed = yield* fs.readFileString(manifest).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Manifest)))
    return Object.keys(parsed.exports).map(key => (key === '.' ? parsed.name : `${parsed.name}/${key.slice(2)}`))
  })

const kitImport = /import\s+\{([^}]*)\}\s+from\s+'@effect\/ui-kit'/gu
const componentName = /^[A-Z][A-Za-z]*$/u
const notComponentName = /(?:Events|Parts|Element|Props|Item)$/u

/** Every `@effect/ui-kit` component a view of this repository imports. */
const usedKitComponents = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = path.resolve(import.meta.dirname, '../../..')
  const used = new Set<string>()
  for (const area of ['apps', 'packages', 'plugins']) {
    for (const directory of yield* fs.readDirectory(path.join(root, area))) {
      const source = path.join(root, area, directory, 'src')
      if (!(yield* fs.exists(source))) continue
      for (const file of yield* fs.readDirectory(source, { recursive: true })) {
        if (!file.endsWith('.ts') || file.endsWith('.kit.ts')) continue
        const text = yield* fs.readFileString(path.join(source, file))
        for (const match of text.matchAll(kitImport))
          for (const part of (match[1] ?? '').split(',')) {
            const name = part.trim()
            if (componentName.test(name) && !notComponentName.test(name)) used.add(name)
          }
      }
    }
  }
  return [...used].sort()
})

describe('kit coverage', () => {
  it.effect('every shared component has a kit entry with at least one example', () =>
    Effect.gen(function* () {
      const path = yield* Path.Path
      const root = path.resolve(import.meta.dirname, '../../..')
      const loaded = yield* KitCatalogs.load()
      assert.deepStrictEqual(
        loaded.filter(source => source.failure !== undefined).map(source => `${source.source}: ${source.failure}`),
        [],
      )
      const entries = loaded.flatMap(source => source.entries)
      const covered = new Set(entries.filter(entry => entry.examples.length > 0).flatMap(entry => entry.covers))
      const shared = [
        ...(yield* usedKitComponents).map(name => `@effect/ui-kit#${name}`),
        ...(yield* exportsOf(path.join(root, 'packages/web-plugin/package.json'))),
        ...(yield* exportsOf(path.join(root, 'packages/docklayout/package.json'))),
      ].filter(specifier => !notComponents.has(specifier))
      assert.deepStrictEqual(
        shared.filter(specifier => !covered.has(specifier)),
        [],
        'add a <component>.kit.ts entry covering each, or list it in notComponents with the reason it draws nothing',
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('entry and example ids are unique and every example has code to copy', () =>
    Effect.gen(function* () {
      const entries = (yield* KitCatalogs.load()).flatMap(source => source.entries)
      const ids = entries.map(entry => entry.id)
      assert.deepStrictEqual(
        ids.filter((id, index) => ids.indexOf(id) !== index),
        [],
      )
      for (const entry of entries) {
        const examples = entry.examples.map(example => example.id)
        assert.deepStrictEqual(
          examples.filter((id, index) => examples.indexOf(id) !== index),
          [],
          entry.id,
        )
        for (const example of entry.examples) assert.notStrictEqual(example.code.trim(), '', `${entry.id}/${example.id}`)
      }
    }),
  )
})
