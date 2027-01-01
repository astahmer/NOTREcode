import { Effect, FileSystem, Option, Path, Schema } from 'effect'
import { Host } from '@notrecode/host'
import { InstallationDirectories } from '@notrecode/runtime-contracts/installation-directories'
import { type HarnessSkillSource, type ImportableSkill, maxSkillFileBytes, maxSkillFiles, SkillFiles, SkillName, SkillsStorageFailure } from './contracts.ts'
import { Frontmatter } from './frontmatter.ts'

/**
 * The skills other agent CLIs keep, read for `skills.importable` and `skills.import`: Claude Code (`~/.claude/skills` and
 * the `synced/<uuid>/<name>` copies some tools keep beside them), Codex (`$CODEX_HOME/skills`), opencode (its own folder
 * under the platform config directory, `skills` and `skill`), pi (`~/.pi/agent/skills`) and the shared `~/.agents/skills`.
 * A folder is a skill only with a `SKILL.md`, so a `.trash` folder or a backup never shows up. Every home comes from the
 * one resolver.
 */

export type SkillProfiles = Partial<Record<'claude' | 'codex', { readonly id: string; readonly home: string }>>

interface HarnessSkillsOptions {
  readonly profiles?: SkillProfiles | undefined
  /** The other agent CLIs' home, as a whole user home: tests pass a temp folder. Default: the real environment. */
  readonly harnessHome?: string | undefined
  /** The OS whose layout applies (`darwin`, `linux`, `win32`). Default: this runtime's `Host`; a test passes it. */
  readonly platform?: string | undefined
  /** Where skills are installed (`<home>/skills`), so a listing can say `new`, `installed` or `differs`. */
  readonly installed: string
}

export interface HarnessSkill {
  readonly source: HarnessSkillSource
  readonly name: string
  readonly description: string
  /** The skill folder in the other agent CLI. */
  readonly path: string
  /** Paths relative to the folder, `SKILL.md` first. */
  readonly files: ReadonlyArray<string>
  /** The files a copy would carry; null when `status` is `invalid`. */
  readonly contents: SkillFiles | null
  readonly status: ImportableSkill['status']
  readonly reason: string | null
}

