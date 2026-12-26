import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { builtCli, runNotre, spawnNode } from '@notrecode/cli-testing/served'
import { makeApprovalGrants } from '@notrecode/runs'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Effect, FileSystem, Option, Path, Ref, Schema, Stream } from 'effect'

/**
 * The built `notre` boots only the plugins its generated tables name for a command, and a source run boots them all: what
 * only a person may do is refused from the bundle too, in the command's own process and through a running server.
 */
const Created = Schema.fromJsonString(Schema.Struct({ id: Schema.String }))
const Allowed = Schema.fromJsonString(Schema.Struct({ standing: Schema.Array(Schema.Struct({ id: Schema.String, call: Schema.String })) }))

const personOnly: ReadonlyArray<ReadonlyArray<string>> = [
  ['profiles', 'use', 'open'],
  ['profiles', 'remove', 'open', '--yes'],
  ['config', 'set', 'approvals.mode', 'full-access'],
  ['config', 'set', 'profile.default', 'open'],
  ['config', 'set', 'tools.enabled', 'false'],
  ['approvals', 'set-mode', 'any', '--level', 'thread', '--mode', 'full-access'],
  ['plugins', 'disable', 'tools', '--with-dependents'],
  ['trust', 'revoke', '--yes'],
  ['approvals', 'take-back', 'answer-any'],
  // `notre runs approve` reads the run before it answers, so a run that is absent never reaches the refusal.
  ['ops', 'run', 'runs.approve', '{"runId":"00000000-0000-4000-8000-000000000000"}'],
  ['ops', 'run', 'runs.decideMany', '{"decisions":[]}'],
  ['ops', 'run', 'installation.restore', '{"archive":"/absent","confirm":true}'],
]

const scene = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const home = yield* Effect.flatMap(fs.makeTempDirectoryScoped({ prefix: 'person-only-' }), fs.realPath)
  const config = path.join(home, 'config.json')
  yield* fs.writeFileString(config, JSON.stringify({ approvals: { mode: 'ask' } }))
  yield* fs.makeDirectory(path.join(home, 'profiles'))
  yield* fs.writeFileString(
    path.join(home, 'profiles', 'open.json'),
    JSON.stringify({ format: 'notrecode.profile', version: 1, name: 'open', config: { approvals: { mode: 'full-access' } } }),
  )
  const bundle = yield* builtCli
  // A turn of another home is nobody here, so the one this suite itself may run in counts as a person.
  const nobody = { NOTRE_HOME: path.join(home, 'elsewhere'), NOTRECODE_PROJECT: home }
  const person = (args: ReadonlyArray<string>) => runNotre({ bundle, home, cwd: home, env: nobody, args })
  const made = yield* person(['ops', 'run', 'threads.create', '{"title":"mine"}'])
  assert.strictEqual(made.code, 0, made.stderr)
  const thread = (yield* Schema.decodeUnknownEffect(Created)(made.stdout)).id
  const agent = (args: ReadonlyArray<string>) =>
    runNotre({ bundle, home, cwd: home, env: { ...nobody, NOTRE_THREAD_ID: thread, NOTRE_AGENT_ID: 'agent:default', NOTRE_HOME: home }, args })

  const keepsAnswer = (call: string) =>
    Effect.flatMap(makeApprovalGrants, grants => grants.keep([thread, call, 'local'].join('\u0000'), 'local')).pipe(
      Effect.provide(SqlitePlatform.node({ filename: path.join(home, 'data', 'notrecode.sqlite') })),
    )

  return { agent, bundle, config, home, keepsAnswer, nobody, person }
})

type Scene = Effect.Success<typeof scene>

