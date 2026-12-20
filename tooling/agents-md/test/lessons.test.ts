import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { AgentsMd, checkLessons, lessonChecks } from '../agents-md.ts'

/** A SKILL.md with a lessons section followed by another `##` section, so the parser has to stop where the section stops. */
const skill = (entries: ReadonlyArray<string>) =>
  `# Skill\n\n## Lessons\n\n${entries.length === 0 ? '' : `${entries.join('\n')}\n\n`}## Next\n\n1. \`not-a-lesson\` — an item outside the section.\n`

/** One lesson line: the rule, its why, the date it landed, the source that taught it and, when a check owns it, that check. */
const lesson = (rule: string, why: string, date: string, source: string, enforcedBy?: string) =>
  `- **${rule}** Why: ${why} [${date} | ${source}${enforcedBy === undefined ? '' : ` | enforced-by: ${enforcedBy}`}]`

const tree = (files: Record<string, string>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* fs.makeTempDirectoryScoped()
    for (const [file, text] of Object.entries(files)) {
      yield* fs.makeDirectory(path.dirname(path.join(root, file)), { recursive: true })
      yield* fs.writeFileString(path.join(root, file), text)
    }

    return root
  })

describe('lessons', () => {
  it('one line carries the rule, its why, the date, the source and an optional check', () => {
    const section = AgentsMd.lessons(
      skill([
        lesson('Re-check a seat claim before folding it.', 'a seat answer is untrusted text', '2026-12-08', 'thread r99-lessons'),
        lesson('Name the falsifier in the question.', 'both blind seats scored the shape and missed the test', '2026-12-08', 'commit 3850c1bb', 'fmt:check'),
      ]),
    )
    assert.strictEqual(section.heading, 3)
    assert.deepStrictEqual(section.problems, [])
    assert.deepStrictEqual(section.entries, [
      {
        rule: 'Re-check a seat claim before folding it.',
        why: 'a seat answer is untrusted text',
        date: '2026-12-08',
        source: 'thread r99-lessons',
        enforcedBy: undefined,
        line: 5,
      },
      {
        rule: 'Name the falsifier in the question.',
        why: 'both blind seats scored the shape and missed the test',
        date: '2026-12-08',
        source: 'commit 3850c1bb',
        enforcedBy: 'fmt:check',
        line: 6,
      },
    ])
    assert.deepStrictEqual(AgentsMd.lessons('# Skill\n\nNo section here.\n'), { heading: undefined, entries: [], problems: [] })
  })

  it('a lesson without a why, a date or a source is refused', () => {
    const problemsOf = (entry: string) => AgentsMd.lessons(skill([entry])).problems.map(problem => problem.problem)
    assert.deepStrictEqual(problemsOf('- **No label.** Because the fixed format needs one. [2026-12-08 | thread t]'), ['unparsed-entry'])
    assert.deepStrictEqual(problemsOf('- **Short why.** Why: broke. [2026-12-08 | thread t]'), ['missing-why'])
    assert.deepStrictEqual(problemsOf('- **No date.** Why: a lesson needs the day it landed. [thread t]'), ['missing-date', 'missing-source'])
    assert.deepStrictEqual(problemsOf('- **No source.** Why: a lesson names the thread that taught it. [2026-12-08]'), ['missing-source'])
    assert.deepStrictEqual(problemsOf('- **Bad date.** Why: the date has a fixed shape. [2026-13-01 | thread t]'), ['missing-date'])
    assert.deepStrictEqual(problemsOf('- **Wrapped.** Why: an entry that wraps here. [2026-12-08 | thread t]\n  and continues below.'), ['unparsed-entry'])
    // The metadata is a plain bracketed field, never an HTML comment: the link checker strips comments before any prose reads them.
    assert.deepStrictEqual(problemsOf('- **Hidden metadata.** Why: a comment is invisible to every check. <!-- 2026-12-08, thread t -->'), [
      'missing-date',
      'missing-source',
    ])
  })

  it('an empty section and an unknown check id are refused', () => {
    const empty = AgentsMd.lessons('# Skill\n\n## Lessons\n\nNothing yet.\n')
    assert.deepStrictEqual(
      empty.problems.map(problem => [problem.line, problem.problem]),
      [[3, 'empty-section']],
    )
    assert.deepStrictEqual(
      AgentsMd.lessons(skill([lesson('A rule.', 'why it exists', '2026-12-08', 'thread t', 'no:such-check')])).problems.map(problem => problem.problem),
      ['unknown-check'],
    )
  })

  it('a fenced example is not a section and not an entry', () => {
    assert.deepStrictEqual(
      AgentsMd.lessons('# Skill\n\n```md\n## Lessons\n\n- **Example.** Why: a fenced example is code, not a lesson. [2026-12-08 | thread t]\n```\n'),
      { heading: undefined, entries: [], problems: [] },
    )
    const fenced = AgentsMd.lessons(
      `# Skill\n\n## Lessons\n\n${lesson('A real rule.', 'a real lesson exists here', '2026-12-08', 'thread t')}\n\n\`\`\`\n- **Example.** Why: a fenced example stays code. [2026-12-08 | thread t]\n\`\`\`\n`,
    )
    assert.deepStrictEqual(
      fenced.entries.map(entry => entry.rule),
      ['A real rule.'],
    )
    assert.deepStrictEqual(fenced.problems, [])
  })

  it.effect('a rule already stated in another skill is refused, whatever its date', () =>
    Effect.gen(function* () {
      const root = yield* tree({
        '.agents/skills/one/SKILL.md': skill([lesson('One accent, used rarely.', 'two accents contradict each other', '2026-12-01', 'thread a')]),
        '.agents/skills/two/SKILL.md': skill([lesson('One accent, used rarely', 'the same rule, re-dated and reworded lightly', '2026-12-08', 'thread b')]),
      })
      const check = yield* checkLessons({ root })
      assert.deepStrictEqual(
        check.problems.map(problem => [problem.file, problem.problem]),
        [['.agents/skills/two/SKILL.md', 'duplicate-rule']],
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('a section past the per-file budget is refused', () =>
    Effect.gen(function* () {
      const entries = Array.from({ length: 11 }, (_, index) =>
        lesson(`Distinct lesson ${index}.`, 'each rule below is checkable on its own', '2026-12-08', 'thread t'),
      )
      const root = yield* tree({ '.agents/skills/many/SKILL.md': skill(entries) })
      const check = yield* checkLessons({ root })
      assert.deepStrictEqual(
        check.problems.map(problem => [problem.problem, problem.line]),
        [['over-budget', 15]],
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('only a repo-owned skill carries lessons in its SKILL.md; a vendored skill gets a sibling file, a repo-owned one does not', () =>
    Effect.gen(function* () {
      const root = yield* tree({
        '.agents/skills/owned/SKILL.md': skill([lesson('An owned lesson.', 'the repo owns this skill', '2026-12-08', 'thread t')]),
        '.agents/skills/owned/LESSONS.md': `${lesson('A sibling nobody loads.', 'skills.get returns the SKILL.md body only', '2026-12-08', 'thread t')}\n`,
        '.agents/skills/vendored/SKILL.md': skill([lesson('A vendored lesson.', 'the repo does not own this skill', '2026-12-08', 'thread t')]),
        '.agents/skills/vendored/PROVENANCE.md': '# Vendored\n\nA copy of another project, with its LICENSE.\n',
        '.agents/skills/vendored/LESSONS.md': `${lesson('A sibling lesson.', 'the vendored copy stays byte-identical', '2026-12-08', 'thread t')}\n`,
      })
      const check = yield* checkLessons({ root })
      assert.deepStrictEqual(
        check.problems.map(problem => [problem.file, problem.problem]),
        [
          ['.agents/skills/owned/LESSONS.md', 'wrong-store'],
          ['.agents/skills/vendored/SKILL.md', 'vendored-section'],
        ],
      )
      assert.deepStrictEqual(
        check.entries.map(entry => entry.rule).toSorted(),
        ['A sibling lesson.', 'An owned lesson.'],
        'a lesson in a vendored SKILL.md is not read at all, and a vendored sibling file still has to be well formed',
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect(
    'the real tree keeps every lessons entry honest and every enforced-by resolvable',
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path
        const root = path.resolve(import.meta.dirname, '../../..')
        const check = yield* checkLessons({ root })
        assert.deepStrictEqual(
          check.problems.map(problem => `${problem.file}:${problem.line ?? '-'}: ${problem.problem}`),
          [],
          'A lesson is one line: `- **Rule.** Why: …. [YYYY-MM-DD | thread <name>]`. Fix or delete the entry this names.',
        )
        assert.deepStrictEqual(
          check.retire.map(entry => `${entry.file}:${entry.line}`),
          [],
          'Delete every lesson a check now enforces: the check is the rule, so the entry goes and `enforced-by:` only survives in the commit that removes it.',
        )
        assert.include(check.files, 'apps/web/DESIGN.md', 'the walk reads DESIGN.md, where design rules land')
        assert.isAtLeast(check.files.length, 22, 'the walk reads every skill, its sibling lessons file and DESIGN.md')
        assert.isAtLeast(
          check.entries.filter(entry => entry.file === '.agents/skills/ask-council/SKILL.md').length,
          3,
          'the council skill seeds the first lessons section: a walk that finds nothing proves nothing',
        )
      }).pipe(Effect.provide(NodeServices.layer)),
    15_000,
  )

  it.effect('every check id enforced-by may name resolves to a real command', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = path.resolve(import.meta.dirname, '../../..')
      const scripts: ReadonlyArray<string> = Object.keys(JSON.parse(yield* fs.readFileString(path.join(root, 'package.json'))).scripts ?? {})
      assert.isAtLeast(Object.keys(lessonChecks).length, 5, 'the table names the real checks a lesson can retire into')
      for (const [id, check] of Object.entries(lessonChecks)) {
        assert.isNotEmpty(check.detail, `${id} says what it proves`)
        const run = /^node --run (\S+)(.*)$/.exec(check.command)
        assert.isDefined(run, `${id} runs through a script: ${check.command}`)
        assert.include(scripts, run?.[1], `${id} names a script package.json has`)
        for (const token of (run?.[2] ?? '').split(/\s+/).filter(token => token.endsWith('.ts')))
          assert.isTrue(yield* fs.exists(path.join(root, token)), `${id} names an existing file: ${token}`)
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
