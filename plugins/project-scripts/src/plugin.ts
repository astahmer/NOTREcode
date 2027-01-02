import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { isLoaded, Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { processesStart, processesStop } from '@notrecode/processes/contracts'
import { threadOrProject } from '@notrecode/runtime-contracts/registered-project'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { Effect, FileSystem, Option, Path, Schema } from 'effect'
import { projectScriptsList, projectScriptsRun, projectScriptsStop, ScriptNotFound, T3JsonInvalid } from './contracts.ts'
import type { ProjectScript, ProjectScriptsOptions } from './settings.ts'
import { runProjectScriptCommand, runScriptCommand, scriptsMenu } from './ui-metadata.ts'
/** The reads `registeredProject` makes: the installation's own project and the registered ones. */
const projectReads = { info: 'runtime.info', list: 'projects.list' } as const

/**
 * `project-scripts`: the run actions a project declares, run under the process supervisor. The scripts come from the
 * plugin's settings (`notrecode`) or, when the `sources` setting turns it on, the repository's `t3.json` (`t3json`):
 * the plugin's settings for a project replace the installation's (only a trusted project's load), and a t3.json is
 * read only in a trusted project. Nothing runs on its own.
 */

/** The process a script's run is: one per script, so a second press returns the running one (`processes.start`). */
const processOf = (script: ProjectScript) => `script:${script.id}`

/** The part of `runtime.info` this plugin reads: the open project and whether the runtime trusts it. */
const RuntimeWhere = Schema.Struct({
  project: Schema.NullOr(Schema.String),
  trust: Schema.NullOr(Schema.Struct({ status: Schema.String })),
})
const decodeRuntimeWhere = Schema.decodeUnknownOption(RuntimeWhere)

/** The project the t3.json source reads: only a trusted project; a bare kernel without runtime.info has none. */
const t3Project = Effect.gen(function* () {
  const kernel = yield* Kernel
  if (!(yield* isLoaded(kernel, 'runtime.info'))) return null
  const where = Option.flatMap(yield* Effect.option(kernel.invokeEncoded('runtime.info', {})), decodeRuntimeWhere)
  if (Option.isNone(where)) return null

  return where.value.project !== null && where.value.trust?.status === 'trusted' ? where.value.project : null
})

const decodeTrust = Schema.decodeUnknownOption(Schema.Struct({ status: Schema.String }))

/**
 * A registered project other than the installation's: its t3.json is read only when `trust.status` says that folder is
 * trusted. Without the trust read (a bare kernel) nothing is trusted, so nothing is read.
 */
const trustedFolder = Effect.fn('trusted folder')(function* (folder: string) {
  const kernel = yield* Kernel
  if ((yield* t3Project) === folder) return folder
  if (!(yield* isLoaded(kernel, 'trust.status'))) return null
  const report = Option.flatMap(yield* Effect.option(kernel.invokeEncoded('trust.status', { project: folder })), decodeTrust)

  return Option.isSome(report) && report.value.status === 'trusted' ? folder : null
})

const nonEmptyText = (maxLength: number) => Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(maxLength))

/** The fields of a t3code project script. Only name, command and previewUrl are acted on today. */
const T3JsonScript = Schema.Struct({
  name: nonEmptyText(60),
  command: nonEmptyText(4000),
  icon: Schema.optionalKey(Schema.Literals(['play', 'test', 'lint', 'configure', 'build', 'debug'])),
  runOnWorktreeCreate: Schema.optionalKey(Schema.Boolean),
  runOnSettle: Schema.optionalKey(Schema.Boolean),
  stopOnSettle: Schema.optionalKey(Schema.Boolean),
  async: Schema.optionalKey(Schema.Boolean),
  previewUrl: Schema.optionalKey(nonEmptyText(400)),
  autoOpenPreview: Schema.optionalKey(Schema.Boolean),
})

