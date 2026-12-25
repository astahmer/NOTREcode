import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { buildTimeout, productionBuild } from './production-build.ts'
import { measureBuild, webBudgets } from '../src/bundle-size.ts'

/**
 * The shell root's children that load with their own chunk on first draw (`Component.lazy`), not with the page: the
 * Settings panels and each thread tab's timeline, composer and header controls.
 */
const lazyComponents = [
  'settings-form',
  'timeline-component',
  'composer-component',
  'run-control-component',
  'thread-context',
  'turn-rail-component',
  'message-list-component',
  'page-dialog-view',
  'column-handle-component',
  'message-queue',
  'image-gallery-component',
]

describe('web bundle budget', () => {
  it.effect(
    'the page loads under its gzip budgets, without the lazy components, the pairing page or the relay client',
    () =>
      Effect.gen(function* () {
        const measured = yield* productionBuild.pipe(Effect.flatMap(measureBuild))
        const initialModules = measured.chunks.filter(chunk => chunk.initial).flatMap(chunk => chunk.modules.map(module => module.id))
        for (const component of lazyComponents) {
          assert.isTrue(
            measured.chunks.some(chunk => !chunk.initial && chunk.fileName.includes(`/${component}-`)),
            `${component} has no lazy chunk: draw it through Component.lazy, never a static import`,
          )
          assert.notInclude(initialModules.join('\n'), `/views/${component}.ts`, `${component} is loaded with the page`)
        }
        // The first-run card and the host's missing-step notice belong to the shell.first-run island, never the page.
        assert.deepStrictEqual(
          initialModules.filter(id => /\/plugins\/plugin-manager\/src\/ui\/(onboarding|first-run|setup-notice)\.ts$/u.test(id)),
          [],
          'the first-run card loads with its island, not with the page',
        )
        assert.deepStrictEqual(
          initialModules.filter(id => /\/relay\/src\/(client|web\/pairing|web\/pair-page)\.ts$/u.test(id)),
          [],
          'the pairing page and the relay client load only when used',
        )
        // WebMCP: the page pays only the feature check; the bridge and the MCP-B polyfill (with its MCP SDK) are lazy. The
        // shell actions the palette and WebMCP share (`shell-actions.ts`) are a chunk fetched after boot.
        assert.deepStrictEqual(
          initialModules.filter(
            id =>
              /\/web\/(page-agent-host|page-actions|shell-actions)\.ts$/u.test(id) ||
              /\/plugins\/webmcp\/src\/(bridge|web\/page-agent|web\/pairing-strip)\.ts$/u.test(id) ||
              /\/node_modules\/(@mcp-b|@modelcontextprotocol|zod)\//u.test(id),
          ),
          [],
          'the WebMCP bridge and its polyfill load only in a browser that uses them',
        )
        // WB7 cuts (plans/17): the palette's form and render code, the Settings and board contracts, and the shared-draft
        // editor with Yjs load on first open, not with the page.
        assert.deepStrictEqual(
          initialModules.filter(
            id =>
              /\/(views\/palette-tools-body|plugins\/drafts\/src\/ui\/draft-sync)\.ts$/u.test(id) ||
              /\/(packages\/runtime-contracts\/src\/(render|schema-fields)|plugins\/(plugin-manager|config|backlog|drafts)\/src\/contracts)\.ts$/u.test(id) ||
              /\/node_modules\/(yjs|lib0)\//u.test(id),
          ),
          [],
          'code loaded on first open is in the first load',
        )
        // The whiteboard's Excalidraw editor and the React it needs are one chunk its Mount fetches on the first board opened.
        assert.deepStrictEqual(
          initialModules.filter(
            id => /\/node_modules\/(?:\.pnpm\/[^/]+\/node_modules\/)?(@excalidraw\/|react\/|react-dom\/)/u.test(id) || id.includes('/plugins/whiteboard/'),
          ),
          [],
          'the whiteboard editor loads only when a board opens',
        )
        // The Foldkit plugin UI host is gone (AGENTS.md, "Pre-release"): no chunk holds a Foldkit module.
        const foldkitModule = /\/node_modules\/(?:\.pnpm\/[^/]+\/node_modules\/)?(?:@foldkit\/[^/]+|foldkit[^/]*)\//u
        assert.deepStrictEqual(
          measured.chunks.flatMap(chunk => chunk.modules.filter(module => foldkitModule.test(module.id)).map(module => `${chunk.fileName}: ${module.id}`)),
          [],
          'a Foldkit module is in the build',
        )
        // The triggers contract (`wake.me`, `triggers.list`) is Settings › Triggers' own: eager, it was 1 707 B gz of the entry.
        assert.deepStrictEqual(
          initialModules.filter(id => id.endsWith('/plugins/triggers/src/contracts.ts')),
          [],
          'the triggers contract loads with its view, not with the page',
        )
        // The page asks one members operation (`threads.access`), which `thread-access.ts` holds; the rest came along with it
        // as 28 kB before compression.
        assert.deepStrictEqual(
          initialModules.filter(id => id.endsWith('/plugins/members/src/contracts.ts')),
          [],
          'the members contract loads with the page: import what the page starts with from thread-access.ts',
        )
        // The dev-only sync inspector is not a build artifact: `import.meta.env.DEV` is a literal false in a build, so
        // neither its entry nor its chunk ships.
        assert.deepStrictEqual(
          measured.chunks
            .filter(chunk => chunk.modules.some(module => module.id.endsWith('/web/views/sync-inspector.ts')) || chunk.fileName.includes('sync-inspector'))
            .map(chunk => chunk.fileName),
          [],
          'the dev-only sync inspector ships in no chunk of a build',
        )
        // The plugins' table (`web/plugin-islands.gen.ts`, one `import()` per plugin UI module) is lazy: the page keeps
        // every contribution's id, label, icon and place, and the specifiers arrive with the first plugin island opened
        // (`shell/plugin-contributions.ts`).
        assert.deepStrictEqual(
          initialModules.filter(id => id.endsWith('/web/plugin-islands.gen.ts')),
          [],
          'the plugin island specifier table loads with the page: keep it behind a dynamic import()',
        )
        // Settings' dialog frame and the ui-kit Dialog behind it (its modal, transition and top-layer machinery, ~8 kB gz)
        // draw on the first open, never with the page: the frame is a child of its own and its chunk loads then. The
        // sections stay the shell's content, handed over as the frame's `sections` slot.
        assert.deepStrictEqual(
          initialModules.filter(
            id =>
              id.endsWith('/web/shell/settings-dialog.ts') ||
              /\/node_modules\/(?:\.pnpm\/[^/]+\/node_modules\/)?@effect\/ui-kit\/dist\/(?:Dialog|internal\/modal)\.js$/u.test(id),
          ),
          [],
          'the Settings dialog frame loads with the first open, not with the page',
        )
        assert.isTrue(
          measured.chunks.some(chunk => chunk.isDynamicEntry && chunk.fileName.includes('/settings-dialog-')),
          'the Settings dialog frame must be a dynamic entry of its own',
        )
        // Rich markdown is lazy from the thread view; Pele is lazy again, only after a closed fence mounts.
        const peleModule = /\/node_modules\/pele\//u
        assert.deepStrictEqual(
          initialModules.filter(id => /\/web\/markdown-(rich|mermaid)\.ts$/u.test(id) || peleModule.test(id)),
          [],
          'rich markdown and Pele must not ride along with the page',
        )
        const peleChunks = measured.chunks.filter(chunk => chunk.modules.some(module => peleModule.test(module.id)))
        assert.isTrue(
          peleChunks.some(chunk => chunk.isDynamicEntry && chunk.modules.some(module => module.id.endsWith('/pele/dist/esm/lazy.js'))),
          'the local Pele loader must be a dynamic entry of its own, not part of rich markdown',
        )
        // The plain-HTTP path: a page that boots keeps its WebCrypto fingerprints, and only a boot failure or a missing
        // `crypto.subtle` fetches the failure screen and the pure SHA-256 fallback.
        assert.deepStrictEqual(
          initialModules.filter(id => /\/web\/boot-failure\.ts$|\/transport\/src\/sha256\.ts$/u.test(id)),
          [],
          'the boot failure screen and the pure SHA-256 fallback load only when boot fails or crypto.subtle is missing',
        )
        // The composer's `@` completion is an island of its own: the page draws its empty host and mounts the chunk, which
        // then owns the rows, the grammar and the list's keys. Its rows in the view's Model made the whole feature eager.
        assert.deepStrictEqual(
          initialModules.filter(id => /\/views\/mention-(composer|rows)\.ts$/u.test(id)),
          [],
          'the @ completion loads with the composer, not with the page',
        )
        assert.isTrue(
          measured.chunks.some(chunk => chunk.isDynamicEntry && chunk.fileName.includes('/mention-composer-')),
          'the @ completion must be a dynamic entry of its own',
        )
        // Effect UI's barrels named their router, query cache, hydration, server renderer and Markdown renderer into the
        // page (`narrowEffectUiBarrels`, vite-config.ts); none of them draws the shell.
        assert.deepStrictEqual(
          initialModules.filter(id =>
            /\/@effect\/ui\/dist\/(?:Router|Query|MessageLog|html\/HtmlHydrate|html\/HtmlServer|html\/Markdown|html\/Canvas)\.js$/u.test(id),
          ),
          [],
          'an Effect UI module the shell never runs loads with the page: import it by its own path from the lazy view that needs it',
        )
        // A plugin module is handed the whole `Schema`, from a copy of its own (`pluginModuleSchema`, vite-config.ts). Handed
        // the page's own, it kept every schema Effect has in the first load: the page's part is smaller than the whole.
        const schemaBytes = (options: { readonly initial: boolean; readonly file: string }) =>
          measured.chunks
            .filter(chunk => chunk.initial === options.initial)
            .flatMap(chunk => chunk.modules)
            .filter(module => module.id.endsWith(`/effect/dist/${options.file}`))
            .reduce((sum, module) => sum + module.renderedBytes, 0)
        const page = schemaBytes({ initial: true, file: 'Schema.js' })
        const whole = schemaBytes({ initial: false, file: 'Schema.js?plugin-module' })
        assert.isAbove(whole, 0, "a plugin module's Schema has no late file of its own")
        assert.isBelow(page, whole * 0.9, `the page loads the whole Schema namespace (${page} of ${whole} B): some code of the page hands it out`)
        const sizes = `entry ${measured.entryGzipBytes} B gz, initial ${measured.initialGzipBytes} B gz (run \`node apps/web/src/bundle-size.ts\` for the largest modules)`
        assert.isAtMost(measured.entryGzipBytes, webBudgets.entryGzipBytes, `entry chunk over its budget: ${sizes}`)
        assert.isAtMost(measured.initialGzipBytes, webBudgets.initialGzipBytes, `initial chunks over their budget: ${sizes}`)
      }),
    buildTimeout,
  )
  it.effect(
    'the built page imports no node: module, statically or in a dynamic import()',
    () =>
      Effect.gen(function* () {
        const files = yield* productionBuild
        const chunks = files.filter(file => file.kind === 'chunk')
        // A `node:` specifier is how a server graph would reach the page, statically or behind a dynamic import.
        const specifier = /(?:from\s*|import\s*\(\s*|require\s*\(\s*)["'](node:[^"']+)["']/gu
        const found = chunks.flatMap(chunk => [...chunk.text.matchAll(specifier)].map(match => `${chunk.fileName}: ${match[1]}`))
        assert.deepStrictEqual(found, [], 'the page loads a node: module: keep the server graph out of every chunk')
      }),
    buildTimeout,
  )
  it.effect(
    'the production build carries no Effect UI devtools code, flag or not',
    () =>
      Effect.gen(function* () {
        const files = yield* productionBuild
        // `@effect/ui-devtools` is a dev tool (`NOTRECODE_EFFECT_UI_DEVTOOLS=1`, vite-config.ts): its overlay, its MCP
        // client and the island branch that imports them are gone from a build, whatever the shell exports.
        const devtoolsModule = files
          .filter(file => file.kind === 'chunk')
          .flatMap(chunk => chunk.modules.map(module => module.id))
          .filter(id => /\/node_modules\/@effect\/ui-devtools\//u.test(id))
        assert.deepStrictEqual(devtoolsModule, [], 'a production build holds the devtools package: gate it on import.meta.env.DEV')
        const named = files.filter(file => file.kind === 'chunk' && /devtools/iu.test(file.fileName)).map(file => file.fileName)
        assert.deepStrictEqual(named, [], 'a production build emits a devtools chunk: keep the import behind the dev flag')
        const text = files.filter(file => file.kind === 'chunk').map(chunk => `${chunk.fileName}\n${chunk.text}`)
        const found = text.filter(chunk => chunk.includes('effect-ui-devtools') || chunk.includes('/@effect/ui-devtools'))
        assert.deepStrictEqual(
          found.map(chunk => chunk.slice(0, chunk.indexOf('\n'))),
          [],
          'a devtools server or overlay name survives in a chunk',
        )
      }),
    buildTimeout,
  )
  it.effect(
    'the first-paint path loads the Settings part chunk, never the whole settings form',
    () =>
      Effect.gen(function* () {
        const files = yield* productionBuild
        const chunks = files.filter(file => file.kind === 'chunk')
        const form = chunks.find(chunk => chunk.modules.some(module => module.id.endsWith('/plugins/config/src/ui/settings-form.ts')))
        assert.isDefined(form, 'the settings form must stay a lazy chunk of its own')
        const name = form.fileName.split('/').at(-1) ?? form.fileName
        const importers = chunks.filter(chunk => chunk.text.includes(name))
        const firstPaint = chunks.filter(
          chunk => chunk.isEntry || chunk.modules.some(module => /\/apps\/web\/src\/web\/(?:entry|shell\/page-views|shell\/children)\.ts$/u.test(module.id)),
        )
        assert.deepStrictEqual(
          importers.filter(chunk => firstPaint.includes(chunk)).map(chunk => chunk.fileName),
          [],
          'the first-paint path imports settings-form: load only @notrecode/config/web/settings-sections-part, and keep the form lazy',
        )
      }),
    buildTimeout,
  )

  it.effect(
    'the production build carries no swap-time model carry: only the notre serve --hot build has it',
    () =>
      Effect.gen(function* () {
        const files = yield* productionBuild
        const chunks = files.filter(file => file.kind === 'chunk')
        const carryModule = chunks.flatMap(chunk => chunk.modules.map(module => module.id)).filter(id => id.endsWith('/docklayout/src/ui/model-carry.ts'))
        assert.deepStrictEqual(carryModule, [], 'a production build holds the model carry: gate it on import.meta.env.NOTRECODE_HOT')
        const found = chunks.filter(chunk => chunk.text.includes('was updated and started over')).map(chunk => chunk.fileName)
        assert.deepStrictEqual(found, [], 'the model carry or its notice survives in a chunk')
      }),
    buildTimeout,
  )
})
