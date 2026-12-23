import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Array, Console, Effect, Path, Runtime, Schema, Stdio, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { TreeRules } from './tree.ts'
import { TreeVerdicts } from './verdicts.ts'

/**
 * `node --run tree:check -- [--base <rev>] [--head <rev>]`: every rule over one reading of the sources, as one JSON
 * object on stdout. Exit 0 green, 1 on a red, 2 when it judged nothing (a bad argument, an unknown revision, or a
 * checkout that is not `--head`).
 *
 * The rules judge the whole tree on disk, because most of them hold between files: `--base` never narrows what is judged,
 * it only marks the reds in files the change touches (`changed`). The disk must therefore hold `--head`; without the flag
 * the working copy is judged as it is.
 */
const usage = 'node --run tree:check -- [--base <rev>] [--head <rev>]'

const RedLine = Schema.Struct({
  rule: Schema.String,
  file: Schema.String,
  message: Schema.String,
  /** Whether the file differs between base and head; null when no base was given. */
  changed: Schema.NullOr(Schema.Boolean),
})

/** What the command prints. `tests` counts the test files it ran: none, the rules are the ones `tree-rules.test.ts` asserts. */
const TreeReport = Schema.Struct({
  base: Schema.NullOr(Schema.String),
  head: Schema.NullOr(Schema.String),
  green: Schema.Boolean,
  filesRead: Schema.Number,
  rulesRun: Schema.Number,
  testsRun: Schema.Number,
  rules: Schema.Array(Schema.Struct({ id: Schema.String, title: Schema.String, reds: Schema.Number })),
  reds: Schema.Array(RedLine),
})

class TreeRed extends Schema.TaggedError<TreeRed>()('TreeRed', { message: Schema.String }) {
  override readonly [Runtime.errorExitCode] = 1
  override readonly [Runtime.errorReported] = false
}

class NotJudged extends Schema.TaggedError<NotJudged>()('NotJudged', { message: Schema.String, hint: Schema.String }) {
  override readonly [Runtime.errorExitCode] = 2
  override readonly [Runtime.errorReported] = false
}

interface Range {
  readonly base?: string | undefined
  readonly head?: string | undefined
}

const parse = Effect.fn('tree check arguments')(function* (args: ReadonlyArray<string>) {
  let range: Range = {}
  const pending = args.flatMap(arg => (/^--(?:base|head)=/u.test(arg) ? [arg.slice(0, 6), arg.slice(7)] : [arg]))
  for (let at = 0; at < pending.length; at += 2) {
    const [flag, value] = [pending[at], pending[at + 1]]
    if ((flag !== '--base' && flag !== '--head') || value === undefined || value === '' || value.startsWith('--'))
      return yield* new NotJudged({ message: `cannot read the argument ${flag ?? ''}`, hint: usage })
    range = flag === '--base' ? { ...range, base: value } : { ...range, head: value }
  }

  return range
})

const git = Effect.fn('git read')(function* (root: string, args: ReadonlyArray<string>) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const handle = yield* spawner.spawn(ChildProcess.make('git', ['-c', 'core.quotePath=false', ...args], { cwd: root }))
  const [code, stdout, stderr] = yield* Effect.all(
    [handle.exitCode, Stream.mkString(Stream.decodeText(handle.stdout)), Stream.mkString(Stream.decodeText(handle.stderr))],
    { concurrency: 'unbounded' },
  )
  if (Number(code) !== 0)
    return yield* new NotJudged({ message: `git ${args.join(' ')}: ${stderr.trim()}`, hint: 'Give --base and --head as commits this checkout holds.' })

  return stdout.split('\n').filter(line => line !== '')
}, Effect.scoped)

const commit = (root: string, revision: string) =>
  Effect.map(git(root, ['rev-parse', '--verify', '--end-of-options', `${revision}^{commit}`]), ([sha]) => sha ?? revision)

/** Every rule over the tree at `root`, with the reds in files changed since `base` marked. */
export const checkTree = Effect.fn('tree check')(function* (options: Range & { readonly root: string }) {
  const { root } = options
  const base = options.base === undefined ? undefined : yield* commit(root, options.base)
  const head = options.head === undefined ? undefined : yield* commit(root, options.head)
  if (head !== undefined) {
    const differing = [...(yield* git(root, ['diff', '--name-only', head])), ...(yield* git(root, ['ls-files', '--others', '--exclude-standard']))]
    if (!Array.isReadonlyArrayEmpty(differing))
      return yield* new NotJudged({
        message: `the checkout is not at ${head}: ${differing.length} file(s) differ, ${differing.slice(0, 5).join(', ')}`,
        hint: 'Check out the head first, or leave --head out to judge the working copy as it is.',
      })
  }
  // Against the merge base, so a base that moved on does not count its own files as this change's.
  const changed =
    base === undefined
      ? undefined
      : new Set([...(yield* git(root, ['diff', '--name-only', '--merge-base', base])), ...(yield* git(root, ['ls-files', '--others', '--exclude-standard']))])

  const tree = yield* TreeRules.read(root)
  const judged = yield* Effect.forEach(TreeVerdicts.all, verdict => Effect.map(TreeVerdicts.redsOf(verdict, { root, tree }), reds => ({ verdict, reds })), {
    concurrency: 4,
  })
  const reds = judged.flatMap(entry => entry.reds).map(red => ({ ...red, changed: changed === undefined ? null : changed.has(red.file) }))
  const report: typeof TreeReport.Type = {
    base: base ?? null,
    head: head ?? null,
    green: reds.length === 0,
    filesRead: tree.files.length,
    rulesRun: judged.length,
    testsRun: 0,
    rules: judged.map(entry => ({ id: entry.verdict.id, title: entry.verdict.title, reds: entry.reds.length })),
    reds,
  }

  return report
})

/** The command: prints the report and fails on a red. */
export const treeCheck = Effect.fn('tree check command')(function* (options: { readonly root: string; readonly args: ReadonlyArray<string> }) {
  const report = yield* checkTree({ root: options.root, ...(yield* parse(options.args)) })
  yield* Console.log(yield* Schema.encodeEffect(Schema.fromJsonString(TreeReport))(report))
  if (!report.green) return yield* new TreeRed({ message: `tree rules: ${report.reds.length} red(s)` })
})

const program = Effect.gen(function* () {
  const path = yield* Path.Path
  const args = yield* (yield* Stdio.Stdio).args
  yield* treeCheck({ root: path.resolve(import.meta.dirname, '../..'), args })
}).pipe(Effect.tapErrorTag('NotJudged', error => Console.error(`tree rules judged nothing: ${error.message}\n${error.hint}`)))

if (import.meta.main) program.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain)
