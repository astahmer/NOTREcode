import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { makeLandingStaging } from '../src/landing-staging.ts'

/**
 * Line staging against a real jj workspace and a bare origin: the line is rebased onto `main@origin`, its routine
 * conflicts take the side `tooling/land-line/classify.ts` names, and only a clean line is pushed. Some thirty jj
 * processes per case: 90 s leaves room on a loaded host.
 */
const timeout = 90_000
const tools = new URL('../../../tooling/land-line', import.meta.url).pathname

const exec = (input: { readonly command: string; readonly args: ReadonlyArray<string>; readonly cwd: string }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const handle = yield* spawner.spawn(ChildProcess.make(input.command, [...input.args], { cwd: input.cwd, stdin: 'ignore' }))
      const [exitCode, output, errors] = yield* Effect.all(
        [handle.exitCode, Stream.mkString(Stream.decodeText(handle.stdout)), Stream.mkString(Stream.decodeText(handle.stderr))],
        { concurrency: 'unbounded' },
      )
      if (Number(exitCode) !== 0) return yield* Effect.die(new Error(`${input.command} ${input.args.join(' ')}: ${errors}`))

      return output.trim()
    }),
  )

/** A landing workspace whose main is on a bare origin, and one line from main's first commit that main has since moved past. */
const fixture = (line: { readonly code: string }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-fleet-intake-' })
    const origin = path.join(root, 'origin.git')
    const repo = path.join(root, 'land')
    const jj = (...args: ReadonlyArray<string>) => exec({ command: 'jj', args: ['--no-pager', '--color=never', ...args], cwd: repo })
    const write = (file: string, text: string) =>
      Effect.gen(function* () {
        yield* fs.makeDirectory(path.dirname(path.join(repo, file)), { recursive: true })
        yield* fs.writeFileString(path.join(repo, file), text)
      })
    const commitId = (revision: string) => jj('log', '-r', revision, '--no-graph', '-T', 'commit_id')
    yield* exec({ command: 'git', args: ['init', '-q', '--bare', origin], cwd: root })
    yield* fs.makeDirectory(repo)
    yield* jj('git', 'init', '--colocate')
    yield* jj('config', 'set', '--repo', 'user.name', 'Land Test')
    yield* jj('config', 'set', '--repo', 'user.email', 'land@example.invalid')
    yield* jj('git', 'remote', 'add', 'origin', origin)
    yield* write('src/routes.gen.ts', 'export const routes = []\n')
    yield* write('plans/p.md', '# P\n\n- one\n')
    yield* write('src/a.ts', 'export const a = 1\n')
    yield* jj('commit', '-m', 'base')
    const base = yield* commitId('@-')
    yield* write('src/routes.gen.ts', "export const routes = ['main']\n")
    yield* write('plans/p.md', '# P\n\n- one\n- from main\n')
    yield* write('src/a.ts', 'export const a = 2\n')
    yield* jj('commit', '-m', 'main moves')
    yield* jj('bookmark', 'set', 'main', '-r', '@-')
    yield* jj('git', 'push', '--remote', 'origin', '--bookmark', 'main')
    yield* jj('new', base)
    yield* write('src/routes.gen.ts', "export const routes = ['line']\n")
    yield* write('plans/p.md', '# P\n\n- one\n- from the line\n')
    yield* write('src/a.ts', line.code)
    yield* jj('commit', '-m', 'the line')
    const tip = yield* commitId('@-')
    yield* jj('new', 'main')
    const staging = yield* makeLandingStaging({ repo, tools, retrySeconds: 0 })
    const onOrigin = (branch: string, file: string) => exec({ command: 'git', args: ['--git-dir', origin, 'show', `${branch}:${file}`], cwd: root })
    const branches = exec({ command: 'git', args: ['--git-dir', origin, 'branch', '--format=%(refname:short)'], cwd: root })

    return { staging, tip, jj, onOrigin, branches }
  })

describe('landing staging', () => {
  it.effect(
    "stages a line whose only conflicts are routine: main's generated file, both plans' additions, then pushes it",
    () =>
      Effect.gen(function* () {
        const { staging, tip, onOrigin, jj } = yield* fixture({ code: 'export const a = 2\n' })
        const staged = yield* staging.stage({ tip, bookmark: 'l-routine' })
        assert.strictEqual(staged.bookmark, 'l-routine')
        assert.strictEqual(yield* onOrigin('l-routine', 'src/routes.gen.ts'), "export const routes = ['main']")
        const plan = yield* onOrigin('l-routine', 'plans/p.md')
        assert.include(plan, '- from main')
        assert.include(plan, '- from the line')
        assert.strictEqual(yield* jj('log', '-r', 'main@origin::l-routine & conflicts()', '--no-graph', '-T', 'commit_id'), '')
        assert.strictEqual(yield* jj('bookmark', 'list', 'land-line-l-routine'), '')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    timeout,
  )

  it.effect(
    'refuses a line with a real code conflict, naming the file, and pushes nothing',
    () =>
      Effect.gen(function* () {
        const { staging, tip, branches } = yield* fixture({ code: 'export const a = 3\n' })
        const refused = yield* Effect.flip(staging.stage({ tip, bookmark: 'l-real' }))
        assert.strictEqual(refused.code, 2)
        assert.include(refused.message, 'l-real: UNHANDLED src/a.ts')
        assert.notInclude(yield* branches, 'l-real')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    timeout,
  )

  it.effect(
    'refuses a bookmark as the tip: only a commit id stays put',
    () =>
      Effect.gen(function* () {
        const { staging, jj } = yield* fixture({ code: 'export const a = 2\n' })
        const refused = yield* Effect.flip(staging.stage({ tip: 'main', bookmark: 'l-moving' }))
        assert.strictEqual(refused.code, 1)
        assert.include(refused.message, "'main' is a bookmark")
        assert.strictEqual(yield* jj('bookmark', 'list', 'l-moving'), '')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    timeout,
  )
})
