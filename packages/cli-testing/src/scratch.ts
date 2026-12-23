import { Clock, Effect, FileSystem, Option, Path, Schema, type Scope } from 'effect'
import { expect } from 'vitest'
import { runCliIn } from './boot.ts'

/** A fresh installation home and project directory, both temporary; the caller scopes it. */
export interface Scratch {
  readonly root: string
  readonly home: string
  readonly project: string
  readonly file: (name: string) => string
  readonly write: (name: string, text: string) => Effect.Effect<void, unknown>
  readonly writeFile: (path: string, text: string) => Effect.Effect<void, unknown>
  readonly read: (name: string) => Effect.Effect<string, unknown>
}

/** A scratch home whose detached supervisor outlived it: the teardown says which home, the test can stop it by hand. */
class ScratchSupervisorStuck extends Schema.TaggedError<ScratchSupervisorStuck>()('ScratchSupervisorStuck', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/**
 * The test file that made a scratch home: the path vitest reports for the running test, else the harness (a helper that
 * builds one outside a test, where nothing names a file). A scratch home is made inside a test body or its suite, so a
 * home a crashed worker leaves behind names the file that leaked it.
 */
const testFileOf = (): string => {
  const testPath = expect.getState().testPath

  return typeof testPath === 'string' && testPath !== '' ? testPath : 'packages/cli-testing/src/scratch.ts'
}

/**
 * Records the scratch home in its own ownership ledger (`<home>/leftovers/owners.json`), before a command can use it: a
 * home a crashed worker leaves behind is exactly the directory nobody comes back for, and `leftovers.list` names it from
 * this row — the test file that made it, the worker's pid, and the marker file inside the root that removal proves
 * before deleting anything. The fields are the ones that operation writes (`plugins/leftovers/src/contracts.ts`
 * `OwnedInput`), so a preview and a removal read the row unchanged.
 */
const recordScratchHome = Effect.fn('scratch home record')(function* (deps: {
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
  readonly root: string
  readonly home: string
}) {
  const now = yield* Clock.currentTimeMillis
  const id = `owned:scratch/${deps.root}`
  const file = deps.path.join(deps.home, 'leftovers', 'owners.json')
  const marker = deps.path.join(deps.root, '.notrecode-owned')
  const existing: ReadonlyArray<unknown> = yield* deps.fs.readFileString(file).pipe(
    Effect.map(text =>
      Option.getOrElse(Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.Unknown)))(text), (): ReadonlyArray<unknown> => []),
    ),
    Effect.catch(() => Effect.succeed<ReadonlyArray<unknown>>([])),
  )
  const record = {
    id,
    kind: 'scratch',
    key: deps.root,
    title: 'test scratch home',
    detail: `the temporary home ${deps.home} a test made`,
    startedAt: now,
    owner: { thread: null, by: { id: testFileOf(), kind: 'test' }, test: true, pid: process.pid, since: now },
    pid: null,
    command: null,
    path: deps.root,
    marker,
  }
  yield* deps.fs.makeDirectory(deps.path.dirname(file), { recursive: true })
  yield* deps.fs.writeFileString(marker, `${id}\n`)
  const temporary = `${file}.tmp`
  yield* deps.fs.writeFileString(temporary, `${JSON.stringify([record, ...existing], null, 2)}\n`)
  yield* deps.fs.rename(temporary, file)
})

/** A fresh installation home and project directory, both temporary; the caller scopes it. */
export const scratch: Effect.Effect<Scratch, unknown, FileSystem.FileSystem | Path.Path | Scope.Scope> = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  // Canonical, so the root a recording replaces is the path a command prints: macOS keeps its temp directories under
  // `/var`, which links to `/private/var`, and `notre trust status` prints the project's canonical path.
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-cli-' }))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  yield* fs.makeDirectory(home, { recursive: true })
  yield* fs.makeDirectory(project, { recursive: true })
  yield* recordScratchHome({ fs, path, root, home })
  // Registered after the temporary root, so it runs before the removal: a command that lists or starts a process spawns
  // the home's detached supervisor, which outlives that command and keeps writing under `processes/` while the root is
  // removed (ENOTEMPTY). The shutdown answers once that supervisor exited and released its registration and lock.
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      if (!(yield* fs.exists(path.join(home, 'processes', 'supervisor.json')).pipe(Effect.orElseSucceed(() => false)))) return
      const stopped = yield* runCliIn({ home, project, args: ['processes', 'shutdown', '--yes'] })
      if (!stopped.success)
        return yield* Effect.die(
          new ScratchSupervisorStuck({
            message: `the scratch supervisor did not stop: ${stopped.output}`,
            hint: `Stop it yourself (\`NOTRECODE_HOME=${home} notre processes shutdown --yes\`) before the temporary root is removed.`,
          }),
        )
    }),
  )

  return {
    root,
    home,
    project,
    file: name => path.join(project, name),
    write: (name, text) => fs.writeFileString(path.join(project, name), text),
    writeFile: (target, text) => fs.writeFileString(target, text),
    read: name => fs.readFileString(path.join(project, name)),
  }
})

/**
 * A scripted model for one test: `turns` (or the JSON text a test already built) written to `name` in the scratch
 * project, as the environment a run takes (`NOTRECODE_SCRIPTED_MODEL`). `turns.json` is the name every copy of this
 * recipe used; a test that needs a second script names it.
 */
export const withScript = Effect.fn('script write')(function* (
  dirs: Pick<Scratch, 'file' | 'writeFile'>,
  turns: ReadonlyArray<unknown> | string,
  name = 'turns.json',
) {
  const file = dirs.file(name)
  yield* dirs.writeFile(file, typeof turns === 'string' ? turns : JSON.stringify(turns))

  return { NOTRECODE_SCRIPTED_MODEL: file }
})

/**
 * A scratch home that shares (`sharing: true`), as after the first Share: members, invitations, comments and drafts
 * load though one person uses it. A fresh home is solo and leaves them off (multiplayer M34).
 */
export const sharingScratch = Effect.gen(function* () {
  const path = yield* Path.Path
  const dirs = yield* scratch
  yield* dirs.writeFile(path.join(dirs.home, 'config.json'), `${JSON.stringify({ sharing: true })}\n`)

  return dirs
})
