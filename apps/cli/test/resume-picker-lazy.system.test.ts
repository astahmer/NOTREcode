import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { cliBundle } from '@notrecode/cli-testing/served'
import { runChild } from '@notrecode/kernel-test/child'
import { Effect, FileSystem, Option, Path, Schema } from 'effect'
import { type PtySession, spawnPty } from './pty.ts'

/**
 * `repl-loop.ts` imports `thread-picker.ts` only where a person picks a thread: interactive `--resume` with no id. A
 * plain `notre repl` and `notre repl --resume <id>` must never evaluate that module — it is a screen they never show.
 *
 * The boundary is checked on the shipped bundle, because a source-level `import()` proves nothing about what Node
 * evaluates (the bundler decides what becomes a chunk, and a *static* import beside the dynamic one merges the module
 * back into the importer's chunk). So this runs the built `dist/notre.mjs` in a real terminal under `NODE_V8_COVERAGE` and
 * reads which emitted chunk held the picker's code: the file that holds the picker's own text.
 *
 * Two seeded threads give the picker two rows, so the frame assertion reads real content and not just a header.
 */

/** The picker's first line, and a string only its module holds: whatever chunk contains it is the picker's chunk. */
const pickerMarker = 'resume a thread in '

/** What V8 writes per process under `NODE_V8_COVERAGE`: one entry per script it compiled, so every chunk a run loaded. */
const Coverage = Schema.fromJsonString(Schema.Struct({ result: Schema.Array(Schema.Struct({ url: Schema.String })) }))

const Created = Schema.fromJsonString(Schema.Struct({ id: Schema.String }))

/** The file names one run of the bundle compiled, from its own V8 dump: chunk membership as Node saw it. */
const evaluatedBy = (options: { readonly coverage: string }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const files = yield* fs.readDirectory(options.coverage)
    const reports = yield* Effect.forEach(files, file =>
      Effect.flatMap(fs.readFileString(path.join(options.coverage, file)), Schema.decodeUnknownEffect(Coverage)),
    )

    const names = new Set<string>()
    for (const report of reports) for (const script of report.result) names.add(path.basename(script.url))
    return names
  })

