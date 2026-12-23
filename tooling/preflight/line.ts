import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Host } from '@notrecode/host'
import { Console, Effect, FileSystem, Option, Path, Runtime, Schema, Stdio, Stream } from 'effect'
import { ChildProcess } from 'effect/process'
import { MachineLock } from '../typecheck/machine-lock.ts'
import { QuickPreflight } from './quick.ts'
import { LineUndoes } from './undone.ts'

/**
 * `node tooling/preflight/line.ts <branch> [--onto main]`: the quick preflight of a pushed branch as the landing would see it, run from a
 * checkout kept warm on a host for nothing else. It fetches, merges the branch onto main in the object store, puts that
 * tree in this checkout (HEAD stays main, so the diff is the line), installs only when a manifest moved, and checks it.
 * Compiler state, caches and packages stay from one line to the next.
 *
 * The enqueue calls it (`LANDQ_PREFLIGHT_COMMAND`). One line runs at a time. A verdict belongs to the merged tree and is
 * kept, so the same tree is never checked twice; one with a rule nobody judged is not reused. Exit: 0 green, 1 red
 * (one `red: <what>` line each), 2 not checked: a rule nobody judged, named on the last line, or the check could not run.
 * A `notice: <what>` line names files the line deletes or puts back to an older version; it changes no exit code.
 *
 * It overwrites the checkout it runs in, so it refuses one that does not hold the file `.git/line-checkout`.
 */

class LineNotChecked extends Schema.TaggedError<LineNotChecked>()('LineNotChecked', { message: Schema.String, code: Schema.Int }) {
  override readonly [Runtime.errorExitCode] = this.code
  override readonly [Runtime.errorReported] = false
}

const notChecked = Effect.fn('line not checked')(function* (message: string) {
  yield* Console.error(`preflight line: ${message}`)
  return yield* new LineNotChecked({ message, code: 2 })
})

const run = (root: string, command: string, args: ReadonlyArray<string>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const child = yield* ChildProcess.make(command, [...args], { cwd: root, stdin: 'ignore', stderr: 'inherit' })
      const text = yield* Stream.mkString(Stream.decodeText(child.stdout))

      return { code: Number(yield* child.exitCode), text: text.trim() }
    }),
  )

const must = Effect.fn('line command')(function* (root: string, command: string, ...args: ReadonlyArray<string>) {
  const ran = yield* run(root, command, args)
  if (ran.code !== 0) return yield* notChecked(`\`${command} ${args.join(' ')}\` exited ${ran.code}`)

  return ran.text
})

const StoredVerdict = Schema.fromJsonString(QuickPreflight.schema)

