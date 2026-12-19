#!/usr/bin/env node
import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Host } from '@notrecode/host'
import { Console, Effect, FileSystem, Path, Schema, Stdio, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { GateCache } from '../gate-cache/cache.ts'
import { requireInstalled } from '../install-check/missing-links.ts'
import { cacheInputsOf, type Generated, generated, isConflicted } from './generated.ts'
import { type CheckVerdict, verdictOf } from './verdict.ts'

const usage = `node tooling/regen/main.ts [--check] [--only <file|generator>]... [--root <dir>] [--no-cache]

Without a flag: run every generator. Each rewrites its files from source, leaves a current file alone, and replaces a
file holding conflict markers (git's <<<<<<< or jj's %%%%%%%/+++++++): a generated file is never merged by hand.
--check            run each generator's own check and, when one is out of date, fail naming the stale files (CI).
                   A generator whose declared inputs and generated files are unchanged since its last green run is
                   skipped, from the cache under node_modules/.cache/notrecode-gates
--only <file|gen>  only the generators owning <file> (or a directory of it), or named <gen>; repeatable
--root <dir>       regenerate into <dir> instead of this checkout (tests)
--no-cache         run every check, cached or not`

class RegenFailed extends Schema.TaggedError<RegenFailed>()('RegenFailed', { message: Schema.String, hint: Schema.String }) {}

interface Arguments {
  readonly check: boolean
  readonly only: ReadonlyArray<string>
  readonly root: string | undefined
  readonly noCache: boolean
}

const parse = Effect.fn('regen parse')(function* (args: ReadonlyArray<string>) {
  const only: Array<string> = []
  let check = false
  let root: string | undefined
  let noCache = false
  for (let index = 0; index < args.length; index++) {
    const flag = args[index]
    const value = () => {
      const next = args[++index]
      return next === undefined ? Effect.fail(new RegenFailed({ message: `${flag ?? ''} needs a value`, hint: usage })) : Effect.succeed(next)
    }
    switch (flag) {
      case '--':
        break
      case '--check':
        check = true
        break
      case '--no-cache':
        noCache = true
        break
      case '--only':
        only.push(yield* value())
        break
      case '--root':
        root = yield* value()
        break
      default:
        return yield* new RegenFailed({ message: `unknown argument ${flag ?? ''}`, hint: usage })
    }
  }

  return { check, only, root, noCache } satisfies Arguments
})

interface PathText {
  readonly file: string
  readonly text: string | undefined
  readonly conflicted: boolean
}

/** One generated tree as it is on disk: a missing file is `undefined`, and content holding markers is not a result. */
const readPaths = Effect.fn('paths read')(function* (options: { readonly root: string; readonly paths: ReadonlyArray<string> }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  return yield* Effect.forEach(options.paths, file =>
    Effect.gen(function* () {
      const target = path.join(options.root, file)
      const text = (yield* fs.exists(target)) ? yield* fs.readFileString(target) : undefined

      return { file, text, conflicted: text !== undefined && isConflicted(text) } satisfies PathText
    }),
  )
})

/** Run a generator's argv: its own check or its rewrite, from the directory its files live in or from this checkout. */
const runCommand = (options: { readonly root: string; readonly checkout: string; readonly entry: Generated; readonly argv: ReadonlyArray<string> }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const host = yield* Host
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const [program = '', ...args] = options.argv
      // A Node generator runs through the interpreter running this tool: a PATH lookup can stall under Nix shims.
      const executable = program === 'node' ? host.execPath : program
      const cwd = options.entry.cwd === 'root' ? options.root : options.checkout
      const handle = yield* spawner.spawn(ChildProcess.make(executable, args, { cwd, stdin: 'ignore' }))
      const [stdout, stderr] = yield* Effect.all([Stream.mkString(Stream.decodeText(handle.stdout)), Stream.mkString(Stream.decodeText(handle.stderr))], {
        concurrency: 2,
      })

      return { code: yield* handle.exitCode, output: `${stdout}${stderr}`.trim() }
    }),
  ).pipe(Effect.withSpan('regen command', { attributes: { generator: options.entry.name } }))

const selects = (value: string, entry: Generated) => {
  const trimmed = value.replace(/\/+$/u, '')
  return entry.name === trimmed || entry.paths.some(file => file === trimmed || file.startsWith(`${trimmed}/`))
}

/** The changed files of one generator, and the ones that still hold conflict markers after it ran. */
const changedOf = (before: ReadonlyArray<PathText>, after: ReadonlyArray<PathText>) =>
  after.filter(entry => before.find(previous => previous.file === entry.file)?.text !== entry.text)

