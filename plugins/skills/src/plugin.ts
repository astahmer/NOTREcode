import { Host } from '@notrecode/host'
import { KernelHandle } from '@notrecode/kernel/kernel-service'
import { threadsGet } from '@notrecode/threads/contracts'
import { slashSkills } from './slash.ts'
import { recordSkillLoads } from './loads.ts'
import { contribute, contributeEach } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { RuntimeLocations } from '@notrecode/runtime-contracts/profile'
import { InstallationDirectories } from '@notrecode/runtime-contracts/installation-directories'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { skillsMentionSource, skillsPanel } from './ui-metadata.ts'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { entries as catalogRows } from './exposures.ts'
import { Marker, markerFile } from './marker.ts'
import { Effect, FileSystem, Option, Path, Schema } from 'effect'
import {
  maxSkillFileBytes,
  maxSkillFiles,
  operations,
  SkillConflict,
  type SkillDetail,
  type SkillFiles,
  type HarnessSkillSource,
  SkillNotFound,
  type SkillOrigin,
  skillsAdd,
  type SkillSource,
  type SkillSummary,
  skillsDiff,
  skillsGet,
  skillsHistory,
  skillsImport,
  skillsImportable,
  skillsList,
  skillsLoaded,
  skillsRemove,
  SkillsStorageFailure,
} from './contracts.ts'
import { Frontmatter } from './frontmatter.ts'
import { makeHistory } from './history.ts'
import { loadClaudeCommands, makeHarnessSkills, type HarnessSkill, type SkillProfiles } from './harness-skills.ts'
import type { SkillsSettings } from './settings.ts'

export interface SkillsOptions {
  /** Installed skills: `<home>/skills`. */
  readonly installed: string
  readonly menus?: SkillsSettings['menus']
  /** The pack folder NOTREcode ships (`packs/notrecode-skills/skills`): read in place, never copied, so it cannot drift. After `installed`, before `project`. */
  readonly bundled?: string | undefined
  /** Project skill roots, searched in order; a name found earlier wins. Default: none. */
  readonly projectRoots?: ReadonlyArray<string>
  readonly project?: ReadonlyArray<string>
  /** The other agent CLIs' home, for `skills.importable` and `skills.import` (tests pass a temp folder). Default `HOME`. */
  readonly harnessHome?: string | undefined
  /** Selected account directories for this plugin instance, supplied by the host. */
  readonly profiles?: SkillProfiles
  /** The OS whose layout those homes follow. Default: this runtime's `Host`; a test passes it. */
  readonly platform?: string | undefined
  /** The git transports `skills.history` may use to read a pack's declared repository. Default https and ssh; a test adds `file`. */
  readonly remoteProtocols?: ReadonlyArray<string>
  /** A person's `/<skill>` message loads that skill into the thread's turns (`slash.ts`). Default true. */
  readonly slash?: boolean
  /** Load Claude Code `.claude/commands` Markdown files (subfolders too) as human `/name` commands. Default false. */
  readonly claudeCommands?: boolean | undefined
  /** Claude Code's home (`~/.claude`) for `commands/`; default: resolved from the environment. */
  readonly claudeHome?: string | undefined
  /** The project whose `.claude/commands` may load; default none. */
  readonly claudeProject?: string | null
  /** Whether that project is trusted; default: ask `trust.status` through the kernel, trusting nothing without it. */
  readonly projectTrusted?: boolean | undefined
}

/** The pack name the shipped skills report. */
const bundledPack = 'notrecode-skills'

const failed = (message: string) => (error: { readonly message: string }) =>
  new SkillsStorageFailure({ message: `${message}: ${error.message}`, hint: 'Check the skill folder and the permissions of its folder, then retry.' })

