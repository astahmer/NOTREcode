import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { profileSets } from '../src/profile-sets.ts'
import { distributionBuiltins } from '../src/index.ts'

const Closure = Schema.fromJsonString(
  Schema.Struct({
    builtins: Schema.Array(Schema.String),
    loaded: Schema.Array(Schema.Struct({ url: Schema.String, from: Schema.String })),
  }),
)

/** The people built-ins' own packages (D95): a solo boot evaluates none of their code. */
const peoplePackages = ['members', 'invites', 'comments', 'presence', 'multiplayer', 'share-links', 'team']

/**
 * What a solo boot may still read of a people package: the entry the catalog lists (`builtin.ts`) and the settings it
 * validates a config against (`settings.ts`, `config.ts`). Declarations, read so Settings and `notre config` can describe a
 * plugin that is off; nothing in them runs, stores or listens.
 */
const declarations = new Set(['builtin.ts', 'settings.ts', 'config.ts'])

/** The people-package source files a boot evaluated that are not declarations, each with the file that imported it. */
const peopleCode = (loaded: ReadonlyArray<{ readonly url: string; readonly from: string }>) =>
  loaded.flatMap(({ url, from }) => {
    const match = /\/plugins\/([^/]+)\/src\/(.+)$/u.exec(url)
    if (match === null || !peoplePackages.includes(match[1] ?? '') || declarations.has(match[2] ?? '')) return []
    return [`${match[1]}/src/${match[2]} (imported by ${from.replace(/^.*\/(plugins|packages)\//u, '$1/')})`]
  })

/** Boots the runtime on `home` in a process of its own, under the probe that lists every module it evaluates. */
const bootClosure = (home: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const probe = path.join(import.meta.dirname, 'boot-closure-probe.ts')
      const child = yield* spawner.spawn(
        ChildProcess.make('node', [probe, home], { cwd: path.join(import.meta.dirname, '..'), extendEnv: true, stdin: 'ignore' }),
      )
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode],
        { concurrency: 'unbounded' },
      )
      assert.strictEqual(Number(exitCode), 0, `the probe failed: ${stderr}`)
      const line = stdout.split('\n').find(each => each.startsWith('boot-closure\t'))
      assert.isDefined(line, `the probe printed no boot-closure line: ${stdout}`)
      return yield* Schema.decodeUnknownEffect(Closure)(line?.slice('boot-closure\t'.length))
    }),
  )

// Two runtime boots, each in a fresh node process: tens of seconds on a loaded machine.
const boots = 120_000

/**
 * The solo boot closure (multiplayer M55, plans/work/solo-and-team.md gate 2): a home nobody shares loads no people
 * built-in, and must not evaluate their code either, since "solo costs nothing" is about what runs, not only what is
 * listed. The probe records every module Node evaluated; a people package may only have its declarations read. A home
 * that shares is the control: the same probe sees the members plugin's own code, so the solo answer is not an empty trace.
 */
describe('a solo boot evaluates no people module', () => {
  it.live(
    'a fresh home loads web-auth and agent-mail but no module of members, invites, comments, presence, multiplayer, share links or team past its declaration',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-boot-closure-' })
        const solo = path.join(root, 'solo')
        yield* fs.makeDirectory(solo, { recursive: true })

        const closure = yield* bootClosure(solo)
        const sets = profileSets(yield* distributionBuiltins())
        for (const id of sets.solo) assert.notInclude(closure.builtins, id, `solo leaves ${id} off`)
        // What the team set says it turns on is news to a solo home: nothing a solo boot already loads (M55 review).
        for (const id of sets.team) assert.notInclude(closure.builtins, id, `team lists ${id}, which solo already loads`)
        // D137: sign-in and agent mail serve one person too, so they stay in the solo set; loading them reaches no people code.
        assert.includeMembers([...closure.builtins], ['web-auth', 'agent-mail'])
        assert.deepStrictEqual(peopleCode(closure.loaded), [], 'a solo boot evaluated people code')

        const shared = path.join(root, 'shared')
        yield* fs.makeDirectory(shared, { recursive: true })
        yield* fs.writeFileString(path.join(shared, 'config.json'), JSON.stringify({ sharing: true }))
        const control = yield* bootClosure(shared)
        assert.includeMembers([...control.builtins], ['members', 'invites', 'comments'])
        assert.isTrue(
          peopleCode(control.loaded).some(each => each.startsWith('members/src/plugin.ts')),
          'the probe sees people code once the home shares',
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    boots,
  )
})
