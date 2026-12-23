import { treeRule } from '../rule.ts'

const testPath = /(?:^|\/)tests?\/|\.(?:test|spec)\.(?:[cm]?[jt]sx?)$/u

/**
 * A spawn whose program is jj: `ChildProcess.make('jj', …)`, the argv a runner hands it, and the one-shot helpers. A
 * spawn built from a variable (`const executable = config.executable ?? tool`) escapes them; add a pattern when a new
 * shape appears rather than widening this into a text search for "jj".
 */
const spawnPatterns: ReadonlyArray<RegExp> = [
  /\bChildProcess\.make\(\s*['"]jj['"]/u,
  /\bcommand:\s*['"]jj['"]/u,
  /\b(?:exec|execFile)\(\s*['"]jj['"]/u,
  /\btext\(\s*['"]jj['"]/u,
  /\battempt\(\s*['"]jj['"]/u,
]
/** A shell call whose first word is jj: `jj log`, `$(jj diff …)`, `command jj …` or the wrapper definition. */
const shellSpawn = /(?:^|[;|&(]\s*|\)\s*|=\s*\$\(\s*)(?:command\s+)?jj\s/u

/**
 * Every `jj` spawn in plugins and tooling is scripted: `--no-pager --color=never` on the argv the runner builds.
 *
 * JJ pages and colors when it believes stdout is a terminal, and most of these call sites parse what it prints. A pager or
 * an escape sequence would corrupt that, and the parse silently answers wrong. The flags live once per runner, which is
 * why this checks the file that spawns rather than each call site: `makeJj` in `plugins/workspace/src/jj.ts` and
 * `tooling/land/jj.ts` put them in front of every command they run. Tests spawn jj to build their own fixtures.
 *
 * `--ignore-working-copy` is not checked: whether a read needs the working copy is per call site, and its proof is
 * `plugins/workspace/test/jj-reads.system.test.ts` and `plugins/checkpoints/test/jj-adapter.system.test.ts`.
 */
export const jjSpawns = treeRule({
  id: 'jj-spawns',
  reads: path => /^(?:plugins\/[^/]+\/src|tooling)\/.*\.(?:ts|sh)$/u.test(path) && !testPath.test(path) && !path.includes('/__snapshots__/'),
  scan: file => {
    const lines = file.text.split('\n')
    const spawns = file.path.endsWith('.ts')
      ? lines.some(line => spawnPatterns.some(pattern => pattern.test(line)))
      : lines.some(line => shellSpawn.test(line) && !line.trimStart().startsWith('#'))
    if (!spawns || (file.text.includes('--no-pager') && /--color[= ',]|'--color'/u.test(file.text))) return undefined
    return [`${file.path} spawns jj without its scripted flags`]
  },
})

/**
 * Git's diff3 marker lines and jj's (whose closing line is `> > > > > > >` once oxfmt reads `>>>>>>>` as a quote).
 * `=======` is left out: it is also a setext heading underline.
 */
const conflictMarker = /^(?:<{7} |>{7} |(?:> ){7}|\|{7} )/u

/**
 * No Markdown file holds a conflict marker line. A plan or doc is merged by hand, so a rebase that conflicts on it can
 * land the markers as text: on 2026-12-09 main carried jj's in plans/17-verification-debt.md, with the whole Q table
 * duplicated under them, and nothing went red.
 */
export const conflictMarkers = treeRule({
  id: 'conflict-markers',
  reads: path => path.endsWith('.md'),
  scan: file => {
    const found = file.text.split('\n').flatMap((line, index) => (conflictMarker.test(line) ? [`${file.path}:${index + 1} is a conflict marker line`] : []))
    return found.length === 0 ? undefined : found
  },
})
