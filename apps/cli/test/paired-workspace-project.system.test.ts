import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Layer, Option, Path, Schema, type Scope, Stream } from 'effect'
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { type CliResult, runCliIn, startCli } from '@notrecode/cli-testing'
import { scratch, type Scratch } from '@notrecode/cli-testing/scratch'

/**
 * Which project `notre workspaces create` and `notre workspaces recipe` act on when the caller names none, proved the way the
 * bug reached a person: a paired machine whose own checkout is a different repository from the one `notre serve` runs on.
 *
 * Both installations are real and separate (`scratch` twice): the host serves its own repository beside its own home, the
 * paired machine has a checkout with its own base and its own recipe markers. Sending the client's directory to the
 * server reads as "same repository" in a test that shares one checkout, which is exactly why this one does not: a
 * workspace created from the paired machine has to land on the host's project, and nothing may appear beside the
 * client's.
 */

const jjEnvironment = { JJ_USER: 'Notrecode Test', JJ_EMAIL: 'test@notrecode.local' }

const jj = (args: ReadonlyArray<string>, cwd: string) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const child = yield* spawner.spawn(ChildProcess.make('jj', [...args], { cwd, env: jjEnvironment, extendEnv: true }))
        const [stderr, exitCode] = yield* Effect.all([Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode], { concurrency: 'unbounded' })
        if (exitCode !== 0) return yield* Effect.fail(new Error(`jj ${args.join(' ')} failed in ${cwd}: ${stderr}`))
      }),
    )
  })

/**
 * A real JJ repository with `main` on its base revision, an empty working copy on top, and the marker the recipe of this
 * project names: `setup` echoes `<marker>-setup` and nothing else, so the recipe a caller reads says which project
 * answered without running anything. The copy rule matches the ignored `<marker>-marker.txt`, which is the one sort of
 * file a jj repository leaves untracked and which is not a secret.
 */
const initRepo = (root: string, marker: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    yield* fs.makeDirectory(root, { recursive: true })
    yield* jj(['git', 'init'], root)
    // The marker is ignored, which is what makes it untracked in a jj repository: jj snapshots everything it is not told
    // to leave alone, so an ignored local file is the one a recipe's copy rule can carry.
    yield* fs.writeFileString(path.join(root, '.gitignore'), `${marker}-marker.txt\n`)
    yield* fs.writeFileString(path.join(root, `${marker}.txt`), `${marker} project\n`)
    yield* jj(['describe', '-m', `${marker} base`], root)
    yield* jj(['bookmark', 'create', 'main', '-r', '@'], root)
    yield* jj(['new'], root)
    yield* fs.writeFileString(path.join(root, `${marker}-marker.txt`), `${marker} marker\n`)
    yield* fs.makeDirectory(path.join(root, '.notrecode'), { recursive: true })
    yield* fs.writeFileString(
      path.join(root, '.notrecode', 'workspace.json'),
      JSON.stringify({ setup: [`echo ${marker}-setup`], copy: [`${marker}-marker.txt`] }),
    )
  })

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | HttpClient.HttpClient | Scope.Scope>, timeout: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer))), timeout)

const notre = (dirs: Scratch, args: ReadonlyArray<string>, env: Readonly<Record<string, string>> = {}) =>
  runCliIn({ home: dirs.home, project: dirs.project, args, env })

const Created = Schema.fromJsonString(Schema.Struct({ id: Schema.String }))
const Workspace = Schema.fromJsonString(
  Schema.Struct({ thread: Schema.String, project: Schema.String, name: Schema.String, path: Schema.String, base: Schema.String }),
)
const Recipe = Schema.fromJsonString(
  Schema.Struct({ project: Schema.String, setup: Schema.Array(Schema.String), files: Schema.Array(Schema.String), workspace: Schema.NullOr(Schema.String) }),
)

const decode = <A>(schema: Schema.Codec<A, unknown>, result: CliResult): A => Schema.decodeUnknownSync(schema)(result.stdout)

/** What a command refused with, in the words it would print: the message, then the one step it names. */
const refusal = (result: CliResult) => `${result.failure?.message ?? ''} ${result.failure?.hint ?? ''}`

/** The credential values both installations store: the host's owner, and the narrow one a `@default` server accepts. */
const ownerToken = 'owner-token-3a91'
const guestToken = 'guest-token-6f24'

