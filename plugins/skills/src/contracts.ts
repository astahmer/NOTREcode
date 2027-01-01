import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'

/**
 * Skills: a folder holding a `SKILL.md` (front matter `name` and `description`, then the instructions) and the files it
 * refers to. Installed skills live under `<home>/skills/<name>/` (packs put them there); project skills under
 * `<project>/.agents/skills/<name>/` and `<project>/.claude/skills/<name>/`. An agent finds them with `skills.list` or
 * `tools.search` and reads one on demand with `skills.get`, so a skill costs no context until it is needed.
 */

export const SkillName = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9._-]{0,63}$/)).annotate({
  description: 'Lower-case letters, digits, ".", "_" and "-"; at most 64 characters.',
})

/** A path inside the skill folder: relative, `/`-separated, no `..` segment, not the provenance marker. */
const isSkillFilePath = (path: string) =>
  path.length > 0 &&
  path.length <= 256 &&
  !path.startsWith('/') &&
  !/[\0\\]/.test(path) &&
  !path.split('/').some(segment => segment === '..' || segment === '' || segment === '.') &&
  !path.startsWith('.notrecode-skill')

/** Bytes one skill file may hold; a skill is instructions and small references, not an asset store. */
export const maxSkillFileBytes = 256 * 1024
/** Files one skill may hold. */
export const maxSkillFiles = 64

// The keys are checked as a whole: a key Schema on a Record drops keys that fail instead of refusing them.
export const SkillFiles = Schema.Record(Schema.String, Schema.String.check(Schema.isMaxLength(maxSkillFileBytes))).check(
  Schema.makeFilter(files => {
    const names = Object.keys(files)
    const bad = names.find(name => !isSkillFilePath(name))
    if (bad !== undefined) return `${bad} is not a path inside the skill folder (relative, no "..", no backslash)`
    if (!names.includes('SKILL.md')) return 'a skill needs a SKILL.md'
    return names.length <= maxSkillFiles ? true : `a skill holds at most ${maxSkillFiles} files`
  }),
)
export type SkillFiles = typeof SkillFiles.Type

/** `installed`: under `<home>/skills` (written by `skills.add`, usually through a pack). `project`: in the project. */
export const SkillOrigin = Schema.Literals(['installed', 'project'])
export type SkillOrigin = typeof SkillOrigin.Type

export const SkillSummary = Schema.Struct({
  name: Schema.String,
  description: Schema.String,
  origin: SkillOrigin,
  /** The skill folder. */
  path: Schema.String,
  /** Paths relative to the folder, `SKILL.md` first. */
  files: Schema.Array(Schema.String),
  /** The pack that added it, for installed skills. */
  pack: Schema.NullOr(Schema.String),
  /** For a custom command: the argument hint shown after `/name`, when the file declares one. */
  argumentHint: Schema.optionalKey(Schema.String),
  /** For a custom command: the Claude Code `allowed-tools` front matter field, when the file declares one. */
  allowedTools: Schema.optionalKey(Schema.Array(Schema.String)),
  /** For a custom command: the Claude Code `model` front matter field, when the file declares one. */
  model: Schema.optionalKey(Schema.String),
})
export type SkillSummary = typeof SkillSummary.Type

export const SkillDetail = Schema.Struct({
  ...SkillSummary.fields,
  /** The SKILL.md body without its front matter: the instructions to follow. */
  instructions: Schema.String,
  /** Every file's text when `files: true` was asked (pack export reads skills this way). */
  contents: Schema.NullOr(SkillFiles),
})
export type SkillDetail = typeof SkillDetail.Type

