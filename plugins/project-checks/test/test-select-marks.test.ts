import * as NodeServices from '@effect/platform-node/NodeServices'
import { describe, it } from '@effect/vitest'
import { Effect, Option } from 'effect'
import { expect } from 'vitest'
import { TestSelectCore } from '../src/test-select.ts'

/**
 * Reader marks answer a Markdown note no module imports: a unit file whose own source, or a repository module it loaded,
 * spells where the note lives. In-process; the record, the sources and the change are given, so each case is one call
 * of the shipped `answer`.
 *
 * The case that made this file (2026-12-08): `plugins/plugin-manager/src/whats-new.ts` lists `docs/catalog/changes/*.md`
 * and every runtime test loads it, so the mark "spells `.md` and finds the tree" put 623 unit files behind an edit of
 * `apps/web/DESIGN.md` or of any skill. A note is read by a module that spells one of its folders.
 */

const root = '/checkout'

const sources = new Map([
  // Loaded by the runtime tests: reads one folder of notes, which it spells, and names a surface that is also a folder.
  [
    'plugins/manager/src/whats-new.ts',
    `const folder = path.join(import.meta.dirname, '..', 'docs', 'catalog', 'changes')\nconst notes = names.filter(name => name.endsWith('.md'))\nconst surfaces = ['web', 'cli']\n`,
  ],
  ['plugins/manager/test/boot.test.ts', `import { boot } from '../src/whats-new.ts'\n`],
  // A check that spells the skills folder and Markdown: the reader of a skill.
  [
    'tooling/skills/test/skills.test.ts',
    `const dir = new URL('../../../.agents/skills', import.meta.url)\nconst files = names.filter(name => name.endsWith('SKILL.md'))\n`,
  ],
  // A check that every plugin keeps a README.
  ['tooling/readmes/test/readmes.test.ts', `const plugins = new URL('../../../plugins/', import.meta.url)\nconst readme = 'README.md'\n`],
  // Names the skills folder and a Markdown file in a comment only: its code reads neither.
  ['tooling/comment/test/comment.test.ts', `// see .agents/skills and its 'SKILL.md'\nexport const one = 1\n`],
  // A check that reads every note at the root of the checkout.
  ['tooling/notes/test/root.test.ts', `const rootNotes = names.filter(name => name.endsWith('.md'))\nconst cwd = process.cwd()\n`],
])

const record = JSON.stringify({
  projects: {
    unit: {
      modules: [
        'plugins/manager/src/whats-new.ts',
        'plugins/manager/test/boot.test.ts',
        'tooling/skills/test/skills.test.ts',
        'tooling/notes/test/root.test.ts',
        'tooling/readmes/test/readmes.test.ts',
        'tooling/comment/test/comment.test.ts',
      ],
      files: {
        'plugins/manager/test/boot.test.ts': { deps: [0, 1] },
        'tooling/skills/test/skills.test.ts': { deps: [2] },
        'tooling/notes/test/root.test.ts': { deps: [3] },
        'tooling/readmes/test/readmes.test.ts': { deps: [4] },
        'tooling/comment/test/comment.test.ts': { deps: [5] },
      },
    },
  },
})

/** `answer` asks for the platform services its readers may use; the readers here are in memory and use none. */
const selected = (path: string) =>
  Effect.gen(function* () {
    const records = yield* TestSelectCore.foldRecords({ cwd: root, texts: [record] })
    const universe = [...sources.keys()].filter(file => file.endsWith('.test.ts'))
    const text = (file: string) => Effect.succeed(sources.get(file.slice(root.length + 1)) ?? '')
    const same = () => Effect.succeed(Option.some('# Note\n'))
    const answer = yield* TestSelectCore.answer({
      root,
      changes: [{ status: 'M', path }],
      records,
      traces: Option.none(),
      universe: Effect.succeed(universe),
      text,
      after: same,
      before: same,
    })

    return answer._tag === 'Selected' ? answer.files : ['FULL']
  }).pipe(Effect.provide(NodeServices.layer))

describe('reader marks for Markdown notes', () => {
  it.effect('an edited design note is not read by a module that spells another folder of notes and the word web', () =>
    Effect.gen(function* () {
      expect(yield* selected('apps/web/DESIGN.md')).not.toContain('plugins/manager/test/boot.test.ts')
    }),
  )

  it.effect('an edited skill is read by the check that spells the skills folder, not by the runtime tests', () =>
    Effect.gen(function* () {
      const files = yield* selected('.agents/skills/ask-rephrased/SKILL.md')
      expect(files).toContain('tooling/skills/test/skills.test.ts')
      expect(files).not.toContain('plugins/manager/test/boot.test.ts')
    }),
  )

  it.effect('a file that names the skills folder in a comment only is not its reader', () =>
    Effect.gen(function* () {
      expect(yield* selected('.agents/skills/ask-rephrased/SKILL.md')).not.toContain('tooling/comment/test/comment.test.ts')
    }),
  )

  it.effect('a note in the folder a module spells is still read by that module', () =>
    Effect.gen(function* () {
      expect(yield* selected('docs/catalog/changes/backlog.md')).toContain('plugins/manager/test/boot.test.ts')
    }),
  )

  it.effect('a plugin README is read by the check that spells README.md and the plugins folder', () =>
    Effect.gen(function* () {
      const files = yield* selected('plugins/memory/README.md')
      expect(files).toContain('tooling/readmes/test/readmes.test.ts')
      expect(files).not.toContain('plugins/manager/test/boot.test.ts')
    }),
  )

  it.effect('a note at the root of the checkout has no folder to spell: every Markdown reader runs', () =>
    Effect.gen(function* () {
      const files = yield* selected('CONTRIBUTING.md')
      expect(files).toContain('tooling/notes/test/root.test.ts')
      expect(files).toContain('plugins/manager/test/boot.test.ts')
    }),
  )
})
