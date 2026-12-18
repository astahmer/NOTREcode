import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

/**
 * resolve.ts against a real jj rebase conflict in a scratch repository: the same `jj resolve --tool` call landq.sh stage
 * makes, so jj's side order (`$left` is the rebase destination, main) and the tool's arguments are what the test reads.
 * About a dozen jj processes: 60 s leaves room on a loaded machine.
 */
const timeout = 60_000
const resolveScript = new URL('../resolve.ts', import.meta.url).pathname

const exec = (input: { readonly command: string; readonly args: ReadonlyArray<string>; readonly cwd: string; readonly env: Record<string, string> }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const handle = yield* spawner.spawn(ChildProcess.make(input.command, [...input.args], { cwd: input.cwd, env: input.env, extendEnv: true }))
      const [exitCode, output] = yield* Effect.all([handle.exitCode, Stream.mkString(Stream.decodeText(handle.all))], { concurrency: 'unbounded' })

      return { exitCode: Number(exitCode), output }
    }),
  )

/** resolve.ts runs oxfmt on a Markdown file it merged, which realigns table columns: compare cells, not padding. */
const cells = (text: string) => text.replaceAll(/ {2,}/g, ' ').replaceAll(/-{3,}/g, '---')
const stamps = (entries: Record<string, string>) => `${JSON.stringify(entries, null, 2)}\n`
const table = ['## Deferred', '', '| Item | Status |', '| ---- | ------ |', '| Jira | DEFERRED |', '']

describe('resolve.ts', () => {
  it.effect(
    'resolves a plan both sides added to and the stamps both sides moved, and leaves a changed line to a person',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = yield* fs.makeTempDirectoryScoped()
        const repo = path.join(root, 'repo')
        const config = path.join(root, 'jj.toml')
        yield* fs.writeFileString(config, '[user]\nname = "Land Test"\nemail = "land@example.invalid"\n')
        yield* fs.makeDirectory(path.join(repo, 'plans'), { recursive: true })
        yield* fs.makeDirectory(path.join(repo, 'apps/web/artifacts'), { recursive: true })
        const env = { JJ_CONFIG: config }
        const run = (command: string, args: ReadonlyArray<string>) => exec({ command, args, cwd: repo, env })
        const jj = (...args: ReadonlyArray<string>) =>
          Effect.flatMap(run('jj', args), result =>
            result.exitCode === 0 ? Effect.succeed(result.output) : Effect.die(new Error(`jj ${args.join(' ')}: ${result.output}`)),
          )
        const write = (file: string, text: string) => fs.writeFileString(path.join(repo, file), text)
        const plan = 'plans/31-deferred.md'
        const stampsFile = 'apps/web/artifacts/capture-stamps.json'

        yield* jj('git', 'init', '.')
        yield* write(plan, table.join('\n'))
        yield* write(stampsFile, stamps({ 'scene:tools-core': 'b1', 'scene:ui-kit': 'b2' }))
        yield* write('NOTES.md', 'one\n')
        yield* jj('commit', '-m', 'base')
        yield* write(plan, [...table.slice(0, 5), '| Queue reads trailers | DECIDED |', ''].join('\n'))
        yield* write(stampsFile, stamps({ 'scene:tools-core': 'b1', 'scene:ui-kit': 'm2' }))
        yield* write('NOTES.md', 'one from main\n')
        yield* jj('commit', '-m', 'main')
        yield* jj('new', 'description(exact:"base\n")')
        yield* write(plan, [...table.slice(0, 5), '', '## Thread header', '', '- Cost per bucket', ''].join('\n'))
        yield* write(stampsFile, stamps({ 'scene:tools-core': 'l1', 'scene:ui-kit': 'b2' }))
        yield* write('NOTES.md', 'one from the line\n')
        yield* jj('commit', '-m', 'line')
        yield* jj('rebase', '-r', 'description(exact:"line\n")', '-d', 'description(exact:"main\n")')
        yield* jj('new', 'description(exact:"line\n")')

        const resolve = (file: string) => Effect.map(run(process.execPath, [resolveScript, file]), result => result.exitCode)
        assert.strictEqual(yield* resolve(plan), 0)
        assert.strictEqual(yield* resolve(stampsFile), 0)
        assert.notStrictEqual(yield* resolve('NOTES.md'), 0)

        assert.strictEqual((yield* jj('resolve', '--list')).trim().split(/\s+/)[0], 'NOTES.md')
        assert.strictEqual(
          cells(yield* fs.readFileString(path.join(repo, plan))),
          cells([...table.slice(0, 5), '| Queue reads trailers | DECIDED |', '', '## Thread header', '', '- Cost per bucket', ''].join('\n')),
        )
        assert.strictEqual(yield* fs.readFileString(path.join(repo, stampsFile)), stamps({ 'scene:tools-core': 'l1', 'scene:ui-kit': 'm2' }))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    timeout,
  )
})