/** The repository-root `t3.json`, matching t3code's project file (`T3_PROJECT_FILE_NAME`). */
const T3JsonFile = Schema.Struct({
  $schema: Schema.optionalKey(Schema.String),
  iconPath: Schema.optionalKey(nonEmptyText(512)),
  defaultThreadEnvMode: Schema.optionalKey(Schema.Literals(['local', 'worktree'])),
  worktreeSubmodules: Schema.optionalKey(Schema.Literals(['recursive', 'top-level', 'none'])),
  worktreeSparsePatternsPath: Schema.optionalKey(nonEmptyText(512)),
  ignoreRepositories: Schema.optionalKey(Schema.Array(Schema.String)),
  worktreeLayout: Schema.optionalKey(
    Schema.Struct({
      create: nonEmptyText(4096),
      remove: Schema.optionalKey(nonEmptyText(4096)),
    }),
  ),
  scripts: Schema.optionalKey(Schema.Array(T3JsonScript).check(Schema.isMaxLength(50))),
})
type T3JsonFile = typeof T3JsonFile.Type

/** The failure one file gets, with the setting that ignores it as the way out. */
const invalidT3Json = (file: string, problem: string) =>
  new T3JsonInvalid({
    file,
    problem,
    message: `t3.json at ${file} is not a valid T3 project file: ${problem}`,
    hint: 'Fix t3.json at the repository root so it is a JSON object with valid `scripts`, or stop reading it with `notre config set project-scripts.sources notrecode`.',
  })

/** A script id from its display name, in the id shape the plugin's settings require (`^[a-z][a-z0-9-]{0,31}$`). */
const scriptId = (name: string): string => {
  const cleaned = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
  const withoutDigits = cleaned.replace(/^[0-9]+-?/u, '')
  const base = (withoutDigits.length === 0 ? 'script' : withoutDigits).slice(0, 32).replace(/-+$/u, '')
  return base.length === 0 ? 'script' : base
}

/** Ids stay unique when two t3.json scripts share a name (`Tests`, `tests`): the later one gets `-2`. */
const uniqueId = (name: string, taken: Set<string>): string => {
  const base = scriptId(name)
  let id = base
  let suffix = 2
  while (taken.has(id)) {
    const tail = `-${suffix}`
    id = `${base.slice(0, 32 - tail.length).replace(/-+$/u, '')}${tail}`
    suffix += 1
  }
  taken.add(id)
  return id
}

const scriptsOf = (file: T3JsonFile): ReadonlyArray<ProjectScript> => {
  const taken = new Set<string>()
  return (file.scripts ?? []).map(script => ({
    id: uniqueId(script.name, taken),
    name: script.name,
    command: script.command,
    ...(script.previewUrl === undefined ? {} : { previewUrl: script.previewUrl }),
  }))
}

/**
 * The actions a trusted project's `<project>/t3.json` declares. A missing file means none; an unreadable or malformed
 * file fails with `T3JsonInvalid`. The file is read and decoded on every call so an edited file applies at once.
 */
const loadT3JsonScripts = Effect.fn('t3json scripts')(function* (options: {
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
  readonly project: string
}): Effect.fn.Return<ReadonlyArray<ProjectScript>, T3JsonInvalid> {
  const { fs, path, project } = options
  const file = path.join(project, 't3.json')
  if (!(yield* fs.exists(file).pipe(Effect.orElseSucceed(() => false)))) return []
  const text = yield* fs.readFileString(file).pipe(Effect.mapError(error => invalidT3Json(file, `it could not be read (${error.message})`)))
  const decoded = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(T3JsonFile))(text).pipe(Effect.mapError(error => invalidT3Json(file, error.message)))

  return scriptsOf(decoded)
})

