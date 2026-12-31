import { defineScenes } from '@notrecode/ui-scenes/contracts'
import type { SkillDetail, SkillSummary } from '../src/contracts.ts'

/**
 * The Skills section's scenes (`plugins/skills/src/ui/skills.ts`, plans/sandbox.md chunk A): no skill at
 * all, the read still in flight, a read that failed, and the three rows a person meets — an installed skill, a skill that
 * lives in the project (its row offers no Remove, because `skills.remove` would not touch it) and one an installed pack
 * brought. A scene answers `skills.list` with the rows it shows and `skills.get` with the first row's instructions, so the
 * browser showcase, the screenshot runner and the scene test all render the same rows through the real section.
 *
 * Importing another agent CLI's skills is a write (and a read of folders on this machine), so no scene fakes it: the
 * importable rows are proven by the section's own test. `skills-loading` declares no fixture on purpose — its read never
 * settles, which is what the loading scene shows. `skills-phone` draws the populated scene at 390 px.
 */

const summary = (input: {
  readonly name: string
  readonly description: string
  readonly origin: SkillSummary['origin']
  readonly path: string
  readonly files: ReadonlyArray<string>
  readonly pack?: string
}): SkillSummary => ({
  name: input.name,
  description: input.description,
  origin: input.origin,
  path: input.path,
  files: input.files,
  pack: input.pack ?? null,
})

const skills: ReadonlyArray<SkillSummary> = [
  summary({
    name: 'conventional-commits',
    description: 'Write a commit title and body the changelog can read.',
    origin: 'installed',
    path: '~/.notrecode/skills/conventional-commits',
    files: ['SKILL.md', 'references/examples.md'],
  }),
  summary({
    name: 'release-notes',
    description: 'Turn a range of commits into the release notes this project ships.',
    origin: 'project',
    path: '/home/someone/dev/notrecode/skills/release-notes',
    files: ['SKILL.md'],
  }),
  summary({
    name: 'unslop',
    description: 'Turn an AI-looking interface into a designed one.',
    origin: 'installed',
    path: '~/.notrecode/skills/unslop',
    files: ['SKILL.md', 'references/checklist.md', 'references/type.md'],
    pack: 'ui-pack',
  }),
]

/** One row's instructions: the SKILL.md body without its front matter, which is what Show reads. */
const detail: SkillDetail = {
  ...summary({
    name: 'conventional-commits',
    description: 'Write a commit title and body the changelog can read.',
    origin: 'installed',
    path: '~/.notrecode/skills/conventional-commits',
    files: ['SKILL.md', 'references/examples.md'],
  }),
  instructions: [
    'Conventional Commit titles: `<type>(<scope>): <summary>` in the imperative, under 72 characters.',
    '',
    'The body says why, then the red/green evidence: the test that failed before the change and the run that passed after it.',
  ].join('\n'),
  contents: null,
}

const listed = (each: ReadonlyArray<SkillSummary>) => ({ ok: true as const, output: each })

export default defineScenes({
  plugin: 'skills',
  scenes: [
    {
      id: 'skills-empty',
      label: 'No skill installed and none in the project',
      state: 'empty',
      viewport: 'desktop',
      fixtures: [{ operation: 'skills.list', reply: listed([]) }],
    },
    { id: 'skills-loading', label: 'Reading the skills', state: 'loading', viewport: 'desktop', fixtures: [] },
    {
      id: 'skills-error',
      label: 'The read failed',
      state: 'error',
      viewport: 'desktop',
      fixtures: [{ operation: 'skills.list', reply: { ok: false, error: 'SkillsStorageFailure: database is locked — check the SQLite file' } }],
    },
    {
      id: 'skills-populated',
      label: 'An installed skill, a project skill with no Remove, and one from a pack',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [
        { operation: 'skills.list', reply: listed(skills) },
        { operation: 'skills.get', reply: { ok: true, output: detail } },
      ],
    },
    {
      id: 'skills-phone',
      label: 'The skills on a phone',
      state: 'phone',
      viewport: 'phone',
      fixtures: [
        { operation: 'skills.list', reply: listed(skills) },
        { operation: 'skills.get', reply: { ok: true, output: detail } },
      ],
    },
  ],
})
