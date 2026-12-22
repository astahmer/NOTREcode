/**
 * What a served build says about its code, so a page built from an older one can tell how far behind it is
 * (`web/build-skew.ts`): each view a table loads (`plugin-islands.gen.ts` for the plugins'), by its own chunk, and the
 * shell: every other chunk, the entry's and the
 * ones only views share alike. A shared chunk is a module two views may both hold: swapping one view onto a new copy of
 * it while the other keeps the old one would run two copies of one module side by side, so a change there is a shell
 * change, and the page asks for a reload instead of swapping.
 * Vite names every chunk by its content hash, and a chunk's name changes with the names of the chunks it imports, so a
 * set of file names is a content hash of the code behind it. The view tables keep a fixed name (`views/<name>.js`): a
 * view that changed renames its own chunk and rewrites its table, never the entry that imports the table, so the shell's
 * set stays the same and the page can swap that view without reloading. Content hashes only: two builds of one tree
 * write the same manifest.
 *
 * Vite's own HMR draws the same boundary (a module that accepts its update stops the walk to the root); Linear and Figma
 * ship a new client the same way, swapping what they can and asking for a reload when the core changed.
 */

/** The fields of a Rolldown output chunk the manifest reads. */
export interface ManifestChunk {
  readonly fileName: string
  readonly isEntry: boolean
}

/** One view table chunk and what it maps each key to: the chunk file its `import()` names. */
export interface ViewTable {
  /** `plugin`: the key prefix in the manifest. */
  readonly kind: 'plugin'
  readonly fileName: string
  readonly views: ReadonlyArray<{ readonly key: string; readonly fileName: string }>
}

interface ViewManifest {
  /** Changes when anything in this manifest changes: what the page's `notrecode-build` meta names. */
  readonly build: string
  readonly shell: string
  /** The one atomic stylesheet; a view swap brings the new one in when it changed. */
  readonly stylesheet: string | null
  /** `plugin:<module>` → that view's own chunk, whose content-hashed name moves when it changes. */
  readonly views: Readonly<Record<string, string>>
}

/** Where the manifest is served, beside the tables, under a name that never changes. */
const path = 'views/manifest.json'

/** The table chunks' fixed directory: everything else is content-addressed under `assets/`. */
const tableDirectory = 'views'

/**
 * Every view a table chunk's code loads, by key: `health: () => import("../assets/health-component-Ab12Cd34.js")`, a
 * quoted key for a plugin module, and the import wrapped in Vite's preload helper (`__vitePreload(() => import(...))`,
 * renamed by the minifier). Paths are relative to the table chunk; the answer is each chunk's file name.
 */
const tableViewsOf = (options: { readonly code: string; readonly fileName: string }): ReadonlyArray<{ readonly key: string; readonly fileName: string }> => {
  const directory = options.fileName.split('/').slice(0, -1)
  const entries =
    /(?:'([^']+)'|"([^"]+)"|([A-Za-z_$][\w$]*))\s*:\s*(?:async\s*)?\(\)\s*=>\s*(?:[A-Za-z_$][\w$]*\(\s*(?:async\s*)?\(\)\s*=>\s*)?import\(\s*["'`]([^"'`]+)["'`]\s*\)/gu
  return [...options.code.matchAll(entries)].map(match => {
    const key = match[1] ?? match[2] ?? match[3] ?? ''
    const parts = [...directory]
    for (const segment of (match[4] ?? '').split('/')) {
      if (segment === '.' || segment === '') continue
      if (segment === '..') parts.pop()
      else parts.push(segment)
    }
    return { key, fileName: parts.join('/') }
  })
}

/** A digest the manifest and the stylesheet name share: the first 48 bits of SHA-256, base64url. */
const contentHash = async (text: string): Promise<string> => {
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))
  return btoa(String.fromCodePoint(...digest.subarray(0, 6)))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
}

/** The manifest of one build. `hash` digests a string; the build passes SHA-256. */
const of = async (options: {
  readonly chunks: ReadonlyArray<ManifestChunk>
  readonly tables: ReadonlyArray<ViewTable>
  readonly stylesheet: string | null
  readonly hash: (text: string) => Promise<string>
}): Promise<ViewManifest> => {
  if (!options.chunks.some(chunk => chunk.isEntry)) throw new Error('the build has no entry chunk, so it has no shell to describe')
  const viewFiles = new Set(options.tables.flatMap(table => table.views.map(view => view.fileName)))
  const notShell = new Set([...options.tables.map(table => table.fileName), ...viewFiles])
  // A view's chunk is named by its content and by the names of the chunks it imports, so its own name says it changed.
  const views = new Map<string, string>()
  for (const table of options.tables) for (const view of table.views) views.set(`${table.kind}:${view.key}`, await options.hash(view.fileName))
  const shell = await options.hash(
    options.chunks
      .map(chunk => chunk.fileName)
      .filter(fileName => !notShell.has(fileName))
      .toSorted()
      .join('\n'),
  )
  const sorted = Object.fromEntries([...views].toSorted(([a], [b]) => a.localeCompare(b)))
  const build = await options.hash(JSON.stringify({ shell, stylesheet: options.stylesheet, views: sorted }))
  return { build, shell, stylesheet: options.stylesheet, views: sorted }
}

/** The served build's description, read and written at build time and by the proofs. */
export class ViewManifests {
  static readonly path = path
  static readonly tableDirectory = tableDirectory
  static readonly tableViewsOf = tableViewsOf
  static readonly contentHash = contentHash
  static readonly of = of
}