/** One `POST /invoke/<operation>` as the named credential, which is how a narrowed client reaches a served installation. */
const post = (url: string, body: Schema.Json, bearer: string) =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient
    const request = HttpClientRequest.post(url).pipe(
      HttpClientRequest.bodyText(JSON.stringify(body), 'application/json'),
      HttpClientRequest.setHeader('authorization', `Bearer ${bearer}`),
    )
    const response = yield* client.execute(request)

    return { status: response.status, body: yield* response.text }
  }).pipe(Effect.orDie)

/**
 * Two installations on this machine: the host `notre serve` runs on, and a paired machine with its own home and its own
 * checkout. Both keep their secrets in the home's own 0600 files, never this machine's keyring. The host serves the
 * groups these commands belong to (`@default`, `@ui`, `@admin`), because the credential a pairing mints carries the
 * server's own exposure and never the owner's extra grant.
 */
const paired = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const host = yield* scratch
  const client = yield* scratch
  yield* initRepo(host.project, 'host')
  yield* initRepo(client.project, 'client')
  // A second repository on the host, named only by the thread that records it: the rung between "the caller named a
  // path" and "the installation's own default".
  const recorded = path.join(host.root, 'recorded')
  yield* initRepo(recorded, 'recorded')

  // The owner's own credential, under the reference `notre serve` mints for itself: its value lives in the home's 0600
  // secrets directory, never in this machine's keyring and never in the config document.
  yield* fs.makeDirectory(path.join(host.home, 'secrets'), { recursive: true, mode: 0o700 })
  yield* fs.writeFileString(path.join(host.home, 'secrets', 'SERVER_OWNER'), `${ownerToken}\n`, { mode: 0o600 })
  yield* fs.writeFileString(
    path.join(host.home, 'config.json'),
    JSON.stringify({
      plugins: { builtin: { 'secret-stores': { config: { writeTo: 'file' } } } },
      server: {
        tokens: [{ token: 'secret:SERVER_OWNER', participant: { id: 'host', kind: 'human' } }],
        expose: ['@default', '@ui', '@admin'],
      },
    }),
  )

  // The host trusts both repositories a call here can land in, so their recipes report the setup command they declare
  // instead of withholding it.
  for (const project of [host.project, recorded]) {
    const trusted = yield* runCliIn({ home: host.home, project, args: ['trust', '--yes'] })
    assert.isTrue(trusted.success, `notre trust --yes in ${project}: ${trusted.output}`)
  }

  const server = yield* startCli({ home: host.home, project: host.project, args: ['serve', '--port', '0'] })
  // A boot that refuses prints its reason on stderr and returns: waiting on the address alone would hang the file.
  const ready = yield* Effect.race(server.nextLine.pipe(Effect.map(Option.some)), server.done.pipe(Effect.map(() => Option.none<string>())))
  assert.isTrue(Option.isSome(ready), `notre serve printed no address: ${yield* server.stderr}`)
  const url = Option.getOrThrow(ready)
  yield* Effect.addFinalizer(() => server.stop)
  // The pairing `notre servers add` records: one `paired-servers.servers` entry and the token it names, in this home's own 0600
  // secret file. Written here rather than redeemed from a one-time code, so this file proves the workspace commands and
  // not the login exchange, which `servers add`'s own test covers.
  yield* fs.writeFileString(
    path.join(client.home, 'config.json'),
    JSON.stringify({
      plugins: {
        builtin: {
          'secret-stores': { config: { writeTo: 'file' } },
          'paired-servers': { config: { servers: [{ name: 'vps', url, token: 'secret:VPS' }] } },
        },
      },
    }),
  )
  yield* fs.makeDirectory(path.join(client.home, 'secrets'), { recursive: true, mode: 0o700 })
  yield* fs.writeFileString(path.join(client.home, 'secrets', 'VPS'), `${ownerToken}\n`, { mode: 0o600 })

  return { host, client, recorded, url, fs, path }
})

