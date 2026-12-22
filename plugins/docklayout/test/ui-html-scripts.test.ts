import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'

/**
 * A plugin's `ui/` folder is served from its own route, so every `<script>` in its HTML is a sibling `.js` file the route
 * also serves. An inline `<script>` would need a hash or nonce in that route's policy; none is issued, so it would be
 * refused exactly as the page CSP refused the old `srcdoc` frames. No plugin ships such a page today (the last ones
 * became Effect UI islands, 0146676781dc), but `ui-host` still serves `.html` there: the scan runs over the real tree and
 * a fixture page proves it still flags an inline script and a `src` that names no file.
 */
const roots = ['plugins', 'packages'] as const

const inlineScript = /<script\b([^>]*)>/giu

const srcOf = (attributes: string): string | undefined =>
  /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/iu
    .exec(attributes)
    ?.slice(1)
    .find(value => value !== undefined)

/** Every page under a plugin's `ui/` folder in `root` that breaks the rule, as `file: what is wrong` lines. */
const guardFindings = Effect.fn('plugin ui/ HTML guard')(function* (root: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const files: Array<string> = []
  for (const directory of roots) {
    const found = yield* fs.glob(['**/ui/**/*.html', '!**/node_modules', '!**/dist'], { root: path.join(root, directory) })
    files.push(...found.map(file => path.join(directory, file)))
  }

  const found = yield* Effect.forEach(files, file =>
    Effect.gen(function* () {
      const html = yield* fs.readFileString(path.join(root, file))
      const tags = Array.from(html.matchAll(inlineScript))
      const inline = tags.filter(match => srcOf(match[1] ?? '') === undefined).map(() => file)
      const scripts = yield* Effect.forEach(
        tags.flatMap(match => {
          const src = srcOf(match[1] ?? '')
          return src === undefined ? [] : [src]
        }),
        src =>
          fs
            .exists(path.join(root, path.dirname(file), src))
            .pipe(Effect.map(exists => (exists ? [] : [`${file}: <script src="${src}"> is not a file beside it`]))),
      )

      return [...inline.map(entry => `${entry}: inline <script> (move it to a served .js file)`), ...scripts.flat()]
    }),
  )

  return found.flat()
})

describe('plugin ui/ HTML', () => {
  it.layer(NodeServices.layer)(it => {
    it.effect('ships no inline <script>, and every script src is a file the plugin folder holds', () =>
      Effect.gen(function* () {
        const path = yield* Path.Path
        const root = path.resolve(yield* path.fromFileUrl(new URL('../../..', import.meta.url)))
        assert.deepStrictEqual(yield* guardFindings(root), [])
      }),
    )

    it.effect('flags an inline <script> and a script src that names no file', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-ui-html-' })
        const files = {
          'plugins/sample/package.json': JSON.stringify({ name: '@fixture/sample', private: true, type: 'module' }),
          'plugins/sample/ui/good.html': '<script src="./good.js"></script>\n',
          'plugins/sample/ui/good.js': 'export const good = 1\n',
          'plugins/sample/ui/page.html': '<script>inline()</script>\n<script src="./missing.js"></script>\n',
        }
        for (const [file, content] of Object.entries(files)) {
          yield* fs.makeDirectory(path.dirname(path.join(root, file)), { recursive: true })
          yield* fs.writeFileString(path.join(root, file), content)
        }
        yield* fs.makeDirectory(path.join(root, 'packages'), { recursive: true })

        assert.deepStrictEqual(yield* guardFindings(root), [
          'plugins/sample/ui/page.html: inline <script> (move it to a served .js file)',
          'plugins/sample/ui/page.html: <script src="./missing.js"> is not a file beside it',
        ])
      }).pipe(Effect.scoped),
    )
  })
})
