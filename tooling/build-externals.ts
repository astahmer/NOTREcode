/**
 * Specifiers the CLI, TUI and SDK bundles must leave as runtime imports instead of embedding.
 *
 * `bun:sqlite` is Bun's own module: the Node bundle never loads it, only the Bun-compiled binary does.
 *
 * `@number0/iroh` is a native addon. Its `index.js` requires the platform package whose `main` is the `.node` file
 * (`require('@number0/iroh-darwin-arm64')` and so on), and a JS bundler cannot parse those bytes: rolldown stops with
 * `[UNLOADABLE_DEPENDENCY] ... stream did not contain valid UTF-8`, which failed the Linux release build because pnpm
 * installs that platform's prebuild there. Bun cannot embed a `.node` file either. Keeping the addon external leaves
 * `plugins/carrier-iroh/src/native.ts`'s `import('@number0/iroh')` as a runtime specifier, so a release binary without the
 * binding next to it reports `IrohUnavailable` (and its hint) instead of failing the build or the whole CLI.
 *
 * `@lydell/node-pty` resolves its native half at run time, `require(\`@lydell/node-pty-${platform}-${arch}\`)`. Inlined,
 * that require ran from the bundle's own directory (`apps/cli/dist/chunks`), where pnpm installs no platform package,
 * so every terminal the bundled CLI opened failed with "could not find the platform-specific package". External, it is
 * imported from `apps/cli/node_modules` (a dependency of `@notrecode/cli` for that reason), whose real path sits beside
 * the platform package. `apps/cli/test/bundle-pty.system.test.ts` opens a terminal through the bundle.
 *
 * `oxc-parser` finds its native half the same way. Inlined, every CLI command that loads the test selector's plugin stopped
 * with "Cannot find native binding"; external, it resolves from `apps/cli/node_modules`. It is *not* imported statically
 * anywhere either (`plugins/project-checks/src/function-carry.ts` loads it when it runs): a compiled binary resolves every
 * static import of its bundle at startup, where no `node_modules` sits.
 *
 * `playwright-core` reads `browsers.json` and starts its own scripts from its package directory, which an inlined copy no
 * longer sits in. The thread browser's child (`plugins/agent-browser/src/sidecar.ts`) imports it when it opens a browser.
 *
 * `vite` is the loader `notre tui --hot` swaps this checkout's screen modules through, a development feature: leaving it
 * external keeps a release binary without it and never embeds the dev server in a bundle. `apps/tui/test/bundle.system.test.ts`
 * pins both.
 */
export const bundleExternals: ReadonlyArray<string | RegExp> = [
  'bun:sqlite',
  /^@number0\/iroh(?:-[a-z0-9-]+)?$/u,
  '@lydell/node-pty',
  'oxc-parser',
  'playwright-core',
  'vite',
]

/**
 * The bare specifiers `bun build --compile` must also be told to leave alone. Rolldown keeps the packages above as runtime
 * imports, and Bun then resolves every bare import against the *bundle's* directory: an out-of-tree `--out-dir` (the
 * release test's) or a dist with no `node_modules` beside it stopped the compile with `Could not resolve: "oxc-parser"`,
 * which is what the two lists in `apps/cli` drifted into keeping by hand (2026-12-22). `bun:sqlite` and the addon are
 * Bun's own or unloadable, so they never need naming.
 */
export const bunCompileExternals: ReadonlyArray<string> = ['vite', '@lydell/node-pty', 'oxc-parser', 'playwright-core']
