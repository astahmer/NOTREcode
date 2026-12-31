import { type ScreenRow, type ScreenSpec, ScreenSpecs } from '@notrecode/cli-plugin/tui'
import { Schema } from 'effect'

/**
 * The Skills screen: `/skills` lists what this installation (`<home>/skills`) and the project offer, Enter shows the
 * picked one's own body (`skills.get`), `i` imports the ones another agent CLI keeps (`skills.importable` lists them, and
 * the import copies the files, never runs anything inside them) and `x` removes an installed one after a second press.
 * A skill in the project stays: its files belong to that project, so the screen says to delete them there instead.
 */

const SkillSummary = Schema.Struct({
  name: Schema.String,
  description: Schema.String,
  origin: Schema.Literals(['installed', 'project']),
  path: Schema.String,
  files: Schema.Array(Schema.String),
  pack: Schema.NullOr(Schema.String),
})

const SkillDetail = Schema.Struct({
  ...SkillSummary.fields,
  /** The SKILL.md body without its front matter: what the agent follows. */
  instructions: Schema.String,
  /** Every file's text, only when `skills.get` was asked for them. */
  contents: Schema.NullOr(Schema.Json),
})

const Importable = Schema.Struct({
  source: Schema.Literals(['claude', 'codex', 'opencode', 'pi', 'agents']),
  name: Schema.String,
  description: Schema.String,
  path: Schema.String,
  files: Schema.Array(Schema.String),
  status: Schema.Literals(['new', 'installed', 'differs', 'invalid']),
  reason: Schema.NullOr(Schema.String),
})

/**
 * What a row carries: its name, where it lives, and the harness, status and refusal reason of a row that is only
 * importable, so an action taken on it reads `skills.importable`'s own verdict instead of asking the kernel again.
 */
const Row = Schema.Struct({
  name: Schema.String,
  origin: Schema.optionalKey(Schema.String),
  source: Schema.optionalKey(Schema.String),
  status: Schema.optionalKey(Schema.String),
  reason: Schema.optionalKey(Schema.String),
})

const rowOf = (row: ScreenRow) => ScreenSpecs.decode(Row, row.data)

/** Whether importing the row would add one, replace a differing version or be refused, in a reader's words. */
const statusText = {
  new: 'new',
  installed: 'installed here',
  differs: 'a different version is installed',
  invalid: 'nothing to copy',
} satisfies Record<(typeof Importable.Type)['status'], string>

/** Why a copy cannot carry an importable skill: `skills.importable`'s status and reason, in a reader's words. */
const refusalOf = (skill: typeof Row.Type): string =>
  `${skill.source ?? 'the other agent CLI'}'s ${skill.name} cannot be imported: ${skill.reason ?? 'its files are not a skill folder a copy can carry'}`

const skillRows = (output: Schema.Json): ReadonlyArray<ScreenRow> =>
  ScreenSpecs.decode(Schema.Array(SkillSummary), output).map(skill => ({
    key: `skill:${skill.name}`,
    label: `${skill.origin === 'installed' ? '●' : '·'} ${skill.name}`,
    detail: `${skill.origin} · ${skill.description}`,
    section: skill.origin,
    data: { name: skill.name, origin: skill.origin },
  }))

/** The skills another agent CLI keeps and this one does not hold yet: the same files are left out of the list. */
const importRows = (output: Schema.Json): ReadonlyArray<ScreenRow> =>
  ScreenSpecs.decode(Schema.Array(Importable), output)
    .filter(skill => skill.status !== 'installed')
    .map(skill => ({
      key: `import:${skill.source}:${skill.name}`,
      label: `+ ${skill.name}`,
      detail: [skill.source, statusText[skill.status], skill.reason ?? skill.description].join(' · '),
      section: 'importable',
      data: {
        name: skill.name,
        source: skill.source,
        status: skill.status,
        ...(skill.reason === null ? {} : { reason: skill.reason }),
      },
    }))

const rows = (output: Schema.Json, also?: Schema.Json): ReadonlyArray<ScreenRow> => {
  const listed = [...skillRows(output), ...(also === undefined ? [] : importRows(also))]
  // No skill at all: one row names the two ways to get one, instead of an empty screen.
  return listed.length === 0
    ? [
        {
          key: 'empty',
          label: 'No skill yet',
          detail: 'notre packs install <folder> installs one; i imports the ones another agent CLI keeps',
          section: 'installed',
          data: {},
        },
      ]
    : listed
}

/** The picked skill in full: the instructions to follow, then where it lives and the files it keeps. */
const bodyText = (output: Schema.Json): string => {
  const detail = ScreenSpecs.decode(SkillDetail, output)
  return [detail.instructions, '', `${detail.origin} · ${detail.path}`, `files: ${detail.files.join(', ')}`].join('\n')
}

/** Every skill this installation and project offer, with the ones it could import; Enter shows one, `i` imports it, `x` removes it. */
const skillsScreen: ScreenSpec = {
  id: 'skills',
  title: 'Skills',
  slash: 'skills',
  load: { operation: 'skills.list', input: () => ({}) },
  also: { operation: 'skills.importable', input: () => ({}) },
  rows,
  actions: [
    {
      key: 'return',
      label: 'Show',
      operation: 'skills.get',
      input: row => {
        if (row.key === 'empty') throw new Error('there is no skill here yet: press i to import one, or <home>/skills holds none')
        const skill = rowOf(row)
        // Enter on a row that is only importable shows nothing: say why it cannot be imported, instead of inviting one.
        if (skill.origin === undefined) {
          if (skill.status === 'invalid') throw new Error(refusalOf(skill))
          throw new Error(`${skill.name} is not installed here: press i to import it first`)
        }
        return { name: skill.name }
      },
      confirm: false,
      after: 'result',
      format: bodyText,
    },
    {
      key: 'i',
      label: 'Import',
      operation: 'skills.import',
      input: row => {
        if (row.key === 'empty') throw new Error('there is no skill to import yet: press i to list the ones another agent CLI keeps')
        const skill = rowOf(row)
        if (skill.source === undefined || skill.origin !== undefined) throw new Error(`${skill.name} is already installed here`)
        // `skills.importable` already refused this one: the screen declines it here, and the kernel's own check stays.
        if (skill.status === 'invalid') throw new Error(refusalOf(skill))
        // `copy` writes the files under <home>/skills; nothing inside the skill is ever run. `~/.agents` is managed by Nix,
        // so a copy would go stale: it is linked instead.
        const mode = skill.source === 'agents' ? ('link' as const) : ('copy' as const)
        const imported = { source: skill.source, names: [skill.name], mode }
        return skill.status === 'differs' ? { ...imported, replace: true } : imported
      },
      confirm: true,
      after: 'reload',
    },
    {
      key: 'x',
      label: 'Remove',
      operation: 'skills.remove',
      input: row => {
        if (row.key === 'empty') throw new Error('there is no skill installed here yet: press i to import one')
        const skill = rowOf(row)
        if (skill.origin !== 'installed') throw new Error(`${skill.name} lives in the project: delete its folder there`)
        return { name: skill.name, confirm: true }
      },
      confirm: true,
      after: 'reload',
    },
  ],
}

export default skillsScreen