const refusesTheAgent = Effect.fn('agent refused')(function* ({ agent, config }: Scene, server: ReadonlyArray<string> = []) {
  const fs = yield* FileSystem.FileSystem
  const before = yield* fs.readFileString(config)
  const missed: Array<string> = []
  for (const args of personOnly) {
    const tried = yield* agent([...args, ...server])
    const said = `notre ${[...args, ...server].join(' ')} → ${tried.code}\n${tried.stdout}${tried.stderr}`
    // The caller check of a server answers some of them before the guard does, in its own words.
    const refused = tried.code !== 0 && /only (?:a person|the owner in person)/iu.test(said)
    if (!refused || (yield* fs.readFileString(config)) !== before) missed.push(said)
  }
  assert.deepStrictEqual(missed, [])
})

const letsThePerson = Effect.fn('person allowed')(function* ({ config, person }: Scene, server: ReadonlyArray<string> = []) {
  const fs = yield* FileSystem.FileSystem
  const used = yield* person(['profiles', 'use', 'open', ...server])
  assert.strictEqual(used.code, 0, `${used.stdout}${used.stderr}`)
  assert.include(yield* fs.readFileString(config), '"open"')
})

/** The owner reads what they allowed and takes it back from the command line. */
const takesBack = Effect.fn('owner takes back')(function* ({ keepsAnswer, person }: Scene, server: ReadonlyArray<string> = []) {
  yield* keepsAnswer('notes.add')
  const standing = Effect.gen(function* () {
    const listed = yield* person(['approvals', 'allowed', '--json', ...server])
    assert.strictEqual(listed.code, 0, `${listed.stdout}${listed.stderr}`)

    return (yield* Schema.decodeUnknownEffect(Allowed)(listed.stdout)).standing
  })
  const [answer] = yield* standing
  assert.strictEqual(answer?.call, 'notes.add')
  const taken = yield* person(['approvals', 'take-back', answer?.id ?? '', ...server])
  assert.strictEqual(taken.code, 0, `${taken.stdout}${taken.stderr}`)
  assert.deepStrictEqual(yield* standing, [])
})

describe('the built notre, started by an agent', () => {
  it.live(
    'refuses what only a person may do, and does it for a person',
    () =>
      Effect.gen(function* () {
        const at = yield* scene
        yield* refusesTheAgent(at)
        const normal = yield* at.agent(['config', 'set', 'tools.shellMaxBackgroundJobs', '8'])
        assert.notMatch(`${normal.stdout}${normal.stderr}`, /only a person/iu)
        yield* takesBack(at)
        yield* letsThePerson(at)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // The run's bundle (another file may be building it) and eighteen starts of it.
    180_000,
  )

  it.live(
    'refuses it through a running server too',
    () =>
      Effect.gen(function* () {
        const at = yield* scene
        const fs = yield* FileSystem.FileSystem
        // `notre serve` refuses the installation home as its project.
        const project = yield* Effect.flatMap(fs.makeTempDirectoryScoped({ prefix: 'person-only-project-' }), fs.realPath)
        const serve = yield* spawnNode({
          args: [at.bundle, 'serve', '--no-hot', '--port', '0'],
          cwd: project,
          env: {
            ...at.nobody,
            NOTRECODE_PROJECT: project,
            PATH: globalThis.process.env['PATH'] ?? '',
            HOME: at.home,
            NOTRECODE_HOME: at.home,
            NOTRECODE_OPEN: '0',
          },
        })
        const said = yield* Ref.make('')
        yield* serve.stderr.pipe(
          Stream.decodeText,
          Stream.runForEach(text => Ref.update(said, all => all + text)),
          Effect.forkScoped,
        )
        const line = yield* serve.stdout.pipe(
          Stream.decodeText,
          Stream.splitLines,
          Stream.filter(line => line.startsWith('http://')),
          Stream.runHead,
          Effect.timeout('60 seconds'),
        )
        if (Option.isNone(line)) return yield* Effect.die(new Error(`notre serve exited ${yield* serve.exitCode}: ${yield* Ref.get(said)}`))
        const url = line.value
        yield* refusesTheAgent(at, ['--remote-url', url])
        yield* takesBack(at, ['--remote-url', url])
        yield* letsThePerson(at, ['--remote-url', url])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // The run's bundle (another file may be building it), a server and seventeen starts of the command.
    180_000,
  )
})
