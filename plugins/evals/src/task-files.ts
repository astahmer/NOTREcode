import { Effect, type FileSystem, Option, type Path, Schema, Struct } from 'effect'
import * as Digest from 'effect/crypto/Digest'
import { EvalTask, type EvalTaskEntry, type SkippedFile } from './options.ts'

/**
 * One eval task as a file, `<name>.eval.json`: the task's fields without `id` (the file name is the id), plus `fixture`,
 * a directory beside the file whose files start the workspace (`files` wins on a shared path). Data, not code: any
 * channel lists, hashes and writes it, and a project versions its evals with the roles and skills they test.
 */
const EvalFile = Schema.Struct({
  ...EvalTask.fields,
  id: Schema.optionalKey(EvalTask.fields.id),
  fixture: Schema.optionalKey(
    Schema.NonEmptyString.annotate({ description: 'A folder beside the file, inside the evals folder, whose files start the workspace.' }),
  ),
})
const decodeFile = Schema.decodeUnknownEffect(Schema.fromJsonString(EvalFile))
const encodeTask = Schema.encodeSync(Schema.fromJsonString(EvalTask))

const suffix = '.eval.json'

/**
 * The task set: `builtin` first, then every `<name>.eval.json` of each directory in order, a later id replacing an
 * earlier one (installation, then project). A file that does not decode is skipped with the reason, never fatal.
 */
export const loadTaskFiles = (input: {
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
  readonly directories: ReadonlyArray<string>
  readonly builtin?: ReadonlyArray<EvalTask>
}) =>
  Effect.gen(function* () {
    const fs = input.fs
    const path = input.path
    const digest = yield* Digest.Digest
    const encoder = new TextEncoder()
    const entryOf = (task: EvalTask, source: string) =>
      Effect.map(digest.digestHex(Digest.sha256, encoder.encode(encodeTask(task))), (hash): EvalTaskEntry => ({ task, source, hash }))

    const fixtureFiles = (root: string) =>
      Effect.gen(function* () {
        const names = yield* fs.readDirectory(root, { recursive: true })
        const read = yield* Effect.forEach([...names].sort(), name =>
          Effect.gen(function* () {
            const file = path.join(root, name)
            return (yield* fs.stat(file)).type === 'File' ? [[name.split(path.sep).join('/'), yield* fs.readFileString(file)] as const] : []
          }),
        )

        return Object.fromEntries(read.flat())
      })

    const readOne = (directory: string, name: string) =>
      Effect.gen(function* () {
        const file = path.join(directory, name)
        const decoded = yield* Effect.result(Effect.flatMap(fs.readFileString(file), decodeFile))
        if (decoded._tag === 'Failure') return { _tag: 'Skipped' as const, file, reason: `not a valid eval task: ${decoded.failure.message}` }
        const id = name.slice(0, -suffix.length)
        const read = decoded.success
        if (read.id !== undefined && read.id !== id)
          return { _tag: 'Skipped' as const, file, reason: `its id ${read.id} differs from its file name: rename one` }
        const fixtureRoot = read.fixture === undefined ? undefined : path.resolve(directory, read.fixture)
        if (fixtureRoot !== undefined && !fixtureRoot.startsWith(`${path.resolve(directory)}${path.sep}`))
          return { _tag: 'Skipped' as const, file, reason: `its fixture ${read.fixture} is outside ${directory}: keep fixtures beside the task files` }
        const fixture = fixtureRoot === undefined ? Option.some({}) : yield* Effect.option(fixtureFiles(fixtureRoot))

        if (Option.isNone(fixture)) return { _tag: 'Skipped' as const, file, reason: `its fixture ${read.fixture} cannot be read: create the folder` }
        const task: EvalTask = { ...Struct.omit(read, ['fixture']), id, files: { ...fixture.value, ...read.files } }
        return { _tag: 'Task' as const, entry: yield* entryOf(task, file) }
      })

    const builtin = yield* Effect.forEach(input.builtin ?? [], task => entryOf(task, 'built-in'))
    const read = yield* Effect.forEach(input.directories, directory =>
      Effect.flatMap(fs.readDirectory(directory).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => [])), names =>
        Effect.forEach([...names].filter(each => each.endsWith(suffix)).sort(), name => readOne(directory, name)),
      ),
    )

    // Directories in order, so a later one (the project) replaces an earlier one's task of the same id.
    const byId = new Map(builtin.map(entry => [entry.task.id, entry]))
    const skipped: Array<typeof SkippedFile.Type> = []
    for (const each of read.flat()) {
      if (each._tag === 'Skipped') skipped.push({ file: each.file, reason: each.reason })
      else byId.set(each.entry.task.id, each.entry)
    }
    return { tasks: [...byId.values()], skipped }
  }).pipe(Effect.provide(Digest.layerWebCrypto))

/** What `evals.new` writes: a task that runs dry at once (its script), to edit into the real one. */
export const scaffoldOf = (name: string) =>
  `${JSON.stringify(
    {
      title: `What ${name} asks the agent to do`,
      prompt: ['The prompt the agent gets. Use one string per line.', 'Name the files to change and what must stay as it is.'],
      files: { 'README.md': '# Demo\n' },
      scorers: [
        { type: 'file-contains', path: 'README.md', text: 'Usage' },
        { type: 'command', run: 'test -f README.md' },
        { type: 'judge', rubric: ['The README explains how to use the demo in one short section.', 'Nothing unrelated changed.'], files: ['README.md'] },
      ],
      threshold: 0.8,
      tokenGuess: { input: 20_000, output: 1_000 },
      script: [
        { toolCalls: [{ id: 'c1', name: 'shell_run', params: { command: "printf '\\n## Usage\\n\\nRun the demo.\\n' >> README.md" } }] },
        { text: ['Added a Usage section to README.md.'] },
      ],
    },
    null,
    2,
  )}\n`
