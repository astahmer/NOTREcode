import { LentModules } from '@maocode/web-plugin/shared-modules'
import { Effect, Schema } from 'effect'
import { build, type Plugin } from 'vite'
import { yumcssExtractVite } from 'yumcss/vite'
import { css } from './web/design/css.ts'

/**
 * Builds a plugin's Effect UI islands into its `ui/` folder, for a plugin the page does not bundle (one installed, or kept
 * in its own repository): `ui/<name>.js` is the island module (`UiSource.Island` `path`) and `ui/<name>.css` its atoms
 * (`style`). The view is the same file a bundled plugin ships under `src/ui/`: what the page lends
 * (`@maocode/web-plugin/shared-modules`) stays out of the build and is read from the page when the island loads, so the
 * island runs on the page's own `KernelClient`, `IslandParams` and Schema instances. Everything else it imports (its
 * contracts, a library such as three.js) is bundled into the one file, since a module imported from `data:` can import
 * no sibling chunk.
 *
 * `watch: true` rebuilds on every save; under `plugins.imports: 'closure'` a rebuilt `ui/` file is a new plugin
 * version, so the open panel loads it (docs/guide/hot-reload.md).
 */

const entryPrefix = '\0maocode-island:'

/** An island did not build: Vite's own message names the file and line. */
class IslandBuildFailed extends Schema.TaggedError<IslandBuildFailed>()('IslandBuildFailed', {
  island: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

/** One island: the view module (default-exporting an `IslandModule`) and the name of its files under `ui/`. */
export interface IslandEntry {
  readonly entry: string
  readonly name: string
}

/** The bindings of one rendered import clause, as a destructuring pattern: `{ a, b as c }` → `{ a, b: c }`. */
const pattern = (named: string) =>
  `{${named
    .split(',')
    .map(binding => binding.trim())
    .filter(binding => binding !== '')
    .map(binding => binding.replace(/^(\S+)\s+as\s+(\S+)$/u, '$1: $2'))
    .join(', ')}}`

const load = (specifier: string) => `(await globalThis.${LentModules.global}.load(${specifier}))`

/**
 * Turns the bundle's imports of lent modules into reads from the page. The bundler renders every import clause in one of
 * these shapes, so the rewrite is exact on its output: named, namespace, default (alone or with named) and bare.
 */
const rewriteLentImports = (code: string): string =>
  code
    .replace(/\bimport\s*\*\s*as\s+([\w$]+)\s*from\s*(["'][^"']+["'])\s*;?/gu, (all, name: string, specifier: string) =>
      LentModules.isLent(specifier.slice(1, -1)) ? `const ${name} = ${load(specifier)};` : all,
    )
    .replace(/\bimport\s*([\w$]+)\s*,\s*\{([^}]*)\}\s*from\s*(["'][^"']+["'])\s*;?/gu, (all, name: string, named: string, specifier: string) =>
      LentModules.isLent(specifier.slice(1, -1))
        ? `const { default: ${name}, ...${name}$named } = ${load(specifier)}; const ${pattern(named)} = { ...${name}$named };`
        : all,
    )
    .replace(/\bimport\s*\{([^}]*)\}\s*from\s*(["'][^"']+["'])\s*;?/gu, (all, named: string, specifier: string) =>
      LentModules.isLent(specifier.slice(1, -1)) ? `const ${pattern(named)} = ${load(specifier)};` : all,
    )
    .replace(/\bimport\s+([\w$]+)\s+from\s*(["'][^"']+["'])\s*;?/gu, (all, name: string, specifier: string) =>
      LentModules.isLent(specifier.slice(1, -1)) ? `const ${name} = ${load(specifier)}.default;` : all,
    )
    .replace(/\bimport\s*(["'][^"']+["'])\s*;?/gu, (all, specifier: string) => (LentModules.isLent(specifier.slice(1, -1)) ? `${load(specifier)};` : all))
    .replace(/\bimport\s*\(\s*(["'][^"']+["'])\s*\)/gu, (all, specifier: string) =>
      LentModules.isLent(specifier.slice(1, -1)) ? `globalThis.${LentModules.global}.load(${specifier})` : all,
    )