const checkLine = Effect.fn('preflight line')(function* (input: { readonly root: string; readonly branch: string; readonly onto: string }) {
  const { root, branch, onto } = input
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  yield* must(root, 'git', 'fetch', '-q', 'origin', ...[onto, branch].map(name => `+refs/heads/${name}:refs/remotes/origin/${name}`))
  const merged = yield* run(root, 'git', ['merge-tree', '--write-tree', '--name-only', `origin/${onto}`, `origin/${branch}`])
  const [tree = '', ...conflicts] = merged.text.split('\n')
  if (merged.code === 1) {
    yield* Console.log(`red: conflicts with ${onto} in ${conflicts.slice(0, conflicts.indexOf('')).join(', ')}`)
    return yield* new LineNotChecked({ message: 'conflict', code: 1 })
  }
  if (merged.code !== 0) return yield* notChecked(`git could not merge ${branch} onto ${onto}`)

  const store = path.join(root, 'node_modules', '.cache', 'notrecode-gates', 'lines')
  yield* fs.makeDirectory(store, { recursive: true })
  const main = yield* must(root, 'git', 'rev-parse', `origin/${onto}`)
  const tipSeconds = Number(yield* must(root, 'git', 'log', '-1', '--format=%ct', main))
  const diff = yield* must(root, 'git', ...LineUndoes.diffArgs({ main, tree }))
  const log = yield* must(root, 'git', ...LineUndoes.logArgs({ main, tipSeconds }))
  for (const notice of LineUndoes.notices(LineUndoes.of({ diff, log }))) yield* Console.log(notice)

  /** The verdict of one tree on main: the stored one, else this checkout becomes that tree and is checked. */
  const verdictOf = Effect.fn('preflight tree')(function* (each: { readonly tree: string; readonly file: string; readonly args: ReadonlyArray<string> }) {
    const file = path.join(store, each.file)
    const read = fs.readFileString(file).pipe(Effect.flatMap(Schema.decodeUnknownEffect(StoredVerdict)), Effect.option)
    const known = yield* read
    if (Option.isSome(known) && known.value.unchecked.length === 0) return { ...known.value, known: true }
    yield* fs.remove(file, { force: true })
    yield* must(root, 'git', 'update-ref', '--no-deref', 'HEAD', main)
    yield* must(root, 'git', 'read-tree', '--reset', '-u', each.tree)
    yield* must(root, 'git', 'clean', '-fdq')
    const manifests = yield* must(root, 'git', 'ls-files', '-s', '--', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'package.json', '*/package.json')
    const stamp = path.join(root, 'node_modules', '.cache', 'notrecode-gates', 'installed')
    if ((yield* fs.readFileString(stamp).pipe(Effect.orElseSucceed(() => ''))) !== manifests) {
      yield* must(root, 'pnpm', 'install', '--frozen-lockfile', '--prefer-offline', '--package-import-method=hardlink')
      yield* fs.writeFileString(stamp, manifests)
    }
    // The line's own copy of the check runs, as its own gate would.
    const ran = yield* run(root, 'node', ['tooling/preflight/quick.ts', '--base', main, '--json', file, ...each.args])
    const verdict = yield* read
    if (Option.isNone(verdict)) return yield* notChecked(`the quick preflight exited ${ran.code} and left no verdict`)

    return { ...verdict.value, known: false }
  })

  const line = yield* verdictOf({ tree, file: `${main.slice(0, 12)}-${tree}.json`, args: [] })
  let reds = line.reds
  if (reds.length > 0) {
    // Only a red line pays for main's answer, only for its red steps, and once per main.
    const steps = [...new Set(line.reds.map(QuickPreflight.stepOf))].sort().join(',')
    const mains = yield* verdictOf({ tree: `${main}^{tree}`, file: `${main.slice(0, 12)}-main-${steps}.json`, args: ['--only', steps] }).pipe(Effect.option)
    if (Option.isNone(mains)) yield* Console.log(`${onto} could not be compared: a red below may be ${onto}'s own`)
    reds = QuickPreflight.ownReds({ line: line.reds, main: Option.isSome(mains) ? mains.value.reds : [] })
    for (const red of line.reds.filter(each => !reds.includes(each))) yield* Console.error(`${onto} is red too: ${red}`)
  }
  for (const missing of QuickPreflight.uncovered(line.steps)) yield* Console.log(missing)
  if (reds.length === 0 && line.unchecked.length > 0) return yield* notChecked(`${branch} is not green${QuickPreflight.late(line)}`)
  if (reds.length === 0)
    return yield* Console.log(`green ${branch} (tree ${tree.slice(0, 12)}, ${(line.millis / 1000).toFixed(1)} s${line.known ? ', already checked' : ''})`)
  for (const red of reds) yield* Console.log(`red: ${red}`)
  if (line.unchecked.length > 0) yield* Console.log(`${branch} is red${QuickPreflight.late(line)}`)
  return yield* new LineNotChecked({ message: 'red', code: 1 })
})

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const host = yield* Host
  const root = path.resolve(import.meta.dirname, '..', '..')
  const args = yield* (yield* Stdio.Stdio).args
  const at = args.indexOf('--onto')
  const onto = at === -1 ? 'main' : (args[at + 1] ?? 'main')
  const branch = args.find((arg, index) => !arg.startsWith('--') && (at === -1 || index !== at + 1))
  if (branch === undefined) return yield* notChecked('name the pushed branch to check: node tooling/preflight/line.ts <branch>')
  if (!(yield* fs.exists(path.join(root, '.git', 'line-checkout'))))
    return yield* notChecked(`${root} is not a checkout kept for this: it would overwrite its files. Clone one, then \`touch .git/line-checkout\` in it.`)
  return yield* MachineLock.hold({
    directory: path.join(root, 'node_modules', '.cache', 'notrecode-gates', 'line-lock'),
    pid: host.pid,
    token: branch,
    isAlive: host.isAlive,
    pollEvery: '250 millis',
    onWait: holder => Console.error(`preflight line: waiting for ${holder}`),
    run: checkLine({ root, branch, onto }),
  })
})

if (import.meta.main) program.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain)
