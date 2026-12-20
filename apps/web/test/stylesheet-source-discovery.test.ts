import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { createServer } from 'vite'
import { yumcssExtractVite } from 'yumcss/vite'
import { css } from '@notrecode/design/css'
import { StylesheetSources } from '../src/vite-config.ts'

describe('web styles: a source created while the dev server runs', () => {
  it.layer(NodeServices.layer)(it => {
    it.effect('gets its rules in the stylesheet', () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const folder = path.resolve(import.meta.dirname, '../../../packages/web-plugin/src')
        // The scan narrowed to the probe so the case reads one file, not every UI source as the page's extractor does.
        const extractor = yumcssExtractVite(css, { root: folder, include: [/\/stylesheet-discovery-probe-[^/]+\.ts$/u] })
        const server = yield* Effect.acquireRelease(
          Effect.promise(() =>
            createServer({
              root: folder,
              configFile: false,
              logLevel: 'silent',
              plugins: [extractor, StylesheetSources.discovery(extractor)],
              server: { middlewareMode: true, hmr: false, watch: null },
            }),
          ),
          server => Effect.promise(() => server.close()),
        )
        const sheet = () => extractor.load('\0yumcss:css.css') ?? ''
        assert.notInclude(sheet(), 'outline-offset:13.25px')
        const file = path.join(folder, `stylesheet-discovery-probe-${globalThis.crypto.randomUUID()}.ts`)
        yield* Effect.acquireRelease(
          fileSystem.writeFileString(file, "import { css } from '@notrecode/design/css'\n\nexport const probe = css.class({ outlineOffset: '13.25px' })\n"),
          () => fileSystem.remove(file, { force: true }).pipe(Effect.orDie),
        )
        // What Vite's watcher does when the file appears.
        yield* Effect.promise(() => server.environments.client.pluginContainer.watchChange(file, { event: 'create' }))
        assert.include(sheet(), 'outline-offset:13.25px')
      }).pipe(Effect.scoped),
    )
  })
})
