import type { InlineConfig } from 'vite'
import type { SceneIndexEntry } from '@notrecode/web-testing/scenes/discovery'
import { StylesheetSources } from '../src/vite-config.ts'

/**
 * The scene viewer's own Vite config (`plans/sandbox.md` §4.5): the app's YumCSS extractor — the viewer draws the real
 * island, so it needs the same atomic stylesheet, tokens and globals — and nothing else. Not `apps/web/src/vite-config.ts`:
 * a sandbox setting must not reach the production build, and that file never reads this one.
 */

/**
 * The index the page holds: declarations only, no component, so the viewer never loads a plugin's UI it does not show.
 *
 * The rows are built in this module — `const built = [ … ]` — never an exported array literal. A literal this module
 * yields is not a plain one: the build turns an exported array into `array()`/`_export_sfc()` helper calls whose inner
 * literals are only built once the helper runs, so every reader sees rows without their contents.
 */
const sceneIndexModule = (index: ReadonlyArray<SceneIndexEntry>): string => [`export default ${JSON.stringify(index)};`, ''].join('\n')

/** Discovery as an import names it: through the test kit's re-export or the package itself. */
const sceneDiscovery = new Set(['@notrecode/web-testing/scenes/discovery', '@notrecode/ui-scenes/discovery'])

/**
 * Discovery walks the repository on Node (`plugins/<id>/ui/scenes.ts` by path): in a browser build that walk, its
 * `import(source)` and the `node:` modules behind it are dead weight a page must never take. The viewer is handed the
 * index as data instead, so a browser build resolves the tooling to an empty module and drops the whole walk.
 */
const browserSceneTooling = {
  name: 'notrecode-scene-tooling-browser',
  enforce: 'pre' as const,
  resolveId: (id: string) =>
    (sceneDiscovery.has(id) || id.endsWith('packages/ui-scenes/src/discovery.ts')) && !id.startsWith('\0') ? '\0notrecode-scene-tooling' : null,
  load: (id: string) =>
    id === '\0notrecode-scene-tooling'
      ? // The one member the page reads; discovery's own table of ids stays with the tooling.
        'export const SceneIndex = { ids: (entries) => entries.flatMap((entry) => entry.scenes.scenes.map((scene) => scene.id)).sort() }\n'
      : null,
}

/**
 * The viewer is a page rebuilt on every `pnpm run sandbox`, so its build gets its own cache directory: a cache keyed by a
 * module's content is right for a long-lived app, and wrong for a page whose transform depends on the scene index that
 * only the tool that builds it changes.
 */
export const sandboxViteConfig = (options: {
  readonly root: string
  readonly index: ReadonlyArray<SceneIndexEntry>
  readonly cacheDir: string
}): InlineConfig => ({
  root: `${options.root}/apps/web/sandbox`,
  cacheDir: options.cacheDir,
  configFile: false,
  logLevel: 'warn',
  plugins: [
    browserSceneTooling,
    {
      name: 'notrecode-scene-index',
      resolveId: id => (id === 'notrecode:scene-index' ? `\0${id}` : null),
      load: id => (id === '\0notrecode:scene-index' ? sceneIndexModule(options.index) : null),
    },
    StylesheetSources.extractor(),
  ],
  build: {
    // Every caller serves the result from memory. A folder rewritten in the checkout changes under the tests that list it.
    write: false,
    cssCodeSplit: false,
    target: 'esnext',
    // The viewer runs in a current browser, next to the app it shows: it needs no modulepreload polyfill, and no second
    // copy of the tooling, whose discovery only a Node script runs (`browserSceneTooling`).
    modulePreload: { polyfill: false },
  },
})