const regenerate = Effect.fn('regen regenerate')(function* (options: {
  readonly root: string
  readonly checkout: string
  readonly entries: ReadonlyArray<Generated>
}) {
  const failures: Array<{ readonly name: string; readonly detail: string }> = []
  yield* Effect.forEach(
    options.entries,
    entry =>
      Effect.gen(function* () {
        const before = yield* readPaths({ root: options.root, paths: entry.paths })
        const result = yield* runCommand({ root: options.root, checkout: options.checkout, entry, argv: entry.regenerate(options.root) })
        const after = yield* readPaths({ root: options.root, paths: entry.paths })
        const conflicted = after.filter(state => state.conflicted)
        const changed = changedOf(before, after)
        const wasConflicted = before.some(state => state.conflicted)
        if (result.code !== 0) failures.push({ name: entry.name, detail: `exited ${result.code}:\n${result.output}` })
        if (conflicted.length > 0)
          failures.push({
            name: entry.name,
            detail: `still holds conflict markers in ${conflicted.map(state => state.file).join(', ')}`,
          })
        yield* Console.log(
          `${entry.name}: ${changed.length === 0 ? 'unchanged' : `${wasConflicted ? 'regenerated' : 'updated'} ${changed.map(state => state.file).join(', ')}`}`,
        )
      }),
    { concurrency: 1, discard: true },
  )
  if (failures.length === 0) return
  for (const failure of failures) yield* Console.error(`${failure.name}: ${failure.detail}`)
  return yield* new RegenFailed({
    message: `${failures.length} generator(s) could not produce their files: ${failures.map(failure => failure.name).join(', ')}`,
    hint: 'Fix what its own error names, then run node --run regen again. A file that still holds conflict markers is regenerated, never merged by hand.',
  })
})

const check = Effect.fn('regen check')(function* (options: {
  readonly root: string
  readonly checkout: string
  readonly entries: ReadonlyArray<Generated>
  readonly noCache: boolean
}) {
  const failed: Array<{ readonly name: string; readonly verdict: CheckVerdict }> = []
  yield* Effect.forEach(
    options.entries,
    entry =>
      Effect.gen(function* () {
        const verified = yield* GateCache.runCached({
          scope: {
            gate: `regen ${entry.name}`,
            root: options.root,
            globs: cacheInputsOf(entry),
            noCache: options.noCache || options.root !== options.checkout,
          },
          run: Effect.gen(function* () {
            const states = yield* readPaths({ root: options.root, paths: entry.paths })
            const conflicted = states.filter(state => state.conflicted).map(state => state.file)
            if (entry.verify === undefined) {
              const untouched = verdictOf({ code: 0, output: '', conflicted, paths: entry.paths })
              if (untouched === undefined) {
                yield* Console.log(`${entry.name}: no check; CI's pnpm install --frozen-lockfile proves the lockfile is current`)
                return true
              }
              failed.push({ name: entry.name, verdict: untouched })
              return false
            }
            const result = yield* runCommand({ root: options.root, checkout: options.checkout, entry, argv: entry.verify(options.root) })
            const answer = verdictOf({ code: result.code, output: result.output, conflicted, paths: entry.paths })
            if (answer !== undefined) {
              failed.push({ name: entry.name, verdict: answer })
              return false
            }
            yield* Console.log(`${entry.name}: current`)

            return true
          }),
        })
        if (verified.cached) yield* Console.log(`${entry.name}: skipped, its inputs and generated files are unchanged`)
      }),
    { concurrency: 1, discard: true },
  )
  if (failed.length === 0) return yield* Console.log('regen: every generated file is current')
  for (const failure of failed) yield* Console.error(`${failure.name}:\n${failure.verdict.output}`)
  const stale = failed.filter(failure => failure.verdict.kind === 'stale')
  const broken = failed.filter(failure => failure.verdict.kind === 'failed')
  if (stale.length === 0)
    return yield* new RegenFailed({
      message: `could not check: ${broken.map(failure => failure.name).join(', ')}`,
      hint: 'The check never compared its output with the tree, so the generated files are not known to be stale: fix what its own output names. On a copy of the tree with no node_modules, install first.',
    })
  return yield* new RegenFailed({
    message: `stale: ${stale.flatMap(failure => failure.verdict.paths).join(', ')}${broken.length === 0 ? '' : `; could not check: ${broken.map(failure => failure.name).join(', ')}`}`,
    hint: 'Run node --run regen in this tree, then commit the regenerated files. A write in a copy — a scratch clone, a remote-test.sh copy — is thrown away with the copy, so the same stale check repeats there forever.',
  })
})

const program = Effect.gen(function* () {
  const path = yield* Path.Path
  const args = (yield* (yield* Stdio.Stdio).args).filter(arg => arg !== '--')
  const options = yield* parse(args)
  const checkout = path.resolve(import.meta.dirname, '..', '..')
  const root = options.root === undefined ? checkout : path.resolve(options.root)
  const unknown = options.only.filter(value => !generated.some(entry => selects(value, entry)))
  if (unknown.length > 0)
    return yield* new RegenFailed({
      message: `--only names no generated file or generator: ${unknown.join(', ')}`,
      hint: `Use one of: ${generated.map(entry => entry.name).join(', ')}; or a path such as ${generated[1]?.paths[0] ?? 'docs/reference/operations.md'}.`,
    })
  const entries = options.only.length === 0 ? generated : generated.filter(entry => options.only.some(value => selects(value, entry)))
  yield* requireInstalled(checkout)
  return yield* options.check ? check({ root, checkout, entries, noCache: options.noCache }) : regenerate({ root, checkout, entries })
}).pipe(Effect.catchTag(['RegenFailed', 'StaleInstall'], error => Console.error(`${error.message}\n${error.hint}`).pipe(Effect.andThen(Effect.fail(error)))))

if (import.meta.main) program.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain)