describe('a paired CLI defaults on the host that owns the thread', () => {
  live(
    'create and recipe name the host repository, take the project a thread records, and never read the client directory',
    () =>
      Effect.gen(function* () {
        const { host, client, recorded, fs, path } = yield* paired

        // The thread the host owns: filed under the host's own project, because `notre threads new` ran in the host home.
        const createdThread = yield* notre(host, ['threads', 'new', 'host workspace', '--json'])
        assert.isTrue(createdThread.success, createdThread.output)
        const thread = decode(Created, createdThread).id

        // A preview from the paired machine. The recipe's setup command and copied file are the values that only an
        // owner read carries, and both markers say which repository answered.
        const preview = yield* notre(client, ['workspaces', 'recipe', '--server', 'vps', '--json'])
        assert.isTrue(preview.success, `notre workspaces recipe --server vps: ${preview.output}`)
        const hostRecipe = decode(Recipe, preview)
        assert.strictEqual(hostRecipe.project, host.project, 'the preview names the repository the host serves')
        assert.deepStrictEqual(hostRecipe.setup, ['echo host-setup'], 'the host recipe answered, not the client’s')
        assert.deepStrictEqual(hostRecipe.files, ['host-marker.txt'], 'the host project’s copy rule matched')

        // A preview on the host itself reads the same thing: the default is one project, whichever machine asks.
        const onHost = yield* notre(host, ['workspaces', 'recipe', '--json'])
        assert.isTrue(onHost.success, onHost.output)
        assert.deepStrictEqual(decode(Recipe, onHost), hostRecipe, 'a local preview and a paired one agree')

        // The create: no `--project`, so the host decides. A workspace beside the client's checkout is the bug.
        const created = yield* notre(client, ['workspaces', 'create', thread, '--server', 'vps', '--json'])
        assert.isTrue(created.success, `notre workspaces create --server vps: ${created.output}`)
        const workspace = decode(Workspace, created)
        assert.strictEqual(workspace.project, host.project, 'the workspace branches the host repository')
        assert.strictEqual(workspace.path, path.join(path.dirname(host.project), `${path.basename(host.project)}-threads`, `thread-${thread}`))
        assert.strictEqual(workspace.base, 'main')
        assert.isTrue(yield* fs.exists(path.join(workspace.path, 'host.txt')), 'the workspace holds the host project’s own base')
        assert.isFalse(yield* fs.exists(path.join(workspace.path, 'client.txt')), 'never the client’s checkout')
        assert.isFalse(
          yield* fs.exists(path.join(path.dirname(client.project), `${path.basename(client.project)}-threads`)),
          'nothing was created beside the client',
        )

        // The rung between an explicit path and the installation default: the project the thread itself recorded.
        const elsewhere = yield* notre(host, ['threads', 'new', 'recorded project', '--project', recorded, '--json'])
        assert.isTrue(elsewhere.success, elsewhere.output)
        const recordedThread = decode(Created, elsewhere).id
        const onRecorded = yield* notre(client, ['workspaces', 'create', recordedThread, '--server', 'vps', '--json'])
        assert.isTrue(onRecorded.success, `notre workspaces create on a thread that records its project: ${onRecorded.output}`)
        assert.strictEqual(decode(Workspace, onRecorded).project, recorded, 'a thread that records a project is created there')
        assert.strictEqual(decode(Workspace, onRecorded).path, path.join(recorded, '..', 'recorded-threads', `thread-${recordedThread}`))
      }),
    // Two jj repositories plus one `notre serve`, a pairing and three workspace creations on real `jj`.
    180_000,
  )

  live(
    'an explicit --project is a path on the machine that runs the call, and a missing one changes nothing there',
    () =>
      Effect.gen(function* () {
        const { host, client, recorded, fs, path } = yield* paired

        // The same explicit path, once executed on the host and once sent from the paired machine: identical answers,
        // because the path names a directory on the machine that runs the call.
        const first = yield* notre(host, ['threads', 'new', 'explicit here', '--json'])
        const second = yield* notre(client, ['threads', 'new', 'explicit there', '--server', 'vps', '--json'])
        assert.isTrue(first.success && second.success, `${first.output}${second.output}`)
        const here = yield* notre(host, ['workspaces', 'create', decode(Created, first).id, '--project', recorded, '--json'])
        assert.isTrue(here.success, `notre workspaces create --project on the host: ${here.output}`)
        const there = yield* notre(client, ['workspaces', 'create', decode(Created, second).id, '--server', 'vps', '--project', recorded, '--json'])
        assert.isTrue(there.success, `notre workspaces create --project over the pairing: ${there.output}`)
        const [local, remote] = [decode(Workspace, here), decode(Workspace, there)]
        assert.strictEqual(remote.project, local.project, 'the same explicit path names the same project on the host')
        assert.strictEqual(remote.base, local.base)
        assert.strictEqual(path.dirname(path.dirname(remote.path)), path.dirname(path.dirname(local.path)))

        // The recipe takes the same flag: an explicit project previews that project, whichever machine asks.
        const previewed = yield* notre(client, ['workspaces', 'recipe', '--server', 'vps', '--project', recorded, '--json'])
        assert.isTrue(previewed.success, previewed.output)
        assert.deepStrictEqual(decode(Recipe, previewed).setup, ['echo recorded-setup'], 'the explicit project’s recipe answered')

        // A relative path is meaningless on the other machine: refused there, with the absolute one it wants instead.
        const relative = yield* notre(client, ['workspaces', 'create', decode(Created, second).id, '--server', 'vps', '--project', 'recorded'])
        assert.isFalse(relative.success, 'a relative --project is refused rather than resolved against the server’s own directory')
        assert.include(refusal(relative), 'not an absolute path')

        // A path that does not exist on the host refuses, names `--project`, and creates nothing anywhere: the thread
        // named here is fresh, so the refusal is the missing project and never an existing workspace.
        const pending = yield* notre(host, ['threads', 'new', 'no project there', '--json'])
        assert.isTrue(pending.success, pending.output)
        const missing = path.join(host.root, 'no-such-project')
        const absent = yield* notre(client, ['workspaces', 'create', decode(Created, pending).id, '--server', 'vps', '--project', missing])
        assert.isFalse(absent.success, 'a missing explicit project is refused: the host has no repository there')
        assert.include(refusal(absent), missing, 'the refusal names the path the host does not have')
        assert.isFalse(yield* fs.exists(missing), 'no folder was created for the missing path')
        assert.isFalse(yield* fs.exists(`${missing}-threads`), 'and no workspace beside it')
        const listed = yield* notre(client, ['workspaces', 'list', '--server', 'vps', '--json'])
        assert.isTrue(listed.success, listed.output)
        assert.notInclude(listed.stdout, decode(Created, pending).id, 'the refused call recorded no workspace for that thread')

        // No `--project` on an installation whose own root is not a repository: nothing can be read there, so the refusal
        // names the flag instead of guessing at a directory beside it.
        const bare = path.join(client.root, 'bare')
        yield* fs.makeDirectory(bare, { recursive: true })
        const nowhere = yield* runCliIn({ home: client.home, project: bare, args: ['workspaces', 'recipe'] })
        assert.isFalse(nowhere.success, 'a preview with no project to read is refused')
        assert.include(refusal(nowhere), '--project', 'the refusal names the flag that names a project on this machine')
        assert.isFalse(yield* fs.exists(`${bare}-threads`), 'and nothing was created beside it')
      }),
    180_000,
  )

  live(
    'a narrowed token cannot read the recipe values it is not exposed to',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        // A second host, serving `@default` and `@ui` — everything a paired client and a full page carry — and not the
        // group the recipe belongs to. Nothing here needs a repository or a pairing: the transport is the subject.
        const dirs = yield* scratch
        yield* fs.makeDirectory(path.join(dirs.home, 'secrets'), { recursive: true, mode: 0o700 })
        yield* fs.writeFileString(path.join(dirs.home, 'secrets', 'GUEST'), `${guestToken}\n`, { mode: 0o600 })
        yield* fs.writeFileString(
          path.join(dirs.home, 'config.json'),
          JSON.stringify({
            plugins: { builtin: { 'secret-stores': { config: { writeTo: 'file' } } } },
            server: { tokens: [{ token: 'secret:GUEST', participant: { id: 'guest', kind: 'human' } }], expose: ['@default', '@ui'] },
          }),
        )
        const server = yield* startCli({ home: dirs.home, project: dirs.project, args: ['serve', '--port', '0'] })
        const ready = yield* Effect.race(server.nextLine.pipe(Effect.map(Option.some)), server.done.pipe(Effect.map(() => Option.none<string>())))
        assert.isTrue(Option.isSome(ready), `notre serve printed no address: ${yield* server.stderr}`)
        const url = Option.getOrThrow(ready)
        yield* Effect.addFinalizer(() => server.stop)

        // The recipe carries the environment values and the file paths of a workspace, so it stays an owner read: the
        // groups a paired client and a full page carry reach the thread and workspace rows but not the recipe's values.
        const guest = yield* post(`${url}/invoke/workspaces.recipe`, { thread: 'preview' }, guestToken)
        assert.strictEqual(guest.status, 403, guest.body)
        assert.include(guest.body, 'not exposed', 'a narrow credential learns nothing about the group it is missing')
        const allowed = yield* post(`${url}/invoke/workspaces.list`, {}, guestToken)
        assert.strictEqual(allowed.status, 200, 'the same credential still reads what every paired client reads')
      }),
    180_000,
  )
})