/** The reads and writes behind `skills.*`, on the platform `FileSystem`. */
const makeSkills = Effect.fn('skills make')(function* (options: SkillsOptions) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const roots: ReadonlyArray<{ readonly root: string; readonly origin: SkillOrigin; readonly pack?: string }> = [
    { root: options.installed, origin: 'installed' },
    ...(options.bundled === undefined ? [] : [{ root: options.bundled, origin: 'installed' as const, pack: bundledPack }]),
    ...(options.project ?? []).map(root => ({ root, origin: 'project' as const })),
  ]

  const harness = yield* makeHarnessSkills(options)
  const resolvedClaudeHome = Effect.gen(function* () {
    const env = options.harnessHome === undefined ? yield* InstallationDirectories.environment : { HOME: options.harnessHome }
    const platform = options.platform ?? (yield* Host).platform

    return InstallationDirectories.harnessesOf({ env, platform, path }).claude ?? null
  }).pipe(Effect.orElseSucceed(() => null))
  const claudeHome = options.claudeCommands !== true ? null : (options.claudeHome ?? (yield* resolvedClaudeHome))

  const filesOf = (folder: string) =>
    Effect.gen(function* () {
      const entries = (yield* fs.readDirectory(folder, { recursive: true }))
        .map(each => each.split(path.sep).join('/'))
        .filter(entry => entry !== markerFile && !entry.split('/').some(segment => segment === 'node_modules' || segment === '.git'))
        .sort()
      const kinds = yield* Effect.forEach(entries, entry => Effect.map(fs.stat(path.join(folder, entry)), info => ({ entry, file: info.type === 'File' })), {
        concurrency: 8,
      })

      const files = kinds.filter(each => each.file).map(each => each.entry)
      return ['SKILL.md', ...files.filter(file => file !== 'SKILL.md')].slice(0, maxSkillFiles)
    })

  const read = (root: string, origin: SkillOrigin, name: string, pack?: string) =>
    Effect.gen(function* () {
      const folder = path.join(root, name)
      const skillFile = path.join(folder, 'SKILL.md')
      if (!(yield* fs.exists(skillFile))) return Option.none()
      const parsed = Frontmatter.parse(yield* fs.readFileString(skillFile))
      // A linked skill is the other agent CLI'ss folder: its `pack` says so, so a reader knows an edit lands there too.
      const link = origin === 'installed' ? yield* Effect.option(fs.readLink(folder)) : Option.none<string>()
      const marker =
        origin === 'installed'
          ? yield* Effect.option(Effect.flatMap(fs.readFileString(path.join(folder, markerFile)), Schema.decodeUnknownEffect(Marker)))
          : Option.none<{ readonly pack: string | null }>()
      const summary: SkillSummary = {
        name,
        description: Frontmatter.text(parsed.fields, 'description') ?? firstLine(parsed.body),
        origin,
        path: folder,
        files: yield* filesOf(folder),
        pack: Option.match(link, {
          onNone: () => pack ?? Option.getOrNull(Option.map(marker, value => value.pack)),
          onSome: target => `link:${target}`,
        }),
      }

      return Option.some({ summary, instructions: parsed.body.trim() })
    })

  const handle = yield* Effect.serviceOption(KernelHandle)
  const rootsFor = Effect.fn('skills project')(function* (thread?: string, draftProject?: string) {
    if (options.projectRoots === undefined) return roots
    let project = draftProject
    if (thread) {
      if (Option.isNone(handle)) return roots
      const kernel = yield* handle.value.ready
      const found = yield* Effect.option(kernel.invoke(threadsGet, { thread }))
      if (Option.isNone(found)) return roots
      project = found.value.folder === 'none' ? '' : (found.value.project ?? '')
    } else if (!project) return roots
    const shared = roots.filter(each => each.origin !== 'project')
    if (!path.isAbsolute(project)) return shared

    return [...shared, ...options.projectRoots.map(root => ({ root: path.resolve(project, root), origin: 'project' as const, pack: undefined }))]
  })

  const projectFor = Effect.fn('skills claude project')(function* (thread?: string, draftProject?: string) {
    const fallback =
      options.claudeProject !== null && options.claudeProject !== undefined && path.isAbsolute(options.claudeProject) ? options.claudeProject : null
    if (thread !== undefined) {
      if (Option.isNone(handle)) return fallback
      const kernel = yield* handle.value.ready
      const found = yield* Effect.option(kernel.invoke(threadsGet, { thread }))
      if (Option.isNone(found)) return fallback
      const project = found.value.folder === 'none' ? '' : (found.value.project ?? '')
      return path.isAbsolute(project) ? project : null
    }
    if (draftProject !== undefined && draftProject !== '') return path.isAbsolute(draftProject) ? draftProject : null

    return fallback
  })

  const TrustStatus = Schema.Struct({ status: Schema.Literals(['trusted', 'untrusted', 'changed']) })
  const decodeTrustStatus = Schema.decodeUnknownOption(TrustStatus)
  const projectIsTrusted = (project: string) =>
    options.projectTrusted !== undefined
      ? Effect.succeed(options.projectTrusted)
      : Effect.gen(function* () {
          if (Option.isNone(handle)) return false
          const kernel = yield* handle.value.ready
          if (Option.isNone(yield* Effect.option(kernel.operation('trust.status')))) return false
          const report = yield* Effect.option(kernel.invokeEncoded('trust.status', { project }))
          const verdict = Option.flatMap(report, value => decodeTrustStatus(value))

          return Option.isSome(verdict) && verdict.value.status === 'trusted'
        }).pipe(Effect.orElseSucceed(() => false))

  const commandsFor = Effect.fn('skills claude commands')(function* (project: string | null) {
    if (options.claudeCommands !== true) return []
    const directories: Array<{ readonly directory: string; readonly origin: SkillOrigin }> = []
    if (claudeHome !== null) directories.push({ directory: path.join(claudeHome, 'commands'), origin: 'installed' })
    if (project !== null && (yield* projectIsTrusted(project))) directories.push({ directory: path.join(project, '.claude', 'commands'), origin: 'project' })
    const loaded = yield* Effect.forEach(directories, each =>
      Effect.map(loadClaudeCommands({ fs, path, directory: each.directory }), commands => commands.map(command => ({ command, origin: each.origin }))),
    )

    return loaded.flat().map(({ command, origin }) => {
      const summary: SkillSummary = {
        name: command.name,
        description: command.description,
        origin,
        path: path.dirname(command.file),
        files: [path.basename(command.file)],
        pack: null,
        ...(command.argumentHint === undefined ? {} : { argumentHint: command.argumentHint }),
        ...(command.allowedTools === undefined ? {} : { allowedTools: [...command.allowedTools] }),
        ...(command.model === undefined ? {} : { model: command.model }),
      }
      return { summary, instructions: command.instructions, command: true as const }
    })
  })

  const all = (thread?: string, project?: string) =>
    Effect.gen(function* () {
      const perRoot = yield* Effect.forEach(yield* rootsFor(thread, project), each =>
        Effect.gen(function* () {
          if (!(yield* fs.exists(each.root))) return []
          const names = (yield* fs.readDirectory(each.root)).filter(name => !name.startsWith('.')).sort()
          const skills = yield* Effect.forEach(names, name => read(each.root, each.origin, name, each.pack), { concurrency: 8 })

          return skills.flatMap(skill => (Option.isSome(skill) ? [skill.value] : []))
        }),
      )

      // An earlier root wins a name: installed skills, then the project roots in their configured order, then commands.
      const seen = new Set<string>()
      const skills: Array<{ summary: SkillSummary; instructions: string; command?: true }> = perRoot.flat().filter(skill => {
        if (seen.has(skill.summary.name)) return false
        seen.add(skill.summary.name)
        return true
      })
      if (options.claudeCommands === true) {
        const projectPath = yield* projectFor(thread, project)
        for (const command of yield* commandsFor(projectPath)) {
          if (seen.has(command.summary.name)) continue
          seen.add(command.summary.name)
          skills.push(command)
        }
      }

      return skills
    }).pipe(Effect.mapError(failed('the skill folders could not be read')))

  const notFound = (name: string) =>
    new SkillNotFound({
      name,
      message: `no skill named ${name}`,
      hint: 'skills.list (notre skills list) shows the skills; install one with a pack (notre packs install <folder>).',
    })

  const list = (input: { readonly thread?: string; readonly project?: string; readonly query?: string | undefined }) =>
    Effect.map(all(input.thread, input.project), skills => {
      const query = input.query?.trim().toLowerCase() ?? ''
      return skills.map(each => each.summary).filter(skill => query === '' || `${skill.name} ${skill.description}`.toLowerCase().includes(query))
    })

  const contentsOf = (summary: SkillSummary) =>
    Effect.forEach(summary.files, file => Effect.map(fs.readFileString(path.join(summary.path, file)), text => [file, text] as const), {
      concurrency: 8,
    }).pipe(
      Effect.map(entries => Object.fromEntries(entries.filter(([, text]) => text.length <= maxSkillFileBytes))),
      Effect.mapError(failed(`the files of ${summary.name} could not be read`)),
    )

  const get = (input: { readonly name: string; readonly thread?: string; readonly files?: boolean | undefined }) =>
    Effect.gen(function* () {
      const skill = (yield* all(input.thread)).find(each => each.summary.name === input.name)
      if (skill === undefined) return yield* notFound(input.name)
      const detail: SkillDetail = {
        ...skill.summary,
        instructions: skill.instructions,
        contents: input.files === true && skill.command !== true ? yield* contentsOf(skill.summary) : null,
      }

      return detail
    })

  const add = (input: {
    readonly name: string
    readonly files: SkillFiles
    readonly pack?: string | undefined
    readonly source?: SkillSource | undefined
    readonly replace?: boolean | undefined
  }) =>
    Effect.gen(function* () {
      const folder = path.join(options.installed, input.name)
      if (input.replace !== true && (yield* fs.exists(folder)))
        return yield* new SkillConflict({
          name: input.name,
          message: `an installed skill named ${input.name} exists`,
          hint: 'Pass replace: true to overwrite it, or remove it first with skills.remove.',
        })
      // Written beside the target and renamed in, so a reader never sees half a skill.
      const staging = `${folder}.partial`
      yield* fs.remove(staging, { recursive: true, force: true })
      for (const [file, text] of Object.entries(input.files)) {
        const target = path.join(staging, file)
        yield* fs.makeDirectory(path.dirname(target), { recursive: true })
        yield* fs.writeFileString(target, text)
      }
      yield* fs.writeFileString(
        path.join(staging, markerFile),
        `${JSON.stringify({ pack: input.pack ?? null, ...(input.source === undefined ? {} : { source: input.source }) })}\n`,
      )
      yield* fs.remove(folder, { recursive: true, force: true })
      yield* fs.rename(staging, folder)
      const skill = yield* read(options.installed, 'installed', input.name)
      if (Option.isNone(skill))
        return yield* new SkillsStorageFailure({ message: `${input.name} was written but cannot be read back`, hint: `Check ${folder}.` })

      return skill.value.summary
    }).pipe(
      Effect.catchTag('PlatformError', failed(`the skill ${input.name} could not be written`)),
      Effect.withSpan('skill add', { attributes: { files: Object.keys(input.files).length } }),
    )

  /** Removes an installed folder: a linked skill's link goes, the other agent CLI'ss folder stays. */
  const removeFolder = (folder: string) =>
    Effect.gen(function* () {
      const link = yield* Effect.option(fs.readLink(folder))

      return Option.isSome(link) ? yield* fs.remove(folder) : yield* fs.remove(folder, { recursive: true })
    })

  const remove = (input: { readonly name: string }) =>
    Effect.gen(function* () {
      const folder = path.join(options.installed, input.name)
      if (!(yield* fs.exists(path.join(folder, 'SKILL.md')))) return yield* notFound(input.name)
      yield* removeFolder(folder)

      return { name: input.name, removed: true }
    }).pipe(Effect.catchTag('PlatformError', failed(`the skill ${input.name} could not be removed`)))

  const importable = (input: { readonly source?: HarnessSkillSource | undefined }) =>
    Effect.map(harness.list(input.source), skills =>
      skills.map(skill => {
        const profile = skill.source === 'claude' || skill.source === 'codex' ? options.profiles?.[skill.source] : undefined
        return {
          source: skill.source,
          ...(profile === undefined ? {} : { profile: profile.id }),
          name: skill.name,
          description: skill.description,
          path: skill.path,
          files: skill.files,
          status: skill.status,
          reason: skill.reason,
        }
      }),
    )

  const copyImported = (skill: HarnessSkill, replace: boolean | undefined) =>
    Effect.gen(function* () {
      if (skill.contents === null)
        return yield* new SkillConflict({
          name: skill.name,
          message: `${skill.source}'s ${skill.name} cannot be copied: ${skill.reason ?? 'its files are not a skill folder a copy can carry'}`,
          hint: 'Import it with mode link: it stays in the other agent CLI and notrecode reads it where it is.',
        })
      return yield* add({ name: skill.name, files: skill.contents, pack: `import:${skill.source}`, replace })
    })

  const linkImported = (skill: HarnessSkill, replace: boolean | undefined) =>
    Effect.gen(function* () {
      const folder = path.join(options.installed, skill.name)
      const link = yield* Effect.option(fs.readLink(folder))
      if (Option.isSome(link) || (yield* fs.exists(folder))) {
        if (replace !== true)
          return yield* new SkillConflict({
            name: skill.name,
            message: `an installed skill named ${skill.name} exists`,
            hint: 'Pass replace: true to link it over, or remove it first with skills.remove.',
          })
        yield* removeFolder(folder)
      }
      yield* fs.makeDirectory(options.installed, { recursive: true })
      yield* fs.symlink(skill.path, folder)
      const linked = yield* read(options.installed, 'installed', skill.name)
      if (Option.isNone(linked))
        return yield* new SkillsStorageFailure({
          message: `${skill.name} was linked but cannot be read back`,
          hint: `Check ${folder} and the folder it points at (${skill.path}).`,
        })

      return linked.value.summary
    }).pipe(Effect.catchTag('PlatformError', failed(`the skill ${skill.name} could not be linked`)))

  const importSkills = (input: {
    readonly source: HarnessSkillSource
    readonly names: ReadonlyArray<string>
    readonly mode: 'copy' | 'link'
    readonly replace?: boolean | undefined
  }) =>
    Effect.gen(function* () {
      const byName = new Map((yield* harness.list(input.source)).map(skill => [skill.name, skill] as const))
      const summaries: Array<SkillSummary> = []
      for (const name of input.names) {
        const skill = byName.get(name)
        if (skill === undefined)
          return yield* new SkillNotFound({
            name,
            message: `${input.source} has no skill named ${name}`,
            hint: `skills.importable with source: "${input.source}" lists the skills it has.`,
          })
        summaries.push(input.mode === 'link' ? yield* linkImported(skill, input.replace) : yield* copyImported(skill, input.replace))
      }

      return summaries
    })

  /** Skills an installed or project folder defines under a name the shipped pack also has: the first root wins, so the pack's copy (or the project's) is hidden. A folder that is the pack itself (a link to it) is no shadow. */
  const shadows = Effect.gen(function* () {
    if (options.bundled === undefined) return []
    const bundled = options.bundled
    if (!(yield* fs.exists(bundled))) return null
    const shipped = new Set((yield* fs.readDirectory(bundled)).filter(name => !name.startsWith('.')))
    const perRoot = yield* Effect.forEach(
      roots.filter(each => each.root !== bundled),
      each =>
        Effect.gen(function* () {
          if (!(yield* fs.exists(each.root))) return []
          const names = (yield* fs.readDirectory(each.root)).filter(name => shipped.has(name))
          const checked = yield* Effect.forEach(names, name =>
            Effect.gen(function* () {
              if (!(yield* fs.exists(path.join(each.root, name, 'SKILL.md')))) return []
              const here = yield* fs.realPath(path.join(each.root, name))
              const there = yield* fs.realPath(path.join(bundled, name))

              return here === there
                ? []
                : [{ name, folder: path.join(each.root, name), hides: each.origin === 'installed' ? ('bundled' as const) : ('project' as const) }]
            }),
          )

          return checked.flat()
        }),
    )

    return perRoot.flat()
  }).pipe(Effect.mapError(failed('the skill folders could not be compared with the shipped pack')))

  const find = (name: string) =>
    Effect.flatMap(all(), skills => {
      const skill = skills.find(each => each.summary.name === name)
      return skill === undefined ? Effect.fail(notFound(name)) : Effect.succeed(skill.summary)
    })

  return { list, get, add, remove, importable, importSkills, shadows, find }
})