export class SkillNotFound extends Schema.TaggedError<SkillNotFound>()('SkillNotFound', {
  name: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

export class SkillConflict extends Schema.TaggedError<SkillConflict>()('SkillConflict', {
  name: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

export class SkillsStorageFailure extends Schema.TaggedError<SkillsStorageFailure>()('SkillsStorageFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

const SkillsError = Schema.Union([SkillNotFound, SkillConflict, SkillsStorageFailure])

const thread = Schema.optionalKey(Schema.String).annotate({ description: 'Use the project of this thread for skill discovery.' })

export const skillsList = defineOperation({
  id: 'skills.list',
  kind: 'query',
  exposure: ['default'],
  description:
    'Skills this installation and project offer (reusable instructions in SKILL.md folders): name, description, origin and files. `query` keeps the skills whose name or description contains it. Read one with skills.get before following it.',
  input: Schema.Struct({
    thread,
    project: Schema.optionalKey(Schema.String).annotate({ description: 'Project folder selected before the thread is created.' }),
    query: Schema.optionalKey(Schema.String),
  }),
  output: Schema.Array(SkillSummary),
  error: SkillsError,
})

export const skillsGet = defineOperation({
  id: 'skills.get',
  kind: 'query',
  exposure: ['default'],
  description:
    "One skill's instructions (the SKILL.md body) and its file list; `files: true` adds every file's text. Load a skill this way when its description matches the task, then follow it.",
  input: Schema.Struct({ thread, name: Schema.String, files: Schema.optionalKey(Schema.Boolean) }),
  output: SkillDetail,
  error: SkillsError,
})

/**
 * Where an installed skill came from, so its history can be read from there: a repository the owner of the pack named
 * (`https`, `ssh` or `git@` only: the URL is untrusted input), the skill's folder inside it, and the commit installed.
 */
export const SkillSource = Schema.Struct({
  repository: Schema.String.check(Schema.isPattern(/^(?:https:\/\/|ssh:\/\/|git@)[^\s]+$/u)).annotate({
    description: 'The repository URL the pack declares (`https://`, `ssh://` or `git@`).',
  }),
  /** The skill's folder inside the repository: relative, no `..`, no backslash. */
  path: Schema.String.check(Schema.isPattern(/^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[^\\]*$/u)).annotate({
    description: 'The skill folder inside the repository: relative, with no `..` and no backslash.',
  }),
  commit: Schema.NullOr(Schema.String).annotate({ description: 'The commit installed, or null when the pack named none.' }),
})
export type SkillSource = typeof SkillSource.Type

export const skillsAdd = defineOperation({
  id: 'skills.add',
  kind: 'mutation',
  asksAs: 'adds a skill',
  description:
    'Install a skill folder under <home>/skills/<name>. Refuses an existing name unless `replace: true`. Runs only when the person asked; skills.remove reverses it.',
  input: Schema.Struct({
    name: SkillName,
    files: SkillFiles,
    /** The pack installing it, shown by skills.list. */
    pack: Schema.optionalKey(Schema.String),
    /** The repository the pack declares for it: what `skills.history` reads when the folder is in no checkout. */
    source: Schema.optionalKey(
      SkillSource.annotate({ description: 'The repository the pack declares for it: what `skills.history` reads when the folder is in no checkout.' }),
    ),
    replace: Schema.optionalKey(Schema.Boolean),
  }),
  output: SkillSummary,
  error: SkillsError,
})

export const skillsRemove = defineOperation({
  id: 'skills.remove',
  kind: 'mutation',
  asksAs: 'removes a skill',
  exposure: ['admin'],
  description:
    'Delete an installed skill folder (<home>/skills/<name>); project skills are files in the project and stay. Destructive: requires confirm: true. Runs only when the person asked.',
  input: Schema.Struct({ name: SkillName, confirm: Schema.Literal(true) }),
  output: Schema.Struct({ name: Schema.String, removed: Schema.Boolean }),
  error: SkillsError,
})

/** The other agent CLIs whose skills this installation can import: Claude Code, Codex, opencode, pi and the shared `~/.agents`. */
export const HarnessSkillSource = Schema.Literals(['claude', 'codex', 'opencode', 'pi', 'agents'])
export type HarnessSkillSource = typeof HarnessSkillSource.Type

/**
 * One skill another agent CLI keeps: `new` (not installed here), `installed` (the same files), `differs` (a version is
 * installed, the files differ) or `invalid` (copy would refuse it; `reason` says why, and `link` may still work).
 */
export const ImportableSkill = Schema.Struct({
  source: HarnessSkillSource,
  /** Account profile that supplied this folder, when explicitly selected. */
  profile: Schema.optional(Schema.String),
  name: Schema.String,
  description: Schema.String,
  /** The skill folder in the other agent CLI. */
  path: Schema.String,
  /** Paths relative to the folder, `SKILL.md` first. */
  files: Schema.Array(Schema.String),
  status: Schema.Literals(['new', 'installed', 'differs', 'invalid']),
  reason: Schema.NullOr(Schema.String),
})
export type ImportableSkill = typeof ImportableSkill.Type

export const skillsImportable = defineOperation({
  id: 'skills.importable',
  kind: 'query',
  exposure: ['admin'],
  description:
    'Skills other agent CLIs keep (Claude Code, Codex, opencode, pi and the shared ~/.agents): name, description, folder, files and whether importing would add one (new), find the same files (installed) or differ (differs). Read-only; import one with skills.import.',
  input: Schema.Struct({ source: Schema.optionalKey(HarnessSkillSource) }),
  output: Schema.Array(ImportableSkill),
  error: SkillsStorageFailure,
})

export const skillsImport = defineOperation({
  id: 'skills.import',
  kind: 'mutation',
  asksAs: 'imports skills',
  exposure: ['admin'],
  description:
    'Copies (or links) skills of another agent CLI into <home>/skills, where skills.list and skills.get find them. Copy writes the files (pack `import:<source>`); link makes a symbolic link to the original folder, so edits there show here and skills.remove deletes only the link. Runs only when the person asked; skills.remove reverses it.',
  input: Schema.Struct({
    source: HarnessSkillSource,
    names: Schema.Array(SkillName).check(Schema.isMinLength(1)),
    mode: Schema.Literals(['copy', 'link']),
    replace: Schema.optionalKey(Schema.Boolean),
  }),
  output: Schema.Array(SkillSummary),
  error: SkillsError,
})

/**
 * One skill load, recorded where it happened: an agent's tool call that opened a skill, or a person's `/skill`. Its span
 * carries only the skill name and who loaded it, which the tracing store totals per hour for `analytics.skills`.
 */
export const skillsLoaded = defineOperation({
  id: 'skills.loaded',
  kind: 'mutation',
  description: 'Records that an agent or a person loaded a skill. Runs only when the skills plugin reads a load in a message.',
  input: Schema.Struct({ name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)), by: Schema.Literals(['agent', 'human']) }),
  output: Schema.Void,
  error: Schema.Never,
})

/** One commit that changed a skill's folder. */
export const SkillCommit = Schema.Struct({
  commit: Schema.String,
  title: Schema.String,
  author: Schema.String,
  /** Author time, epoch milliseconds. */
  at: Schema.Number,
})
export type SkillCommit = typeof SkillCommit.Type

/** `unknown` is not `none`: with no checkout and no declared repository nobody has looked, so the answer says so. */
export const SkillHistory = Schema.Struct({
  name: Schema.String,
  /** `checkout`: the repository the folder lives in; `remote`: the repository the pack declared; `unknown`: nobody could look. */
  source: Schema.Literals(['checkout', 'remote', 'unknown']),
  commits: Schema.Array(SkillCommit),
  /** Why the history is unknown, with the next step; null when it was read. */
  reason: Schema.NullOr(Schema.String),
})
export type SkillHistory = typeof SkillHistory.Type

export const skillsHistory = defineOperation({
  id: 'skills.history',
  kind: 'query',
  // The repository is the workspace plugin's: without it a skill in a checkout answered `source: unknown`.
  callsOthersById: ['vcs.log'],
  exposure: ['default'],
  description:
    'The recent commits that changed one skill, newest first (commit, title, author, time), read from the checkout its folder lives in, else from the repository its pack declared (a read-only partial clone). A skill with neither answers `source: unknown` with the reason, never an empty list. Read-only.',
  input: Schema.Struct({
    name: Schema.String.annotate({ description: 'The skill name, as `skills.list` prints it.' }),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 })).annotate({ description: 'Most commits to list (1–200).' })),
  }),
  output: SkillHistory,
  error: Schema.Union([SkillNotFound, SkillsStorageFailure]),
})

export const SkillDiff = Schema.Struct({ name: Schema.String, commit: Schema.String, patch: Schema.String, truncated: Schema.Boolean })
export type SkillDiff = typeof SkillDiff.Type

export const skillsDiff = defineOperation({
  id: 'skills.diff',
  kind: 'query',
  callsOthersById: ['vcs.diff', 'vcs.log', 'vcs.show'],
  exposure: ['default'],
  description:
    "What one commit changed in one skill's folder, as a unified patch limited to that folder's files (`truncated` says a file's patch was cut). Take the commit from skills.history. Read-only.",
  input: Schema.Struct({
    name: Schema.String.annotate({ description: 'The skill name, as `skills.list` prints it.' }),
    commit: Schema.String.annotate({ description: 'The commit id `skills.history` lists.' }),
  }),
  output: SkillDiff,
  error: Schema.Union([SkillNotFound, SkillsStorageFailure]),
})

export const operations = [skillsList, skillsGet, skillsHistory, skillsDiff, skillsAdd, skillsRemove, skillsImportable, skillsImport, skillsLoaded] as const
