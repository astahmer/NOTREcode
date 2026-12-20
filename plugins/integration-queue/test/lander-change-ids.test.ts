import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { LanderChangeIds } from '../src/lander-change-ids.ts'

/**
 * `git rebase` writes new commits without jj's `change-id` header, so a landed rewrite came back to every workspace as a
 * stranger (2026-12-17). The lander gives each rewritten commit its original's change id (one-landing-path P16,
 * `carry_change_ids` in land-git.sh).
 */

const commitText = (header: string) => `tree 4b825dc642cb6eb9a060e54bf8d69288fbee4904\n${header}author t <t@t> 1 +0000\ncommitter t <t@t> 2 +0000\n`

const run = (input: { readonly args: ReadonlyArray<string>; readonly cwd?: string; readonly stdin?: string; readonly env?: Record<string, string> }) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const child = yield* spawner.spawn(
      ChildProcess.make(input.args[0] ?? 'git', input.args.slice(1), {
        cwd: input.cwd,
        stdin: input.stdin === undefined ? 'ignore' : Stream.make(new TextEncoder().encode(input.stdin)),
        env: { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', ...input.env },
        extendEnv: true,
      }),
    )
    const [stdout, code] = yield* Effect.all([Stream.mkString(Stream.decodeText(child.stdout)), child.exitCode], { concurrency: 'unbounded' })

    return { stdout, code }
  })

describe('LanderChangeIds', () => {
  it('reads a change id from the header only, and writes it after the committer with the new parent', () => {
    const original = `${commitText('parent aaaa\n')}change-id kkkk\n\nchange-id not-a-header\n`
    assert.strictEqual(LanderChangeIds.of(original), 'kkkk')
    assert.isUndefined(LanderChangeIds.of(`${commitText('parent aaaa\n')}\nchange-id not-a-header\n`))
    assert.strictEqual(
      LanderChangeIds.rewrite({ commit: `${commitText('parent bbbb\n')}\nbody\nchange-id x\n`, parent: 'cccc', id: 'kkkk' }),
      `${commitText('parent cccc\n')}change-id kkkk\n\nbody\nchange-id x\n`,
    )
    assert.strictEqual(
      LanderChangeIds.rewrite({ commit: `${commitText('parent bbbb\n')}change-id old\n\nbody\n`, parent: 'cccc', id: undefined }),
      `${commitText('parent cccc\n')}change-id old\n\nbody\n`,
    )
  })

  it.effect('answers land-git.sh from the command line: carry-change-ids restores the ids a cherry-pick dropped', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const work = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-lander-change-ids-' })
      const git = (...args: ReadonlyArray<string>) => run({ args: ['git', ...args], cwd: work }).pipe(Effect.map(result => result.stdout.trim()))
      const commit = (file: string, message: string) =>
        Effect.gen(function* () {
          yield* fs.writeFileString(path.join(work, file), `${message}\n`)
          yield* git('add', '-A')
          yield* git('commit', '-qm', message)

          return yield* git('rev-parse', 'HEAD')
        })
      const withId = (sha: string, parent: string, id: string) =>
        Effect.gen(function* () {
          const text = (yield* run({ args: ['git', 'cat-file', 'commit', sha], cwd: work })).stdout
          const rewritten = LanderChangeIds.rewrite({ commit: text, parent, id })

          return (yield* run({ args: ['git', 'hash-object', '-t', 'commit', '-w', '--stdin'], cwd: work, stdin: rewritten })).stdout.trim()
        })
      yield* git('init', '-q', '-b', 'main')
      const base = yield* commit('base.txt', 'base')
      const first = yield* withId(yield* commit('a.txt', 'line a'), base, 'aaaaaaaa')
      const second = yield* withId(yield* commit('b.txt', 'line b'), first, 'bbbbbbbb')
      yield* git('checkout', '-q', '-B', 'main', base)
      const main = yield* commit('m.txt', 'main moved')
      yield* git('update-ref', 'refs/remotes/origin/main', main)
      yield* git('cherry-pick', first, second)
      const lander = (from: string, tip: string) =>
        run({ args: ['node', path.join(import.meta.dirname, '..', 'src', 'lander-main.ts'), 'carry-change-ids', from, tip], cwd: work })

      const carried = yield* lander(main, second)
      assert.strictEqual(carried.code, 0)
      const tip = carried.stdout.trim()
      assert.strictEqual(LanderChangeIds.of((yield* run({ args: ['git', 'cat-file', 'commit', tip], cwd: work })).stdout), 'bbbbbbbb')
      assert.strictEqual(LanderChangeIds.of((yield* run({ args: ['git', 'cat-file', 'commit', `${tip}^`], cwd: work })).stdout), 'aaaaaaaa')
      assert.strictEqual(yield* git('rev-parse', `${tip}^^`), main)
      assert.strictEqual(yield* git('rev-parse', `${tip}^{tree}`), yield* git('rev-parse', 'HEAD^{tree}'))

      yield* git('checkout', '-q', second)
      assert.deepStrictEqual(yield* lander(base, second), { stdout: `${second}\n`, code: 0 })

      // WH25: the queue hands the lander the queuing thread's linked work; a commit that names none gets it as trailers.
      yield* git('checkout', '-q', '-B', 'main', main)
      const named = yield* commit('n.txt', 'named\n\nWork-Done: cccc0003')
      const bare = yield* commit('o.txt', 'bare\n\nChangelog: none')
      const stamped = yield* run({
        args: ['node', path.join(import.meta.dirname, '..', 'src', 'lander-main.ts'), 'carry-change-ids', main, bare, 'l-r1/x'],
        cwd: work,
        env: { LAND_WORK_ITEMS: 'other=dddd0004 l-r1%2Fx=bbbb0002' },
      })
      assert.strictEqual(stamped.code, 0)
      const top = stamped.stdout.trim()
      assert.strictEqual(yield* git('log', '-1', '--format=%B', top), 'bare\n\nChangelog: none\nWork-Item: bbbb0002')
      assert.strictEqual(yield* git('rev-parse', `${top}^`), named, 'a commit that names its work keeps its id')
      assert.deepStrictEqual(
        yield* run({ args: ['node', path.join(import.meta.dirname, '..', 'src', 'lander-main.ts'), 'carry-change-ids', main, bare, 'l-r1/x'], cwd: work }),
        { stdout: `${bare}\n`, code: 0 },
        'no env, nothing to stamp',
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
