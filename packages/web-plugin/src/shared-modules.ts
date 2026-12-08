/**
 * The modules the page lends a prebuilt plugin island (`UiSource.Island` with a `path`): a view written against the
 * page's own `effect`, `@effect/ui`, `@maocode/web-plugin` and `@maocode/design` must run on the same instances, or its
 * `KernelClient`, `IslandParams` and Schema classes would not be the page's. `@maocode/web/island-build` leaves these
 * imports out of the island and reads them from the page at load time; the page's table of them is generated from this
 * one (`tooling/plugin-islands`, `apps/web/src/web/plugin-web-api.gen.ts` and `lent-members.gen.ts`).
 *
 * A lent module keeps every export it lends in the page's first load, so a module is lent whole (`'module'`) only when
 * that costs nothing; otherwise by named export, and a costly namespace by member: the `effect` barrel doubled the vendor
 * chunk (131 kB → 286 kB gzip) and `Stream` alone is 13.6 kB, measured 2026-12-08, while `Effect`, `Option` and `Schema`
 * cost nothing (the Module API already hands them over). `@maocode/design/css` is never lent: the island build folds every
`css()` call into class names, and lending it would put the runtime `css()` back in the page. Each entry grows with what a
view needs and its measured cost;
 * `@maocode/web/island-build` refuses an island that uses anything else.
 */
const lent = {
  effect: {
    Duration: ['millis', 'seconds'],
    Effect: 'all',
    Option: 'all',
    Queue: ['offerUnsafe'],
    Redacted: 'all',
    Schema: 'all',
    Stream: ['callback', 'catch', 'catchCause', 'changes', 'debounce', 'empty', 'filter', 'make', 'map', 'mapEffect', 'merge', 'runForEach', 'unwrap'],
  },
  '@effect/ui': 'module',
  '@effect/ui/html': 'module',
  '@effect/ui-kit': { Dialog: 'all' },
  'effect/encoding': { Base64: 'all' },
  // A view's own contracts define its operations and read the page's contract helpers.
  '@maocode/kernel': { defineOperation: 'all' },
  '@maocode/runtime-contracts/page-commands': { PageCommands: 'all' },
  '@maocode/runtime-contracts/redacted-string': { RedactedString: 'all' },
  // The thread list's own reads and helpers, for a view that redraws the list (a layout plugin's channels).
  '@maocode/threads/contracts': { threadsWatch: 'all' },
  '@maocode/threads/facts': { ThreadCounts: 'all', threadsCounts: 'all' },
  '@maocode/threads/list-url': { ListUrl: 'all', ThreadFilter: 'all' },
  '@maocode/threads/project-picker': { ProjectPicker: 'all' },
  '@maocode/threads/projects': { byPlacement: 'all', projectsList: 'all', projectsMove: 'all' },
  '@maocode/threads/thread-list-helpers': { ThreadRow: 'all' },
  // The island's own services (`IslandParams`, `KernelClient`) and the page's shared parts (panel, buttons, icons, fields).
  '@maocode/web-plugin': 'module',
  '@maocode/web-plugin/button-classes': 'module',
  '@maocode/web-plugin/client': 'module',
  '@maocode/web-plugin/count-badge': { CountBadge: 'all' },
  '@maocode/web-plugin/design': { classes: 'all', phoneTargets: 'all', truncate: 'all' },
  '@maocode/web-plugin/dialog-chrome': { closeButton: 'all', dialogClasses: 'all' },
  '@maocode/web-plugin/errors': 'module',
  '@maocode/web-plugin/icons': 'module',
  '@maocode/web-plugin/page-sources': { pageTurns: 'all' },
  '@maocode/web-plugin/panel': 'module',
  '@maocode/web-plugin/select-field': 'module',
  '@maocode/web-plugin/switch': { switchControl: 'all' },
  '@maocode/web-plugin/viewer': { viewer: 'all' },
} as const satisfies Readonly<Record<string, 'module' | Readonly<Record<string, 'all' | ReadonlyArray<string>>>>>

/** What the page lends of one module: all of it, its named exports (each whole or by member), or nothing. */
type Lent = 'module' | ReadonlyMap<string, 'all' | ReadonlyArray<string>>

const lentBySpecifier = new Map<string, Lent>(
  Object.entries(lent).map(([specifier, lends]) => [
    specifier,
    lends === 'module' ? 'module' : new Map<string, 'all' | ReadonlyArray<string>>(Object.entries(lends)),
  ]),
)

/**
 * The global the page's loaders sit on while a prebuilt island loads: `load(specifier)` answers the page's namespace.
 * The server's plugin files read the host's modules the same way (`globalThis.__maocodePluginApi`).
 */
const lentGlobal = '__maocodeWebApi'

/** What `globalThis.__maocodeWebApi` holds: the page's namespace of one lent module, loaded on first use. */
interface LentModulesApi {
  readonly load: (specifier: string) => Promise<object>
}

declare global {
  // oxlint-disable-next-line no-var -- the global a prebuilt island reads by name; no module may own it
  var __maocodeWebApi: LentModulesApi | undefined
}

/**
 * Installs the page's lent modules once: `loaders` is the page's generated table. A specifier outside it is refused
 * naming the list, so an island built against a newer `@maocode/web-plugin` says what to update.
 */
const lendModules = (loaders: Readonly<Record<string, () => Promise<object>>>): void => {
  globalThis.__maocodeWebApi ??= {
    load: specifier => {
      const load = Object.hasOwn(loaders, specifier) ? loaders[specifier] : undefined
      return load === undefined
        ? Promise.reject(
            new Error(
              `this page does not lend ${specifier} to plugin islands (see @maocode/web-plugin/shared-modules); update the web app or rebuild the island against it`,
            ),
          )
        : load()
    },
  }
}

/** What the page lends prebuilt plugin islands, and how it lends it. */
export const LentModules = {
  /** Every lent specifier and what of it is lent, as declared. */
  table: lent,
  /** What the page lends of `specifier`, or `undefined` when it lends nothing of it (an island bundles it). */
  of: (specifier: string): Lent | undefined => lentBySpecifier.get(specifier),
  isLent: (specifier: string): boolean => lentBySpecifier.has(specifier),
  global: lentGlobal,
  lend: lendModules,
}