describe('the resume picker stays off the ordinary REPL boot', () => {
  it.live(
    'a plain REPL and a resume by id never evaluate the picker chunk; interactive --resume draws both rows',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-resume-picker-' })
          const dist = yield* cliBundle
          const entry = path.join(dist, 'notre.mjs')

          /** The one emitted chunk holding the picker's own text: a static import beside the dynamic one merges it elsewhere. */
          const chunks = path.join(dist, 'chunks')
          // `.builds/` and `.current` beside the chunks are the publish ledger (`dist-swap.ts`), not code.
          const names = (yield* fs.readDirectory(chunks)).filter(name => !name.startsWith('.'))
          const holding = yield* Effect.filter(names, name => Effect.map(fs.readFileString(path.join(chunks, name)), code => code.includes(pickerMarker)))
          assert.lengthOf(holding, 1, `one chunk holds the picker (looked for ${JSON.stringify(pickerMarker)}): the picker is its own module`)
          const pickerChunk = holding[0] ?? ''

          const home = path.join(scratch, 'home')
          const work = path.join(scratch, 'project')
          yield* fs.makeDirectory(home)
          yield* fs.makeDirectory(work)
          const env = {
            HOME: home,
            NOTRECODE_HOME: home,
            NOTRECODE_PROJECT: work,
            NOTRECODE_SHARED_SERVER: 'off',
            PATH: globalThis.process?.env?.PATH ?? '/usr/bin:/bin',
          }
          const notre = (args: ReadonlyArray<string>, extra: Record<string, string> = {}) =>
            runChild({ command: 'node', args: [entry, ...args], cwd: work, env: { ...env, ...extra } })

          // Two seeded threads, each with a message, so the picker's frame carries a row and a preview per thread.
          const seed = (title: string, text: string) =>
            Effect.gen(function* () {
              const created = yield* notre(['threads', 'new', title, '--json'])
              assert.strictEqual(created.exitCode, 0, created.stderr)
              const thread = yield* Schema.decodeUnknownEffect(Created)(created.stdout)
              const sent = yield* notre(['op', 'run', 'messages.send', JSON.stringify({ thread: thread.id, parts: [{ _tag: 'Text', text }] })])

              assert.strictEqual(sent.exitCode, 0, sent.stderr)
              return { id: thread.id, title }
            })
          const first = yield* seed('First seeded thread', 'the first thread says hello')
          const second = yield* seed('Second seeded thread', 'the second thread says hello')

          /** One terminal session on the bundle, with the V8 dump its own process wrote. */
          const session = (args: ReadonlyArray<string>, keys: (terminal: PtySession) => Effect.Effect<void, Error>) =>
            Effect.gen(function* () {
              const coverage = yield* fs.makeTempDirectoryScoped({ directory: scratch, prefix: 'coverage-' })
              const terminal = yield* spawnPty({ entry, args, cwd: work, env: { ...env, NODE_V8_COVERAGE: coverage }, pidFile: path.join(scratch, 'pid') })
              yield* keys(terminal)
              const code = yield* terminal.exitWithin('90 seconds')
              assert.isTrue(Option.isSome(code), `notre ${args.join(' ')} stayed on its prompt: ${(yield* terminal.text()).slice(-2000)}`)
              yield* terminal.handle.kill({ killSignal: 'SIGKILL' }).pipe(Effect.ignore)

              return { printed: yield* terminal.text(), evaluated: yield* evaluatedBy({ coverage }) }
            })

          // One: a plain REPL, no resume at all. It reaches its prompt and leaves; the picker is not part of that boot.
          const plain = yield* session(['repl'], terminal =>
            Effect.gen(function* () {
              yield* terminal.waitFor('notre › ', 'a plain REPL reached its prompt')
              yield* terminal.type('\u0004')
            }),
          )
          assert.include(plain.printed, 'new thread with your first message', 'the plain REPL started a new thread')
          assert.notInclude(plain.printed, pickerMarker, 'the plain REPL never drew the picker')
          assert.isFalse(plain.evaluated.has(pickerChunk), `a plain REPL evaluated the picker chunk ${pickerChunk}`)

          // Two: `--resume <id>` opens that thread directly. The picker is for the id-less form only.
          const resumed = yield* session(['repl', '--resume', first.id], terminal =>
            Effect.gen(function* () {
              yield* terminal.waitFor(`thread ${first.id}: ${first.title}`, '--resume <id> opened the seeded thread')
              yield* terminal.waitFor(`notre ${first.id.slice(0, 8)} › `, 'the resumed REPL printed its prompt')
              yield* terminal.type('\u0004')
            }),
          )
          assert.include(resumed.printed, 'the first thread says hello', 'the resumed session printed the thread’s messages')
          assert.notInclude(resumed.printed, pickerMarker, '--resume <id> never drew the picker')
          assert.isFalse(resumed.evaluated.has(pickerChunk), `notre repl --resume <id> evaluated the picker chunk ${pickerChunk}`)

          // Three: `--resume` with no id on a terminal is the one path that shows the picker, and it shows both threads.
          const picked = yield* session(['repl', '--resume'], terminal =>
            Effect.gen(function* () {
              yield* terminal.waitFor(`${pickerMarker}${work}`, 'interactive --resume drew the picker')
              yield* terminal.waitFor(`2. now   ${first.title}`, 'the picker’s second row is the first seeded thread')
              yield* terminal.waitFor('the first thread says hello', 'a row carries its thread’s last message')
              yield* terminal.waitFor('the second thread says hello', 'the other row carries its own thread’s last message')
              // Escape: the picker erases its frame, says it picked nothing, and the REPL falls back to a new thread.
              yield* terminal.type('\u001b')
              yield* terminal.waitFor('[no thread picked: starting a new thread]', 'the picker cancelled')
              yield* terminal.type('\u0004')
            }),
          )
          assert.include(picked.printed, `> 1. now   ${second.title}`, 'the most recently updated thread leads the picker')
          assert.isTrue(picked.evaluated.has(pickerChunk), `interactive --resume did not evaluate the picker chunk ${pickerChunk}`)
          assert.isAbove(picked.evaluated.size, plain.evaluated.size, 'picking a thread loads chunks the plain boot never does')
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    // One CLI build of the whole repository, then three terminals on the bundle: each boots a runtime and waits on a
    // frame a person would read, so the sequence does not fit the 10 s default.
    180_000,
  )
})
