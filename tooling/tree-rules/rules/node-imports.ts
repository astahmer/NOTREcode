import { treeRule } from '../rule.ts'

/** The reviewed lists, this rule and its pattern cases spell the imports they talk about. */
const own: ReadonlySet<string> = new Set([
  'tooling/tree-rules/node-adapters.ts',
  'tooling/tree-rules/rules/node-imports.ts',
  'tooling/tree-rules/test/node-imports.test.ts',
])

const ptySpecifier = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)["'`](?:@lydell\/)?node-pty(?=["'`])/gu

const sourceFile = /\.(?:[cm]?[jt]s|tsx)$/u
// Static imports and re-exports, dynamic `import()` and `require()`, also inside template strings that become child scripts.
const nodeSpecifier =
  /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)["'`](?:node:[\w/]+|(?:assert|async_hooks|buffer|child_process|cluster|crypto|dgram|dns|events|fs|http|http2|https|inspector|module|net|os|path|perf_hooks|process|querystring|readline|stream|string_decoder|timers|tls|tty|url|util|v8|vm|worker_threads|zlib)(?:\/[\w]+)?(?=["'`]))/gu
// `globalThis.process`, or a bare `process.` member only the Node global has (a child-process handle also has `pid`, `kill`, `stdout`, `exitCode`…).
const processGlobal =
  /\bglobalThis\s*\.\s*process\b|(?<![\w$.])process\s*\.\s*(?:env|argv|execPath|execArgv|platform|arch|versions?|cwd|chdir|exit\b|ppid|on|once|off|addListener|removeListener|listeners|emitWarning|nextTick|hrtime|memoryUsage|uptime|umask|title)\b/u
// The same shapes, for `@effect/platform-node`: static imports and re-exports, dynamic `import()` and `require()`.
const platformNodeSpecifier = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)["'`]@effect\/platform-node(?:\/[\w]+)?(?=["'`])/gu
// `worker-main.ts`, `platform.ts`, `node.ts`: the module a plugin composes its Node layers in.
const entryModule = /(?:^|\/)(?:[^/]+-main|platform|node)\.tsx?$/u
// A plugin's library code: `plugins/<plugin>/src/**`, minus those entry modules and the tests beside them.
const pluginLibrarySource = (file: string) => /^plugins\/[^/]+\/src\//u.test(file) && sourceFile.test(file) && !testFile.test(file) && !entryModule.test(file)
// Test files, test helpers (the test kits `packages/{web,cli,serve}-testing` among them) and the fixture
// scripts tests spawn.
const testFile = /(?:^|\/)(?:test|tests|__tests__|fixtures)\/|^packages\/(?:web|cli|serve)-testing\/|\.(?:test|spec)\.[cm]?[jt]sx?$/u

/** What one source reaches of the Node runtime, as the entries `node-adapters.ts` lists. */
export interface NodeReach {
  /** `file: match`, one per import of a Node built-in. */
  readonly builtins: ReadonlyArray<string>
  readonly pty: ReadonlyArray<string>
  /** Imports of `@effect/platform-node` in a plugin's library code. */
  readonly platform: ReadonlyArray<string>
  /** The file, when it reads the `process` global outside a test. */
  readonly process: ReadonlyArray<string>
}

/**
 * The one reading behind AGENTS.md's "No `node:*` imports": it reads text, not the parse, because a child script held in
 * a string imports too. Dot folders hold no source this repository runs, and `tooling/antislop` is lint-plugin code Node
 * loads by itself.
 */
export const nodeImports = treeRule({
  id: 'node-imports',
  reads: path => sourceFile.test(path) && !own.has(path) && !/(?:^|\/)\./u.test(path) && !path.startsWith('tooling/antislop/'),
  scan: ({ path, text }): NodeReach | undefined => {
    const matches = (pattern: RegExp) => Array.from(text.matchAll(pattern), match => `${path}: ${match[0]}`)
    const reach: NodeReach = {
      builtins: matches(nodeSpecifier),
      pty: matches(ptySpecifier),
      platform: pluginLibrarySource(path) ? matches(platformNodeSpecifier) : [],
      process: !testFile.test(path) && processGlobal.test(text) ? [path] : [],
    }
    return Object.values(reach).every(found => found.length === 0) ? undefined : reach
  },
})