const firstLine = (body: string) =>
  body
    .split('\n')
    .map(line => line.replace(/^#+\s*/, '').trim())
    .find(line => line !== '') ?? ''

/** Dot folders (`.trash`, `.system`) and the `*.hm-backup` folders a home-manager link leaves are not skills. */
const isSkipped = (name: string) => name.startsWith('.') || name.endsWith('.hm-backup')

const sameFiles = (a: SkillFiles, b: SkillFiles) => {
  const names = Object.keys(a)
  return names.length === Object.keys(b).length && names.every(name => b[name] === a[name])
}

export const makeHarnessSkills = Effect.fn('harness skills make')(function* (options: HarnessSkillsOptions) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  // An explicit harness home is a whole user home: the environment's XDG and Codex variables describe the real one.
  const env = options.harnessHome === undefined ? yield* InstallationDirectories.environment : { HOME: options.harnessHome }
  const platform = options.platform ?? (yield* Host).platform
  const homes = InstallationDirectories.harnessesOf({
    env: {
      ...env,
      ...(options.profiles?.claude && { CLAUDE_CONFIG_DIR: options.profiles.claude.home }),
      ...(options.profiles?.codex && { CODEX_HOME: options.profiles.codex.home }),
    },
    platform,
    path,
  })

  const roots: Array<{ readonly source: HarnessSkillSource; readonly dir: string; readonly groups: boolean }> = []
  if (homes.claude !== undefined) {
    const claude = path.join(homes.claude, 'skills')
    roots.push({ source: 'claude', dir: claude, groups: false })
    roots.push({ source: 'claude', dir: path.join(claude, 'synced'), groups: true })
  }
  if (homes.pi !== undefined) roots.push({ source: 'pi', dir: path.join(homes.pi, 'agent', 'skills'), groups: false })
  if (homes.codex !== undefined) roots.push({ source: 'codex', dir: path.join(homes.codex, 'skills'), groups: false })
  if (homes.opencodeConfig !== undefined) {
    roots.push({ source: 'opencode', dir: path.join(homes.opencodeConfig, 'skills'), groups: false })
    roots.push({ source: 'opencode', dir: path.join(homes.opencodeConfig, 'skill'), groups: false })
  }
  if (homes.agents !== undefined) roots.push({ source: 'agents', dir: path.join(homes.agents, 'skills'), groups: false })

  /** One file's text, or none when a copy cannot carry it: past the size a skill holds, or not UTF-8. */
  const readText = (folder: string, file: string) =>
    Effect.gen(function* () {
      const bytes = yield* fs.readFile(path.join(folder, file))
      if (bytes.length > maxSkillFileBytes) return Option.none<string>()
      return yield* Effect.try(() => new TextDecoder('utf-8', { fatal: true }).decode(bytes)).pipe(Effect.option)
    })

  /** The files a copy would carry (`SKILL.md` first), or why it cannot carry them. */
  const readContents = (folder: string) =>
    Effect.gen(function* () {
      const entries = (yield* fs.readDirectory(folder, { recursive: true }))
        .map(entry => entry.split(path.sep).join('/'))
        .filter(entry => !entry.startsWith('.notrecode-skill'))
        .filter(entry => !entry.split('/').some(segment => segment === 'node_modules' || segment === '.git'))
        .sort()
      const kinds = yield* Effect.forEach(entries, entry => Effect.map(fs.stat(path.join(folder, entry)), info => ({ entry, file: info.type === 'File' })), {
        concurrency: 8,
      })
      const found = kinds.filter(each => each.file).map(each => each.entry)
      const files = ['SKILL.md', ...found.filter(file => file !== 'SKILL.md')]
      if (!found.includes('SKILL.md')) return { files, contents: null, reason: 'it has no SKILL.md' }
      if (files.length > maxSkillFiles) return { files, contents: null, reason: `it holds more than ${maxSkillFiles} files` }
      const texts = yield* Effect.forEach(files, file => readText(folder, file), { concurrency: 8 })

      const record: Record<string, string> = {}
      for (const [index, file] of files.entries()) {
        const text = texts[index]
        if (text === undefined || Option.isNone(text))
          return { files, contents: null, reason: `a file is larger than ${maxSkillFileBytes} bytes or not UTF-8 text` }
        record[file] = text.value
      }
      const validated = Schema.decodeUnknownOption(SkillFiles)(record)
      return Option.isSome(validated)
        ? { files, contents: validated.value, reason: null }
        : { files, contents: null, reason: 'its files are not a skill folder a copy can carry' }
    })

  const descriptionOf = (folder: string) =>
    Effect.gen(function* () {
      const text = yield* fs.readFileString(path.join(folder, 'SKILL.md')).pipe(Effect.orElseSucceed(() => ''))

      const parsed = Frontmatter.parse(text)
      return Frontmatter.text(parsed.fields, 'description') ?? firstLine(parsed.body)
    })

  const statusOf = (name: string, contents: SkillFiles) =>
    Effect.gen(function* () {
      const folder = path.join(options.installed, name)
      if (!(yield* fs.exists(path.join(folder, 'SKILL.md')))) return 'new' as const
      const installed = yield* readContents(folder)

      return installed.contents !== null && sameFiles(installed.contents, contents) ? ('installed' as const) : ('differs' as const)
    })

  const readSkill = (source: HarnessSkillSource, folder: string) =>
    Effect.gen(function* () {
      const name = path.basename(folder)
      if (!(yield* fs.exists(path.join(folder, 'SKILL.md')))) return Option.none<HarnessSkill>()
      const named = { source, name, description: yield* descriptionOf(folder), path: folder }
      const detail = yield* readContents(folder)

      const skill = { ...named, files: detail.files }
      if (Option.isNone(Schema.decodeUnknownOption(SkillName)(name)))
        return Option.some<HarnessSkill>({
          ...skill,
          contents: null,
          status: 'invalid',
          reason: `"${name}" is not a valid skill name (lower-case letters, digits, ".", "_" and "-"); rename it in ${source} to import it`,
        })
      if (detail.contents === null)
        return Option.some<HarnessSkill>({
          ...skill,
          contents: null,
          status: 'invalid',
          reason: `${detail.reason ?? 'a copy cannot carry it'}; import it with mode link instead`,
        })
      return Option.some<HarnessSkill>({ ...skill, contents: detail.contents, status: yield* statusOf(name, detail.contents), reason: null })
    })

  /**
   * One entry no read can reach (a folder without permission, a dangling symlink): it stays in the listing as a note
   * naming the folder, so a single broken entry never hides the skills beside it.
   */
  const unreadableSkill = (source: HarnessSkillSource, folder: string, error: { readonly message: string }): HarnessSkill => ({
    source,
    name: path.basename(folder),
    description: '',
    path: folder,
    files: [],
    contents: null,
    status: 'invalid',
    reason: `the folder could not be read (${error.message}); fix its permissions in ${source} to import it`,
  })

  /** Every skill of one source (default: all five); a name found earlier wins over the same name in a later folder. */
  const list = (source?: HarnessSkillSource) =>
    Effect.gen(function* () {
      const folders = yield* Effect.forEach(
        roots.filter(root => source === undefined || root.source === source),
        root =>
          Effect.gen(function* () {
            if (!(yield* fs.exists(root.dir))) return []
            const groups = root.groups
              ? (yield* fs.readDirectory(root.dir).pipe(Effect.orElseSucceed(() => []))).filter(name => !isSkipped(name)).sort()
              : ['.']
            const dirs = groups.map(group => (group === '.' ? root.dir : path.join(root.dir, group)))
            const perDir = yield* Effect.forEach(dirs, dir =>
              Effect.map(fs.readDirectory(dir).pipe(Effect.orElseSucceed(() => [])), names =>
                names
                  .filter(name => !isSkipped(name))
                  .sort()
                  .map(name => ({ source: root.source, folder: path.join(dir, name) })),
              ),
            )

            return perDir.flat()
          }),
      )
      const skills = yield* Effect.forEach(
        folders.flat(),
        entry =>
          readSkill(entry.source, entry.folder).pipe(
            Effect.catchTag('PlatformError', error => Effect.succeed(Option.some(unreadableSkill(entry.source, entry.folder, error)))),
          ),
        { concurrency: 8 },
      )

      const found: Array<HarnessSkill> = []
      const seen = new Set<string>()
      for (const skill of skills) {
        if (Option.isNone(skill) || seen.has(`${skill.value.source}:${skill.value.name}`)) continue
        seen.add(`${skill.value.source}:${skill.value.name}`)
        found.push(skill.value)
      }
      return found
    }).pipe(
      Effect.catchTag('PlatformError', error =>
        Effect.fail(
          new SkillsStorageFailure({
            message: `the skill folders of the other agent CLIs could not be read: ${error.message}`,
            hint: 'Check the folders under `~/.claude`, `~/.codex`, `~/.config/opencode`, `~/.pi` and `~/.agents`, then retry.',
          }),
        ),
      ),
    )

  return { list }
})

/**
 * Claude Code custom commands: every `.claude/commands/**\/*.md` file becomes a human `/name` command. A file in a
 * subfolder is namespaced with `:`, so `commands/git/commit.md` is `/git:commit`. The body is offered through the same
 * `skills.get` path as a skill; the slash handler substitutes `$ARGUMENTS` and `$1`, `$2`… when a person invokes it.
 */

interface ClaudeCommand {
  readonly name: string
  readonly description: string
  /** The command body as written, with `$ARGUMENTS` and `$1` placeholders not yet substituted. */
  readonly instructions: string
  readonly file: string
  readonly argumentHint?: string
  readonly allowedTools?: ReadonlyArray<string>
  readonly model?: string
}

/** A slash-command name: lower-case segments joined by `:` for subfolders, as `/folder:name`. */
const ClaudeCommandName = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]*(?::[A-Za-z0-9][A-Za-z0-9._-]*)*$/))

