/**
 * The modules the page lends a prebuilt plugin island (`UiSource.Island` with a `path`): a view written against the
 * page's own `effect`, `@effect/ui`, `@notrecode/web-plugin` and `@notrecode/design` must run on the same instances, or its
 * `KernelClient`, `IslandParams` and Schema classes would not be the page's. `@notrecode/web/island-build` leaves these
 * imports out of the island and reads them from the page at load time; the page's table of them is generated from this
 * one (`tooling/plugin-islands`, `apps/web/src/web/plugin-web-api.gen.ts` and `lent-members.gen.ts`).
 *
 * A lent module keeps every export it lends in the page's first load, so a module is lent whole (`'module'`) only when
 * that costs nothing; otherwise by named export, and a costly namespace by member: the `effect` barrel doubled the vendor
 * chunk (131 kB → 286 kB gzip) and `Stream` alone is 13.6 kB, measured 2026-12-08, while `Effect` and `Option` cost
 * nothing (the Module API already hands them over) and `Schema` is lent from a copy of its own (`module-schema.ts`). `@notrecode/design/css` is never lent: the island build folds every
`css()` call into class names, and lending it would put the runtime `css()` back in the page. Each entry grows with what a
view needs and its measured cost;
 * `@notrecode/web/island-build` refuses an island that uses anything else.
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
  '@notrecode/kernel/operation': { defineOperation: 'all' },
  '@notrecode/runtime-contracts/page-commands': { PageCommands: 'all' },
  '@notrecode/runtime-contracts/redacted-string': { RedactedString: 'all' },
  // The thread list's own reads and helpers, for a view that redraws the list (a layout plugin's channels).
  '@notrecode/threads/contracts': { threadsWatch: 'all' },
  '@notrecode/threads/facts': { ThreadCounts: 'all', threadsCounts: 'all' },
  '@notrecode/threads/list-url': { ListUrl: 'all', ThreadFilter: 'all' },
  '@notrecode/threads/project-picker': { ProjectPicker: 'all' },
  '@notrecode/threads/projects': { byPlacement: 'all', projectsList: 'all', projectsMove: 'all' },
  '@notrecode/threads/thread-list-helpers': { ThreadRow: 'all' },
  // The island's own services (`IslandParams`, `KernelClient`) and the page's shared parts (panel, buttons, icons, fields).
  '@notrecode/web-plugin': 'module',
  '@notrecode/web-plugin/button-classes': 'module',
  '@notrecode/web-plugin/client': 'module',
  '@notrecode/web-plugin/count-badge': { CountBadge: 'all' },
  '@notrecode/web-plugin/design': { classes: 'all', phoneTargets: 'all', truncate: 'all' },
  '@notrecode/web-plugin/dialog-chrome': { closeButton: 'all', dialogClasses: 'all' },
  '@notrecode/web-plugin/errors': 'module',
  // A line that names a command (`notre plugins enable …`) gets its button in an installed plugin's panel too.
  '@notrecode/web-plugin/hint-actions': { HintActions: 'all' },
  '@notrecode/web-plugin/highlight': 'module',
  '@notrecode/web-plugin/highlight-tones': 'module',
  '@notrecode/web-plugin/icons': 'module',
  '@notrecode/web-plugin/page-sources': { pageTurns: 'all' },
  '@notrecode/web-plugin/panel': 'module',
  '@notrecode/web-plugin/select-field': 'module',
  // One session per page: a copy inside an island would open a second one, and two would disagree on what is saved.
  '@notrecode/web-plugin/shared-panel': 'module',
  '@notrecode/web-plugin/switch': { switchControl: 'all' },
  '@notrecode/web-plugin/viewer': { viewer: 'all' },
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
 * The server's plugin files read the host's modules the same way (`globalThis.__notrecodePluginApi`).
 */
const lentGlobal = '__notrecodeWebApi'

/** What `globalThis.__notrecodeWebApi` holds: the page's namespace of one lent module, loaded on first use. */
interface LentModulesApi {
  readonly load: (specifier: string) => Promise<object>
}

declare global {
  // oxlint-disable-next-line no-var -- the global a prebuilt island reads by name; no module may own it
  var __notrecodeWebApi: LentModulesApi | undefined
}

/**
 * Installs the page's lent modules once: `loaders` is the page's generated table. A specifier outside it is refused
 * naming the list, so an island built against a newer `@notrecode/web-plugin` says what to update.
 */
const lendModules = (loaders: Readonly<Record<string, () => Promise<object>>>): void => {
  globalThis.__notrecodeWebApi ??= {
    load: specifier => {
      const load = Object.hasOwn(loaders, specifier) ? loaders[specifier] : undefined
      return load === undefined
        ? Promise.reject(
            new Error(
              `this page does not lend ${specifier} to plugin islands (see @notrecode/web-plugin/shared-modules); update the web app or rebuild the island against it`,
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