export const makeProjectScriptsPlugin = (options: ProjectScriptsOptions = {}) =>
  definePlugin({
    id: 'project-scripts',
    version: '0.1.0',
    operations: [projectScriptsList, projectScriptsRun, projectScriptsStop],
    setup: Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const sources = options.sources ?? ['notrecode']

      /** The scripts the enabled sources declare, in source order; the first source naming an id owns it. */
      const effectiveScripts = Effect.fn('project scripts')(function* (project?: string) {
        const scripts = new Map<string, ProjectScript>()
        for (const source of sources) {
          const declared: ReadonlyArray<ProjectScript> =
            source === 'notrecode'
              ? (options.scripts ?? [])
              : yield* Effect.gen(function* () {
                  const folder = project === undefined ? yield* t3Project : yield* trustedFolder(project)

                  if (folder === null) return []
                  const loaded = yield* loadT3JsonScripts({ fs, path, project: folder })

                  return loaded
                })
          for (const script of declared) if (!scripts.has(script.id)) scripts.set(script.id, script)
        }

        return [...scripts.values()]
      })

      const find = (scripts: ReadonlyArray<ProjectScript>, id: string) => {
        const script = scripts.find(each => each.id === id)
        return script === undefined
          ? Effect.fail(
              new ScriptNotFound({
                id,
                declared: scripts.map(each => each.id),
                message: `This project declares no script ${id}`,
                hint:
                  scripts.length === 0
                    ? sources.includes('t3json')
                      ? 'Declare one in Settings › Project scripts (or `notre config set project-scripts.scripts`), or add `scripts` to the repository’s t3.json, then run it again.'
                      : 'Declare one in Settings › Project scripts (or `notre config set project-scripts.scripts`), then run it again.'
                    : `Run one it declares: ${scripts.map(each => each.id).join(', ')} (\`notre scripts list\`).`,
              }),
            )
          : Effect.succeed(script)
      }
      return [
        contribute(projectScriptsList).impl({
          name: 'project-scripts-list',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const named = input.project === undefined ? undefined : yield* threadOrProject(projectReads, { project: input.project })
              const scripts = yield* effectiveScripts(named?.kind === 'project' ? named.folder : undefined)

              return { scripts: scripts.map(script => ({ ...script, process: processOf(script) })) }
            }).pipe(Effect.provideService(FileSystem.FileSystem, fs)),
        }),
        contribute(projectScriptsRun).impl({
          name: 'project-scripts-run',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const kernel = yield* Kernel
              if (input.project !== undefined) {
                const named = yield* threadOrProject(projectReads, { thread: input.thread, project: input.project })
                const folder = named.kind === 'project' ? named.folder : input.project
                const script = yield* find(yield* effectiveScripts(folder), input.id)
                const process = yield* kernel.invoke(processesStart, { name: processOf(script), command: script.command, cwd: folder })
                yield* Effect.annotateCurrentSpan({ script: script.id })

                return { process, previewUrl: script.previewUrl ?? null }
              }
              const script = yield* find(yield* effectiveScripts(), input.id)
              const invocation = yield* CurrentInvocation
              const thread = input.thread ?? invocation.scope.thread
              // The thread's own workspace is the cwd `processes.start` defaults to: the call runs in that thread's scope.
              const scope = thread === undefined ? invocation : { ...invocation, scope: { ...invocation.scope, thread } }
              const name = processOf(script)
              const start = thread === undefined ? { name, command: script.command } : { name, command: script.command, thread }
              const process = yield* kernel.invoke(processesStart, start).pipe(withInvocation(scope))
              yield* Effect.annotateCurrentSpan({ script: script.id })

              return { process, previewUrl: script.previewUrl ?? null }
            }).pipe(Effect.provideService(FileSystem.FileSystem, fs), Effect.withSpan('script run')),
        }),
        contribute(projectScriptsStop).impl({
          name: 'project-scripts-stop',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const script = yield* find(yield* effectiveScripts(), input.id)
              const kernel = yield* Kernel

              return { process: yield* kernel.invoke(processesStop, { name: processOf(script) }) }
            }).pipe(Effect.withSpan('script stop')),
        }),
        contributeUi({ plugin: 'project-scripts', entries: [scriptsMenu, runScriptCommand, runProjectScriptCommand] }),
      ]
    }),
  })