const CommandHeader = Schema.Struct({
  description: Schema.optionalKey(Schema.String),
  argumentHint: Schema.optionalKey(Schema.String),
  allowedTools: Schema.optionalKey(Schema.Array(Schema.String)),
  model: Schema.optionalKey(Schema.String),
})
const decodeHeader = Schema.decodeUnknownEffect(CommandHeader)

const markdownFiles = Effect.fn('claude commands files')(function* (options: {
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
  readonly directory: string
}) {
  const entries = yield* options.fs.readDirectory(options.directory, { recursive: true }).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
  const relative = entries
    .map(entry => entry.split(options.path.sep).join('/'))
    .filter(entry => entry.endsWith('.md') && !entry.split('/').some(segment => segment.startsWith('.')))
    .sort()
  const files = yield* Effect.forEach(relative, entry =>
    Effect.map(options.fs.stat(options.path.join(options.directory, entry)).pipe(Effect.option), info =>
      info._tag === 'Some' && info.value.type === 'File' ? entry : undefined,
    ),
  )

  return files.filter((entry): entry is string => entry !== undefined)
})

/** Every command file under one directory (recursively), parsed; a file with no body or an invalid name is ignored. */
export const loadClaudeCommands = Effect.fn('claude commands read')(function* (options: {
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
  readonly directory: string
}) {
  const files = yield* markdownFiles(options)
  const commands = yield* Effect.forEach(files, file =>
    Effect.gen(function* () {
      const name = file.slice(0, -3).split('/').join(':')
      if (Schema.decodeUnknownOption(ClaudeCommandName)(name)._tag === 'None') return undefined
      const text = yield* Effect.option(options.fs.readFileString(options.path.join(options.directory, file)))
      if (text._tag === 'None') return undefined
      const parsed = Frontmatter.parse(text.value)
      const body = parsed.body.trim()
      if (body === '') return undefined
      const description = Frontmatter.text(parsed.fields, 'description')
      const argumentHint = Frontmatter.text(parsed.fields, 'argument-hint')
      const allowedTools = Frontmatter.list(parsed.fields, 'allowed-tools')
      const model = Frontmatter.text(parsed.fields, 'model')
      const decoded = yield* Effect.result(
        decodeHeader({
          ...(description === undefined ? {} : { description }),
          ...(argumentHint === undefined ? {} : { argumentHint }),
          ...(allowedTools === undefined ? {} : { allowedTools }),
          ...(model === undefined ? {} : { model }),
        }),
      )
      if (decoded._tag === 'Failure') return undefined
      const command: ClaudeCommand = {
        name,
        description: decoded.success.description ?? firstLine(body),
        instructions: body,
        file: options.path.join(options.directory, file),
        ...(decoded.success.argumentHint === undefined ? {} : { argumentHint: decoded.success.argumentHint }),
        ...(decoded.success.allowedTools === undefined ? {} : { allowedTools: decoded.success.allowedTools }),
        ...(decoded.success.model === undefined ? {} : { model: decoded.success.model }),
      }

      return command
    }),
  )

  return commands.filter((command): command is ClaudeCommand => command !== undefined)
})