/** An atom rule: a class selector, alone or inside an at-rule (`@media (…){.x{…}}`). */
const atomRule = /^(?:@(?:media|supports|container)[^{]*\{)?\./u

/**
 * Keeps the island's own atoms. The extractor also emits the preset's globals (tokens on `:root` per theme and scheme,
 * element defaults, keyframes), which the page already has: added again after the page's sheet they would win the
 * cascade and could undo a theme the page switched to.
 */
const islandAtoms = (stylesheet: string): string =>
  stylesheet
    .split('\n')
    .filter(line => atomRule.test(line))
    .join('\n')

/** Packages whose second copy would split the page's runtime: an island never bundles them, it uses what the page lends. */
const pageOwned = /^(?:effect|@effect\/ui)(?:\/|$)/u

/**
 * What one source file imports that the page does not lend: a module of the page's runtime it does not lend at all
 * (`effect/Schema`), a name it lends by name only (`Context` from `effect`), or a member of a namespace it lends by member
 * (`Stream.zip`). Read from the view's source, where `Stream.map` is still spelled out.
 */
const unlent = (code: string): ReadonlyArray<string> =>
  [...code.matchAll(/\bimport\s+(?!type\b)([^;]*?)\s*from\s*["']([^"']+)["']/gu)].flatMap(match => {
    const clause = match[1] ?? ''
    const specifier = match[2] ?? ''
    const lends = LentModules.of(specifier)
    if (lends === undefined) return pageOwned.test(specifier) ? [specifier] : []
    if (lends === 'module') return []
    const named = /\{([^}]*)\}/u.exec(clause)?.[1] ?? ''
    // A namespace or default import of a module lent by name takes all of it.
    if (/^\s*(?:\*|[\w$]+\s*(?:,|$))/u.test(clause)) return [`${specifier} (whole)`]
    return (
      named
        .split(',')
        .map(binding => binding.trim())
        // A type import is erased: it reads nothing from the page.
        .filter(binding => binding !== '' && !/^type\s/u.test(binding))
        .flatMap(binding => {
          const [name = '', local = name] = binding.split(/\s+as\s+/u)
          const members = lends.get(name)
          if (members === undefined) return [`${name} from ${specifier}`]
          if (members === 'all') return []
          const used = [...code.matchAll(new RegExp(`(?<![\\w$.])${local.replace('$', '\\$')}\\.([A-Za-z_$][\\w$]*)`, 'gu'))].map(use => use[1] ?? '')
          return [...new Set(used)].filter(member => !members.includes(member)).map(member => `${name}.${member} from ${specifier}`)
        })
    )
  })

/** Keeps the lent modules out of the bundle, then reads them from the page in the rendered island. */
const lendFromPage = (): Plugin => ({
  name: 'maocode-island-lend',
  enforce: 'pre',
  resolveId: source => (LentModules.isLent(source) ? { id: source, external: true } : null),
  transform(code, id) {
    if (id.includes('/node_modules/')) return null
    const refused = unlent(code)
    if (refused.length > 0)
      this.error(
        `${id} imports ${refused.join(', ')}, which the page does not lend to plugin islands: use what LentModules in @maocode/web-plugin/shared-modules lists, or add it there with its measured page cost`,
      )
    return null
  },
  renderChunk: code => ({ code: rewriteLentImports(code), map: null }),
})

/** After Vite's CSS plugin emitted the stylesheet: only the island's atoms stay in it (`islandAtoms`). */
const atomsOnly = (): Plugin => ({
  name: 'maocode-island-atoms',
  enforce: 'post',
  // yumcss writes the atoms into the sheet in its own `order: 'post'` hook; listed after it, this one runs once they are in.
  generateBundle: {
    order: 'post',
    handler: (_options, bundle) => {
      for (const output of Object.values(bundle)) {
        if (output.type !== 'asset' || !output.fileName.endsWith('.css')) continue
        const text = typeof output.source === 'string' ? output.source : new TextDecoder().decode(output.source)
        output.source = `${islandAtoms(text)}\n`
      }
    },
  },
})

/** The island's entry: its view, and the atomic stylesheet of every `css()` call the build reached. */
const islandEntry = (island: IslandEntry & { readonly file: string }): Plugin => ({
  name: 'maocode-island-entry',
  enforce: 'pre',
  resolveId: source => (source === `${entryPrefix}${island.name}` ? source : null),
  load: id => (id === `${entryPrefix}${island.name}` ? `import 'yumcss:css'\nexport { default } from ${JSON.stringify(island.file)}\n` : null),
})

/** Builds one island; `watch` keeps rebuilding it until the scope closes. */
const buildIsland = (options: { readonly root: string; readonly outDir: string; readonly island: IslandEntry; readonly watch: boolean }) =>
  Effect.gen(function* () {
    const file = `${options.root}/${options.island.entry}`
    const config = {
      root: options.root,
      configFile: false as const,
      logLevel: 'warn' as const,
      mode: 'production',
      plugins: [
        lendFromPage(),
        islandEntry({ ...options.island, file }),
        // The island's own atoms: scanned from the plugin's sources, emitted as the stylesheet beside the module.
        yumcssExtractVite(css, { root: options.root, include: [/\/src\//] }),
        atomsOnly(),
      ],
      build: {
        outDir: options.outDir,
        emptyOutDir: false,
        cssCodeSplit: false,
        copyPublicDir: false,
        watch: options.watch ? {} : null,
        rolldownOptions: {
          input: { [options.island.name]: `${entryPrefix}${options.island.name}` },
          preserveEntrySignatures: 'strict' as const,
          output: {
            format: 'es' as const,
            entryFileNames: '[name].js',
            assetFileNames: `${options.island.name}[extname]`,
            codeSplitting: false,
          },
        },
      },
    }
    const result = yield* Effect.tryPromise({
      try: () => build(config),
      catch: cause =>
        new IslandBuildFailed({
          island: options.island.name,
          message: `the island ${options.island.name} (${options.island.entry}) did not build: ${cause instanceof Error ? cause.message : String(cause)}`,
          hint: 'Fix the file and line the message names, then build again; the plugin keeps serving its last good ui/ build.',
        }),
    })
    if (options.watch && 'close' in result) yield* Effect.addFinalizer(() => Effect.promise(() => result.close()))
    return { js: `${options.outDir}/${options.island.name}.js`, css: `${options.outDir}/${options.island.name}.css` }
  }).pipe(Effect.withSpan('island build', { attributes: { island: options.island.name, watch: options.watch } }))

/**
 * Builds every island of a plugin into `<root>/ui/`. `watch: true` keeps rebuilding them on save until the scope closes.
 */
export const buildIslands = Effect.fn('islands build')(function* (options: {
  readonly root: string
  readonly islands: ReadonlyArray<IslandEntry>
  readonly outDir?: string | undefined
  readonly watch?: boolean | undefined
}) {
  const outDir = options.outDir ?? `${options.root}/ui`
  return yield* Effect.forEach(options.islands, island => buildIsland({ root: options.root, outDir, island, watch: options.watch === true }), {
    concurrency: 1,
  })
})

/** The build's pure steps, for tests and for a plugin's own build script. */
export const IslandBuild = { rewriteLentImports, unlent, islandAtoms }