const firstLine = (body: string) =>
  body
    .split('\n')
    .map(line => line.replace(/^#+\s*/, '').trim())
    .find(line => line !== '') ?? ''

const exposures = exposeTools({
  name: 'skills',
  entries: [
    { _tag: 'Tool', operation: skillsList.id },
    { _tag: 'Tool', operation: skillsGet.id },
    { _tag: 'Tool', operation: skillsHistory.id },
    { _tag: 'Tool', operation: skillsDiff.id },
    { _tag: 'Tool', operation: skillsAdd.id },
    { _tag: 'Tool', operation: skillsRemove.id, destructive: true },
    { _tag: 'Tool', operation: skillsImportable.id },
    { _tag: 'Tool', operation: skillsImport.id },
    { _tag: 'Internal', operation: skillsLoaded.id, reason: 'the skills plugin records its own loads; analytics.skills is the exposed read' },
  ],
})

interface DoctorFindingView {
  readonly check: string
  readonly status: 'ok' | 'warn' | 'fail' | 'skipped'
  readonly summary: string
  readonly hint: string | null
}

interface DoctorReportView {
  readonly worst: 'ok' | 'warn' | 'fail'
  readonly findings: ReadonlyArray<DoctorFindingView>
}

/**
 * `installation.doctor` gains a `skills` finding (selected by id, so this plugin loads without the doctor): a skill that
 * has a shipped pack name and hides it, or is hidden by an installed one, is named with its folder.
 */
const doctorFinding = (
  shadows: Effect.Effect<ReadonlyArray<{ readonly name: string; readonly folder: string; readonly hides: 'bundled' | 'project' }> | null, unknown>,
) =>
  contributeEach({
    select: operation => operation.id === 'installation.doctor',
    build: () => ({
      phase: 'finalize',
      name: 'skills-pack',
      map: (report: DoctorReportView) =>
        shadows.pipe(
          Effect.map((found): DoctorFindingView => {
            if (found === null)
              return {
                check: 'skills',
                status: 'warn',
                summary: 'The shipped skills folder is missing.',
                hint: 'Reinstall NOTREcode to restore the skills pack.',
              }
            const first = found[0]
            return first === undefined
              ? { check: 'skills', status: 'ok', summary: 'every skill of the notrecode pack is the shipped one', hint: null }
              : {
                  check: 'skills',
                  status: 'warn',
                  summary: `${found.length} skill${found.length === 1 ? '' : 's'} of the notrecode pack ${found.length === 1 ? 'is' : 'are'} hidden or replaced by another folder: ${found.map(each => each.name).join(', ')}`,
                  hint: `Keep it on purpose, or remove ${first.folder} so the shipped one shows (notre skills remove ${first.name}).`,
                }
          }),
          Effect.catch(() =>
            Effect.succeed<DoctorFindingView>({
              check: 'skills',
              status: 'skipped',
              summary: 'the skill folders could not be read',
              hint: 'Run notre skills list to see the error.',
            }),
          ),
          Effect.map(finding => {
            const findings = [...report.findings, finding]
            return { worst: findings.some(each => each.status === 'fail') ? 'fail' : findings.some(each => each.status === 'warn') ? 'warn' : 'ok', findings }
          }),
        ),
    }),
  })

/** `skills.list`, `skills.get`, `skills.add`, `skills.remove` over the skill folders, plus `skills.importable` and
 * `skills.import` over the other agent CLIes' folders; nothing is read until a call. */
export const skillsPlugin = (options: SkillsOptions) =>
  definePlugin({
    id: 'skills',
    version: '0.1.0',
    operations,
    setup: Effect.gen(function* () {
      const skills = yield* makeSkills(options)
      const history = yield* makeHistory(skills.find, { protocols: options.remoteProtocols ?? ['https', 'ssh'] })
      const contributions = [
        contributeUi({ plugin: 'skills', entries: [skillsPanel, { ...skillsMentionSource, menus: options.menus ?? 'both' }] }),
        contribute(skillsList).impl({ name: 'folders', run: skills.list }),
        contribute(skillsGet).impl({ name: 'folders', run: skills.get }),
        ...recordSkillLoads(skills.get),
        doctorFinding(skills.shadows),
        contribute(skillsHistory).impl({ name: 'checkout', run: history.history }),
        contribute(skillsDiff).impl({ name: 'checkout', run: history.diff }),
        contribute(skillsAdd).impl({ name: 'folders', run: skills.add }),
        contribute(skillsRemove).impl({ name: 'folders', run: skills.remove }),
        contribute(skillsImportable).impl({ name: 'folders', run: skills.importable }),
        contribute(skillsImport).impl({ name: 'folders', run: skills.importSkills }),
      ]
      const slash = options.slash === false ? [] : yield* slashSkills(skills.get)

      return [
        ...contributions,
        ...slash,
        whenLoaded(exposures),
        // The harness catalog's skills row: this plugin's own exposure above stays unmarked, the catalog row is dropped
        // with `mcp.defaultExposures: false` (composition wave 6c).
        whenLoaded(exposeTools({ name: 'skills-catalog', defaults: true, entries: catalogRows })),
      ]
    }),
  })

/**
 * The plugin over this boot's folders: `<home>/skills` and the configured roots of the project it serves, as the
 * runtime's `RuntimeLocations` names them. What the `skills` built-in loads.
 */
export const installedSkillsPlugin = (settings: SkillsSettings) =>
  definePlugin({
    id: 'skills',
    version: '0.1.0',
    operations,
    setup: Effect.gen(function* () {
      const path = yield* Path.Path
      const locations = Option.getOrNull(yield* Effect.serviceOption(RuntimeLocations))
      if (locations === null)
        return yield* new SkillsStorageFailure({
          message: 'the skills built-in has no installation home to read <home>/skills from',
          hint: 'Boot it through @notrecode/runtime, or load skillsPlugin with its folders.',
        })
      const project = locations.project
      const projectRoots = settings.projectRoots ?? ['.agents/skills', '.claude/skills']
      const modulePath = yield* path.fromFileUrl(new URL(import.meta.url))
      const directory = path.dirname(modulePath)
      const bundled = modulePath.includes('/$bunfs/')
        ? path.join(path.dirname((yield* Host).execPath), 'skills')
        : modulePath.endsWith('.mjs')
          ? path.join(path.basename(directory) === 'chunks' ? path.dirname(directory) : directory, 'skills')
          : path.resolve(directory, '../../../packs/notrecode-skills/skills')
      return yield* skillsPlugin({
        bundled,
        menus: settings.menus,
        claudeCommands: settings.claudeCommands === true,
        claudeProject: project,
        installed: path.join(locations.home, 'skills'),
        projectRoots,
        project: project === null ? [] : projectRoots.map(root => path.resolve(project, root)),
      }).setup
    }),
  })
