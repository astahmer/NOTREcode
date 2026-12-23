import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Schema, type Scope } from 'effect'
import { runCliIn, startCli } from '@notrecode/cli-testing'
import { scratch } from '@notrecode/cli-testing/scratch'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

const env = { NOTRECODE_SECRET_ME: 'server-token' }

const ThreadFields = Schema.Struct({ id: Schema.String, title: Schema.String, project: Schema.NullOr(Schema.String) })
const Thread = Schema.fromJsonString(ThreadFields)

/** A home with one known server token: the same value on both sides, so `--remote-url` authenticates. */
const home = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const dirs = yield* scratch
  yield* fs.writeFileString(
    path.join(dirs.home, 'config.json'),
    JSON.stringify({ server: { tokens: [{ token: 'secret:ME', participant: { id: 'me', kind: 'human' } }] } }, null, 2),
  )

  return dirs
})

describe('a remote thread records a project on the server, never the caller’s directory', () => {
  live(
    'without --project it uses the server’s project; --project names a server path and is checked there',
    () =>
      Effect.gen(function* () {
        const server = yield* home
        const client = yield* home
        const remote = yield* startCli({ home: server.home, project: server.project, args: ['serve', '--port', '0'], env })
        const url = yield* remote.nextLine
        yield* Effect.addFinalizer(() => remote.stop)
        const notre = (args: ReadonlyArray<string>) => runCliIn({ home: client.home, project: client.project, args, env })

        // The caller's cwd is a different directory: the recorded project must be the server's, not this one.
        assert.notStrictEqual(client.project, server.project)
        const implicit = yield* notre(['threads', 'new', 'remote default', '--remote-url', url, '--json'])
        assert.isTrue(implicit.success, implicit.output)
        const created = Schema.decodeUnknownSync(Thread)(implicit.stdout)
        assert.strictEqual(created.project, server.project)

        // The text answer says which project it used and how to file it elsewhere: the caller's directory means nothing
        // on the server, and a thread under a project the caller never created is a surprise, not a default (QA #3).
        const named = yield* notre(['threads', 'new', 'remote named', '--remote-url', url])
        assert.isTrue(named.success, named.output)
        assert.include(named.output, `project ${server.project}`, 'the project it used is named')
        assert.include(named.output, 'the server', "and that it is the server's own")
        assert.include(named.output, '--project', 'with the flag that files it elsewhere')

        // An explicit path on the server is recorded as given, and checked there by the server.
        const explicit = yield* notre(['threads', 'new', 'remote explicit', '--project', server.project, '--remote-url', url, '--json'])
        assert.isTrue(explicit.success, explicit.output)
        assert.strictEqual(Schema.decodeUnknownSync(Thread)(explicit.stdout).project, server.project)

        // A path that exists here but not on the server: the server refuses with the path and the next step.
        const missing = `${server.root}/not-a-project-${WallClock.randomId()}`
        const refused = yield* notre(['threads', 'new', 'remote missing', '--project', missing, '--remote-url', url, '--json'])
        assert.isFalse(refused.success, 'a missing server path is refused')
        assert.include(refused.failure?.message ?? '', missing)
        assert.include(refused.failure?.message ?? '', 'does not exist')
        assert.include(refused.failure?.hint ?? '', 'server')

        // Nothing was created for the refused call.
        const listed = yield* runCliIn({ home: client.home, project: client.project, args: ['threads', 'list', '--remote-url', url, '--json'], env })
        assert.isTrue(listed.success, listed.output)
        const rows = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ threads: Schema.Array(ThreadFields) })))(listed.stdout).threads
        assert.deepStrictEqual(rows.map(row => row.title).sort(), ['remote default', 'remote explicit', 'remote named'])
      }),
    // One serve, then four remote commands and one read: full CLI boots on two scratch homes.
    180_000,
  )

  live(
    'a local thread still records this directory, and a local --project that does not exist is refused',
    () =>
      Effect.gen(function* () {
        const dirs = yield* home
        const local = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['threads', 'new', 'local default', '--json'] })
        assert.isTrue(local.success, local.output)
        assert.strictEqual(Schema.decodeUnknownSync(Thread)(local.stdout).project, dirs.project)
        const refused = yield* runCliIn({
          home: dirs.home,
          project: dirs.project,
          args: ['threads', 'new', 'local missing', '--project', '/does/not/exist-here'],
        })
        assert.isFalse(refused.success)
        assert.include(refused.failure?.message ?? '', '/does/not/exist-here')
      }),
    // Two CLI boots.
    60_000,
  )
})
