import { slashSkills } from './slash.ts'
import { recordSkillLoads } from './loads.ts'
import { contribute } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { RuntimeLocations } from '@notrecode/runtime-contracts/profile'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { skillsMentionSource, skillsPanel } from './ui-metadata.ts'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { entries as catalogRows } from './exposures.ts'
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
  type SkillSummary,
  skillsGet,
  skillsImport,
  skillsImportable,
  skillsList,
  skillsLoaded,
  skillsRemove,
  SkillsStorageFailure,
} from './contracts.ts'
import { Frontmatter } from './frontmatter.ts'
import { makeHarnessSkills, type HarnessSkill } from './harness-skills.ts'
import type { SkillsSettings } from './settings.ts'

export interface SkillsOptions {
  /** Installed skills: `<home>/skills`. */
  readonly installed: string
  /** Project skill roots, searched in order; a name found earlier wins. Default: none. */
  readonly project?: ReadonlyArray<string>
  /** The other harnesses' home, for `skills.importable` and `skills.import` (tests pass a temp folder). Default `HOME`. */
  readonly harnessHome?: string | undefined
  /** The OS whose layout those homes follow. Default: this runtime's `Host`; a test passes it. */
  readonly platform?: string | undefined
  /** A person's `/<skill>` message loads that skill into the thread's turns (`slash.ts`). Default true. */
  readonly slash?: boolean
}

/** Written next to an installed skill's files: which pack added it. */
const markerFile = '.notrecode-skill.json'
const Marker = Schema.fromJsonString(Schema.Struct({ pack: Schema.NullOr(Schema.String) }))

const failed = (message: string) => (error: { readonly message: string }) =>
  new SkillsStorageFailure({ message: `${message}: ${error.message}`, hint: 'Check the skill folder and the permissions of its directory, then retry.' })

/** The reads and writes behind `skills.*`, on the platform `FileSystem`. */
const makeSkills = Effect.fn('skills make')(function* (options: SkillsOptions) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const roots: ReadonlyArray<{ readonly root: string; readonly origin: SkillOrigin }> = [
    { root: options.installed, origin: 'installed' },
    ...(options.project ?? []).map(root => ({ root, origin: 'project' as const })),
  ]

  const harness = yield* makeHarnessSkills({ harnessHome: options.harnessHome, platform: options.platform, installed: options.installed })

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

  const read = (root: string, origin: SkillOrigin, name: string) =>
    Effect.gen(function* () {
      const folder = path.join(root, name)
      const skillFile = path.join(folder, 'SKILL.md')
      if (!(yield* fs.exists(skillFile))) return Option.none()
      const parsed = Frontmatter.parse(yield* fs.readFileString(skillFile))
      // A linked skill is the other harness's folder: its `pack` says so, so a reader knows an edit lands there too.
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
          onNone: () => Option.getOrNull(Option.map(marker, value => value.pack)),
          onSome: target => `link:${target}`,
        }),
      }

      return Option.some({ summary, instructions: parsed.body.trim() })
    })

  const all = Effect.gen(function* () {
    const perRoot = yield* Effect.forEach(roots, each =>
      Effect.gen(function* () {
        if (!(yield* fs.exists(each.root))) return []
        const names = (yield* fs.readDirectory(each.root)).filter(name => !name.startsWith('.')).sort()
        const skills = yield* Effect.forEach(names, name => read(each.root, each.origin, name), { concurrency: 8 })

        return skills.flatMap(skill => (Option.isSome(skill) ? [skill.value] : []))
      }),
    )

    // An earlier root wins a name: installed skills, then the project roots in their configured order.
    const seen = new Set<string>()
    return perRoot.flat().filter(skill => {
      if (seen.has(skill.summary.name)) return false
      seen.add(skill.summary.name)
      return true
    })
  }).pipe(Effect.mapError(failed('the skill folders could not be read')))

  const notFound = (name: string) =>
    new SkillNotFound({
      name,
      message: `no skill named ${name}`,
      hint: 'skills.list (notre skills list) shows the skills; install one with a pack (notre packs install <directory>).',
    })

  const list = (input: { readonly query?: string | undefined }) =>
    Effect.map(all, skills => {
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

  const get = (input: { readonly name: string; readonly files?: boolean | undefined }) =>
    Effect.gen(function* () {
      const skill = (yield* all).find(each => each.summary.name === input.name)
      if (skill === undefined) return yield* notFound(input.name)
      const detail: SkillDetail = {
        ...skill.summary,
        instructions: skill.instructions,
        contents: input.files === true ? yield* contentsOf(skill.summary) : null,
      }

      return detail
    })

  const add = (input: { readonly name: string; readonly files: SkillFiles; readonly pack?: string | undefined; readonly replace?: boolean | undefined }) =>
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
      yield* fs.writeFileString(path.join(staging, markerFile), `${JSON.stringify({ pack: input.pack ?? null })}\n`)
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

  /** Removes an installed folder: a linked skill's link goes, the other harness's folder stays. */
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
      skills.map(skill => ({
        source: skill.source,
        name: skill.name,
        description: skill.description,
        path: skill.path,
        files: skill.files,
        status: skill.status,
        reason: skill.reason,
      })),
    )

  const copyImported = (skill: HarnessSkill, replace: boolean | undefined) =>
    Effect.gen(function* () {
      if (skill.contents === null)
        return yield* new SkillConflict({
          name: skill.name,
          message: `${skill.source}'s ${skill.name} cannot be copied: ${skill.reason ?? 'its files are not a skill folder a copy can carry'}`,
          hint: 'Import it with mode link: it stays in the other harness and notrecode reads it where it is.',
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

  return { list, get, add, remove, importable, importSkills }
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
    { _tag: 'Tool', operation: skillsAdd.id },
    { _tag: 'Tool', operation: skillsRemove.id, destructive: true },
    { _tag: 'Tool', operation: skillsImportable.id },
    { _tag: 'Tool', operation: skillsImport.id },
    { _tag: 'Internal', operation: skillsLoaded.id, reason: 'the skills plugin records its own loads; analytics.skills is the exposed read' },
  ],
})

/** `skills.list`, `skills.get`, `skills.add`, `skills.remove` over the skill folders, plus `skills.importable` and
 * `skills.import` over the other harnesses' folders; nothing is read until a call. */
export const skillsPlugin = (options: SkillsOptions) =>
  definePlugin({
    id: 'skills',
    version: '0.1.0',
    operations,
    setup: Effect.gen(function* () {
      const skills = yield* makeSkills(options)
      const contributions = [
        contributeUi({ plugin: 'skills', entries: [skillsPanel, skillsMentionSource] }),
        contribute(skillsList).impl({ name: 'folders', run: skills.list }),
        contribute(skillsGet).impl({ name: 'folders', run: skills.get }),
        ...recordSkillLoads(skills.get),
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
      return yield* skillsPlugin({
        installed: path.join(locations.home, 'skills'),
        project: project === null ? [] : (settings.projectRoots ?? ['.agents/skills', '.claude/skills']).map(root => path.resolve(project, root)),
      }).setup
    }),
  })
