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

/** `sleep 1` as a command of its own: after a separator, a brace or a word that opens a list. `--what=sleep:idle` is none. */
const shellSleep = /(?:^|[;&|{(]|\b(?:do|then|else|while|until)\b)\s*sleep\s+["$\d.]/gu

/**
 * The shell scripts that sleep, with how often and why that is cheap. A sleep in a script is nearly always a loop that asks
 * again, and what each look starts is multiplied by every agent that waits: on 2026-12-24 such loops were most of the 900
 * programs a second each fleet host started, and one status call started 701.
 */
export const shellSleeps = new Map([
  ['deploy/scripts/vps-deploy.sh', { count: 1, why: 'one deploy by hand waits for its server' }],
  ['plugins/compute-microvm/guest/notrecode-guest-init.sh', { count: 1, why: 'one loop for each virtual machine, at the pace its host sets' }],
  ['tooling/land-queue/give-way.sh', { count: 1, why: 'one for the command a gate runs' }],
  ['tooling/land-queue/land-git.sh', { count: 10, why: 'one gate a host: it waits for its own steps, a stop or a push' }],
  ['tooling/land-queue/land-project.sh', { count: 2, why: 'one landing a host: it looks every 15 s for its turn, and for a push within a set time' }],
  ['tooling/land-shard/gate-clock.sh', { count: 3, why: 'one for the command a gate runs; a look starts one program' }],
  ['tooling/test-remote/disk.sh', { count: 1, why: 'three looks at most, after a stop' }],
  ['tooling/test-remote/host.sh', { count: 7, why: 'one process samples the CPU, waits are one Perl process that starts nothing, and the rest have a bound' }],
  ['tooling/test-remote/job-runner.sh', { count: 11, why: 'one job in each lane of a host; a waiting call looks at one file' }],
  ['tooling/test-remote/play-watch-linux.sh', { count: 1, why: 'one probe on a PC someone plays on: a reading every 10 s, which starts one Perl process' }],
  ['verification/bench/workspace-lock/packed-refs-lock.sh', { count: 1, why: 'started by hand: it holds a lock for 0.3 s once, no loop' }],
])

/** Every `sleep` in a shipped shell script is counted in `shellSleeps`, so a loop that asks again is a decision and not a habit. */
export const shellPolls = treeRule({
  id: 'shell-polls',
  reads: path => path.endsWith('.sh') && !testPath.test(path),
  scan: file => {
    const found = file.text.split('\n').flatMap((line, index) => (line.trimStart().startsWith('#') ? [] : [...line.matchAll(shellSleep)].map(() => index + 1)))
    const listed = shellSleeps.get(file.path)?.count ?? 0
    return found.length > listed ? [`${file.path} sleeps ${found.length} times (lines ${found.join(', ')}), ${listed} listed`] : undefined
  },
})
