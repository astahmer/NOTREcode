import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { AgentsMd, checkLinks, checkMentions, checkSkills, checkVision } from '../agents-md.ts'

const sample = `# x

## Skills

Load the matching skill before the work it covers:

1. \`adopt-from-reference\` — borrowing.
2. \`unslop\`, \`mobile-native\` — web UI.

Shared skills (\`focused-validation\`) live in ~/.agents/skills.

## Next

1. \`not-a-skill\` — another section.
`

describe('AGENTS.md checks', () => {
  it('a working plan is archived as a snapshot under plans/work/, dated or not, and nowhere else', () => {
    assert.isTrue(AgentsMd.archivedWorkingPlan('work/notifications.md'))
    assert.isTrue(AgentsMd.archivedWorkingPlan('work/notifications.v2026-11-27.md'))
    assert.isFalse(AgentsMd.archivedWorkingPlan('notifications.v2026-11-27.md'))
    assert.isFalse(AgentsMd.archivedWorkingPlan('work/nested/notifications.v2026-11-27.md'))
    assert.isFalse(AgentsMd.archivedWorkingPlan('work/notifications.v2026-11.md'))
    assert.isFalse(AgentsMd.archivedWorkingPlan('13-cli.md'))
  })

  it.effect('a dated snapshot is indexed once but its machine-local links stay out of the live link check, while a live plan keeps failing', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped()
      const write = (file: string, text: string) =>
        Effect.flatMap(fs.makeDirectory(path.dirname(path.join(root, file)), { recursive: true }), () => fs.writeFileString(path.join(root, file), text))
      // Both plans carry the same dead reference; only the one that is not an archived snapshot may fail the check.
      const dead = 'See [the reference](~/.references/effect/README.md).\n'
      yield* write('plans/work/README.md', '# Working plans\n\n| Plan |\n| --- |\n| [notifications](notifications.v2026-11-27.md) |\n')
      yield* write('plans/work/notifications.v2026-11-27.md', `# Notifications\n\n${dead}`)
      yield* write('plans/13-cli.md', `# CLI\n\n${dead}`)

      const snapshots: Array<string> = []
      const live: Array<string> = []
      for (const entry of yield* fs.readDirectory(path.join(root, 'plans'), { recursive: true })) {
        if (!entry.endsWith('.md')) continue
        if (AgentsMd.archivedWorkingPlan(entry)) snapshots.push(path.basename(entry))
        else live.push(path.join('plans', entry))
      }
      const indexed = AgentsMd.links(yield* fs.readFileString(path.join(root, 'plans/work/README.md')))
        .map(link => link.path)
        .filter(file => AgentsMd.archivedWorkingPlan(path.join('work', file)))
      assert.deepStrictEqual(snapshots.toSorted(), ['notifications.v2026-11-27.md'], 'a dated snapshot is an archived plan')
      assert.deepStrictEqual(indexed.toSorted(), snapshots.toSorted(), 'the index still names it, and only once')
      assert.deepStrictEqual(live.toSorted(), ['plans/13-cli.md', 'plans/work/README.md'], 'a plan outside work/, and the index itself, stay live')
      const check = yield* checkLinks({ root, files: live })
      assert.deepStrictEqual(
        check.dead.map(entry => entry.file),
        ['plans/13-cli.md'],
        'the live plan is checked; the snapshot is exempt, not the whole repository',
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it('the skills index is the backticked names opening each list item of the Skills section, prose excluded', () => {
    assert.deepStrictEqual(AgentsMd.skillIndex(sample), ['adopt-from-reference', 'unslop', 'mobile-native'])
    assert.deepStrictEqual(AgentsMd.skillIndex('# no skills section\n'), [])
  })

  it('relative links keep their anchor, and skip URLs, images, code blocks and inline code', () => {
    const text = [
      'See [a](plans/a.md#x), [b](https://e.com), [c](#top), [d](mailto:x@y).',
      '[e](<plans/a file.md> "the title"), ![shot](assets/gone.png)',
      '```md',
      '[f](gone.md)',
      '```',
      'A documented example: `[g](gone.md)` and `~~[h](gone.md)~~`.',
      '',
      '1. [i](../i.md)',
    ].join('\n')
    assert.deepStrictEqual(AgentsMd.links(text), [
      { path: 'plans/a.md', anchor: 'x' },
      { path: '', anchor: 'top' },
      { path: 'plans/a file.md', anchor: undefined },
      { path: '../i.md', anchor: undefined },
    ])
    // A `/`-prefixed link is a route of the built site (`/builder/`), not a repository path this walk could resolve.
    assert.deepStrictEqual(AgentsMd.links('[route](/builder/), [site](https://e.com), [in-page](#top)'), [{ path: '', anchor: 'top' }])
  })

  it('a SKILL.md front matter names its own directory, describes when to load it, and stays inside the five keys a harness reads', () => {
    const front = (fields: string) => `---\n${fields}---\n\n# Body\n`
    const kinds = (fields: string) => AgentsMd.skillFrontMatter(front(fields), 'good-name').map(problem => problem.problem)
    assert.deepStrictEqual(kinds('name: good-name\ndescription: Load it when the need shows up.\n'), [])
    assert.deepStrictEqual(kinds('name: other-name\ndescription: Load it when the need shows up.\n'), ['name-mismatch'])
    assert.deepStrictEqual(kinds('name: good-name\n'), ['description-missing'])
    assert.deepStrictEqual(kinds('name: good-name\ndescription: Load it.\nwhen: never\n'), ['unknown-key'])
    assert.deepStrictEqual(kinds(`name: good-name\ndescription: ${'x'.repeat(1025)}\n`), ['description-too-long'])
    assert.deepStrictEqual(
      AgentsMd.skillFrontMatter('# no front matter\n', 'good-name').map(problem => problem.problem),
      ['front-matter-missing'],
    )
    // The three optional keys the repository writes today stay allowed, `metadata:`'s indented block included.
    assert.deepStrictEqual(kinds('name: good-name\ndescription: Load it.\ndisable-model-invocation: true\nlicense: MIT\nmetadata:\n  author: someone\n'), [])
  })

  it('anchors are GitHub heading slugs (spaces become one `-` each, duplicates count up) plus explicit id and name targets', () => {
    const text = [
      '# Plan',
      '## Wave 1 — make it real',
      '### `Schema.d.ts` and [links](x.md)',
      '## Plan',
      '',
      '```md',
      '## not a heading',
      '```',
      '',
      '<a id="custom-anchor"></a>',
    ].join('\n')
    assert.deepStrictEqual(AgentsMd.anchors(text), ['plan', 'wave-1--make-it-real', 'schemadts-and-links', 'plan-1', 'custom-anchor'])
  })

  it.effect('a planted dead link and a missing anchor are found, and the check passes once they are fixed', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped()
      const write = (file: string, text: string) =>
        Effect.flatMap(fs.makeDirectory(path.dirname(path.join(root, file)), { recursive: true }), () => fs.writeFileString(path.join(root, file), text))
      const files = ['plans/a.md', 'plans/b.md']
      yield* write('plans/b.md', '# Plan B\n\n## Part two\n')
      yield* write('plans/a.md', '# Plan A\n\nSee [b](b.md#part-two), [gone](gone.md), [wrong anchor](b.md#part-three), [top](#plan-a), [self](#nowhere).\n')

      const broken = yield* checkLinks({ root, files })
      assert.deepStrictEqual(broken, {
        files: 2,
        links: 5,
        dead: [
          { file: 'plans/a.md', target: 'gone.md', reason: 'missing-file' },
          { file: 'plans/a.md', target: 'b.md#part-three', reason: 'missing-anchor' },
          { file: 'plans/a.md', target: '#nowhere', reason: 'missing-anchor' },
        ],
      })

      yield* write('plans/a.md', '# Plan A\n\nSee [b](b.md#part-two), [gone](b.md), [top](#plan-a), [self](#plan-a).\n')
      assert.deepStrictEqual(yield* checkLinks({ root, files }), { files: 2, links: 4, dead: [] })
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('a file reached through a linked folder resolves its links from its real folder, as a file system opens them', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped()
      const write = (file: string, text: string) =>
        Effect.flatMap(fs.makeDirectory(path.dirname(path.join(root, file)), { recursive: true }), () => fs.writeFileString(path.join(root, file), text))
      yield* write('plans/a.md', '# Plan A\n')
      yield* write('packs/own/skills/good/notes.md', '# Notes\n')
      yield* write(
        'packs/own/skills/good/SKILL.md',
        '# Good\n\nSee [plan](../../../../plans/a.md#plan-a), [notes](notes.md), [too short](../../../plans/a.md), [self](#good).\n',
      )
      yield* fs.makeDirectory(path.join(root, '.agents'))
      yield* fs.symlink('../packs/own/skills', path.join(root, '.agents/skills'))

      // The same file under both names gives the same answer: three levels up from the link's own path is not the root.
      for (const file of ['.agents/skills/good/SKILL.md', 'packs/own/skills/good/SKILL.md'])
        assert.deepStrictEqual(yield* checkLinks({ root, files: [file] }), {
          files: 1,
          links: 4,
          dead: [{ file, target: '../../../plans/a.md', reason: 'missing-file' }],
        })
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('a dead link under docs/ fails, while a site route and a page docs:build generates are skipped, not baselined', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped()
      const write = (file: string, text: string) =>
        Effect.flatMap(fs.makeDirectory(path.dirname(path.join(root, file)), { recursive: true }), () => fs.writeFileString(path.join(root, file), text))
      const file = 'docs/guide/note.md'
      yield* write('.gitignore', 'docs/reference/\n')
      yield* write('docs/guide/sibling.md', '# Sibling\n')
      yield* write(file, '# Note\n\nSee [sibling](sibling.md), [gone](gone.md), [builder](/builder/), [config](../reference/config.md).\n')

      const docs = yield* checkLinks({ root, files: [file], ignoredTargets: 'skip' })
      assert.deepStrictEqual(docs, { files: 1, links: 3, dead: [{ file, target: 'gone.md', reason: 'missing-file' }] })
      // The same generated target is still a failure in the plans and skills walk: the option is what spares it.
      const strict = yield* checkLinks({ root, files: [file] })
      assert.deepStrictEqual(
        strict.dead.map(entry => entry.target),
        ['gone.md', '../reference/config.md'],
      )

      yield* write(file, '# Note\n\nSee [sibling](sibling.md), [builder](/builder/), [config](../reference/config.md).\n')
      assert.deepStrictEqual(yield* checkLinks({ root, files: [file], ignoredTargets: 'skip' }), { files: 1, links: 2, dead: [] })
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it('a backticked repo path or `node --run` script is a mention; a directory, a glob, a shell command and a code example are not', () => {
    const text = [
      'See `plans/a.md:12-14`, `plans/b.md#part`, and `apps/web/src/x.ts`.',
      'Run `node --run lint -- tooling/x` before `node --run ghost`.',
      'A directory `apps/web`, a glob `plans/*.md`, a command `node --run` and an external `t3code docs/x.md` are prose.',
      'A file at the root `package.json` is not a repo path; a nested one `apps/web/src/x.ts` is.',
      '```md',
      'Not prose: `plans/gone.md` and `node --run ghost`.',
      '```',
      '<!-- `plans/gone.md` and `node --run ghost` -->',
    ].join('\n')
    assert.deepStrictEqual(AgentsMd.mentions(text), [
      { kind: 'path', mention: 'plans/a.md:12-14', target: 'plans/a.md', line: 1 },
      { kind: 'path', mention: 'plans/b.md#part', target: 'plans/b.md', line: 1 },
      { kind: 'path', mention: 'apps/web/src/x.ts', target: 'apps/web/src/x.ts', line: 1 },
      { kind: 'script', mention: 'node --run lint -- tooling/x', target: 'lint', line: 2 },
      { kind: 'script', mention: 'node --run ghost', target: 'ghost', line: 2 },
      { kind: 'path', mention: 'apps/web/src/x.ts', target: 'apps/web/src/x.ts', line: 4 },
    ])
  })

  it.effect('a stale path and an unknown script fail, while a proposal, a gitignored target and a live file pass', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped()
      const write = (file: string, text: string) =>
        Effect.flatMap(fs.makeDirectory(path.dirname(path.join(root, file)), { recursive: true }), () => fs.writeFileString(path.join(root, file), text))
      yield* write('package.json', '{"scripts":{"lint":"oxlint"}}')
      yield* write('.gitignore', 'docs/reference/\n')
      yield* write('plans/here.md', '# Here\n')
      yield* write('docs/reference/.keep', '')
      const note = 'plans/a.md'
      yield* write(
        note,
        [
          '`plans/here.md` is live, `plans/gone.md` was moved, and `plans/proposed/next.md` has no directory yet.',
          '`docs/reference/config.md` is generated by docs:build.',
          '`node --run lint` exists; `node --run ghost` does not.',
        ].join('\n'),
      )

      const broken = yield* checkMentions({ root, files: [note] })
      assert.deepStrictEqual(
        broken.stale.map(entry => ({ target: entry.target, reason: entry.reason })),
        [
          { target: 'plans/gone.md', reason: 'missing-path' },
          { target: 'ghost', reason: 'missing-script' },
        ],
      )
      assert.strictEqual(broken.mentions, 5, 'a proposal, a generated path, a directory and a bare command are not counted')

      yield* write('plans/gone.md', '# Restored\n')
      yield* write('package.json', '{"scripts":{"lint":"oxlint","ghost":"true"}}')
      assert.deepStrictEqual(yield* checkMentions({ root, files: [note] }), {
        files: 1,
        mentions: 5,
        stale: [],
        baselined: [],
        unusedBaseline: [],
      })
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('a baseline accepts only a research note dated before its since, and an entry with no finding left is reported', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped()
      const write = (file: string, text: string) =>
        Effect.flatMap(fs.makeDirectory(path.dirname(path.join(root, file)), { recursive: true }), () => fs.writeFileString(path.join(root, file), text))
      yield* write('package.json', '{}')
      yield* write('plans/here.md', '# Here\n')
      const old = 'research/old-2026-12-05.md'
      const today = 'research/today-2026-12-08.md'
      yield* write(old, '# Old\n\nIt cited `plans/gone.md`.\n')
      yield* write(today, '# Today\n\nIt cites `plans/gone.md`.\n')
      yield* write('plans/a.md', '# Plan\n\nSee `plans/gone.md`.\n')

      const check = yield* checkMentions({
        root,
        files: [old, today, 'plans/a.md'],
        baseline: {
          since: '2026-12-08',
          stalePaths: [
            { file: old, mention: 'plans/gone.md' },
            { file: today, mention: 'plans/gone.md' },
            { file: 'plans/a.md', mention: 'plans/gone.md' },
            { file: old, mention: 'plans/fixed.md' },
          ],
        },
      })
      assert.deepStrictEqual(
        check.stale.map(entry => ({ file: entry.file, reason: entry.reason })),
        [
          { file: today, reason: 'invalid-baseline' },
          { file: 'plans/a.md', reason: 'invalid-baseline' },
        ],
        'only a research note dated before since keeps a stale mention as history',
      )
      assert.deepStrictEqual(
        check.baselined.map(entry => entry.file),
        [old],
      )
      assert.deepStrictEqual(check.unusedBaseline, [{ file: old, mention: 'plans/fixed.md' }])
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('every SKILL.md names its own directory and carries a description', () =>
    Effect.gen(function* () {
      const path = yield* Path.Path
      const root = path.resolve(import.meta.dirname, '../../..')
      const check = yield* checkSkills({ root })
      assert.isAtLeast(check.files.length, 20, 'the check must read every skill, not pass on an empty directory')
      assert.deepStrictEqual(
        check.problems,
        [],
        'A skill whose `name` no longer matches its directory, or whose front matter is missing a description or carries a key no harness reads, is a skill nobody is routed to: fix its front matter.',
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('AGENTS.md lists exactly the skills in .agents/skills/', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = path.resolve(import.meta.dirname, '../../..')
      const listed = AgentsMd.skillIndex(yield* fs.readFileString(path.join(root, 'AGENTS.md'))).toSorted()
      const entries = yield* fs.readDirectory(path.join(root, '.agents/skills'))
      const present: Array<string> = []
      for (const entry of entries) if (yield* fs.exists(path.join(root, '.agents/skills', entry, 'SKILL.md'))) present.push(entry)
      assert.deepStrictEqual(
        listed,
        present.toSorted(),
        'Add each new .agents/skills/<name> to the AGENTS.md Skills section with when to load it; drop removed ones.',
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  // It reads every live plan and skill: 0.6 s on a quiet machine, 2.1 s measured under load, so the 2 s default is not a budget it can keep.
  it.effect('every VISION.md entry marked ○ or ◐ names a missing: clause, and the check names the line that does not', () =>
    Effect.gen(function* () {
      const path = yield* Path.Path
      const root = path.resolve(import.meta.dirname, '../../..')
      const check = yield* checkVision({ root })
      assert.isAtLeast(check.entries, 400, 'the check must read every numbered entry, not pass on an empty file')
      assert.deepStrictEqual(
        check.problems,
        [],
        `A VISION.md entry marked ○ or ◐ says what is missing (AGENTS.md plans rule 2): append \`missing: <the work left>\` to the line, or set ✓ with the test that proves it.\n${check.problems.map(problem => `VISION.md:${String(problem.line)} ${problem.entry} ${problem.status} says nothing missing`).join('\n')}`,
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it('reads a ○ or ◐ line without a missing: clause off a copy, so the check fails when a line stops saying what is left', () => {
    const vision = [
      '# Vision',
      '',
      'Status: ✓ done · ◐ partly built · ○ not built · ✗ rejected (the line says which).',
      '',
      '1. ✓ Built, with a test.',
      '2. ◐ Half built; missing: the other half.',
      '3. ○ Not built.',
      '4. ◐ Half built and silent.',
      '    5a. ◐ Indented and silent.',
      '6. ○ Not built. missing: everything, starting with the contract.',
      '7. ◐ Half built. missing: only the word.',
      '8. ✗ Rejected; nothing to build.',
      '',
      '```',
      '9. ○ A fenced example is prose, not an entry.',
      '```',
    ].join('\n')
    assert.deepStrictEqual(AgentsMd.visionProblems(vision), [
      { line: 7, entry: '3', status: '○' },
      { line: 8, entry: '4', status: '◐' },
      { line: 9, entry: '5a', status: '◐' },
    ])
    // An empty clause is not a clause: the entry still leaves the reader nothing to do.
    assert.deepStrictEqual(AgentsMd.visionProblems('1. ◐ Half built. missing:   \n'), [{ line: 1, entry: '1', status: '◐' }])
    assert.deepStrictEqual(AgentsMd.visionProblems('1. ✓ Done.\n2. ✗ Rejected.\n3. ◐ Half. missing: the rest.\n'), [])
  })

  // A VISION entry marked ○ or ◐ names what is missing (AGENTS.md plans rule 2): the same walk reads the catalog every
  // agent reads first, next to the links and backticked paths that point into it.
  it.effect(
    'every relative link in AGENTS.md, PRINCIPLES.md, apps/web/DESIGN.md, live plans, .agents/skills/**/*.md, docs/**/*.md and research/**/*.md resolve, anchors included',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = path.resolve(import.meta.dirname, '../../..')
        // DESIGN.md holds the design rules, and a vendored skill's sibling LESSONS.md holds the lessons it may not edit:
        // both are read by the skills that route that work, so a dead link in either is as stale as one in AGENTS.md.
        const files = ['AGENTS.md', 'PRINCIPLES.md', 'GLOSSARY.md', 'apps/web/DESIGN.md']
        for (const entry of yield* fs.readDirectory(path.join(root, '.agents/skills'), { recursive: true })) {
          if (entry.endsWith('.md')) files.push(path.join('.agents/skills', entry))
        }
        const index = 'work/README.md'
        const snapshots: Array<string> = []
        for (const entry of yield* fs.readDirectory(path.join(root, 'plans'), { recursive: true })) {
          if (!entry.endsWith('.md')) continue
          // An archived working plan preserves the original prose, machine-local references included.
          if (AgentsMd.archivedWorkingPlan(entry)) snapshots.push(path.basename(entry))
          else files.push(path.join('plans', entry))
        }
        const indexed = AgentsMd.links(yield* fs.readFileString(path.join(root, 'plans', index)))
          .map(link => link.path)
          .filter(file => AgentsMd.archivedWorkingPlan(path.join('work', file)))
        assert.deepStrictEqual(indexed.toSorted(), snapshots.toSorted(), 'Index every archived working plan exactly once.')
        // A walk that found nothing (a renamed directory, a broken filter) must fail rather than pass vacuously.
        assert.isAtLeast(files.length, 60, 'the check must walk AGENTS.md, PRINCIPLES.md, DESIGN.md, every skill and every plan')
        assert.include(files, 'apps/web/DESIGN.md', 'the walk reads DESIGN.md, where design rules land')
        const check = yield* checkLinks({ root, files: [...new Set(files)].toSorted() })
        assert.isAtLeast(check.links, 700, 'the check must read the links, not only the file names')
        assert.deepStrictEqual(
          check.dead,
          [],
          'A plan was renamed or retired, or a linked file was dropped: point the link at the file that now holds the content, or remove the sentence when the target is gone. A link into a gitignored path (verification/results/, node_modules/) is machine-local: cite it as code text instead.',
        )
        // `docs/` is a corpus of its own: it links to the site's routes and to pages `docs:build` generates, so those
        // two are skipped there; the research notes (`research/`) are walked with it and held to the same rule as a plan.
        const docs = [...(yield* fs.glob('docs/**/*.md', { root })), ...(yield* fs.glob('research/**/*.md', { root }))].toSorted()
        const docsCheck = yield* checkLinks({ root, files: docs, ignoredTargets: 'skip' })
        assert.isAtLeast(docsCheck.files, 150, 'the docs walk must read the research notes, the guides and the start pages')
        assert.isAtLeast(docsCheck.links, 150, 'the docs walk must read the links, not only the file names')
        assert.deepStrictEqual(
          docsCheck.dead,
          [],
          'A research note was renamed or retired, or a linked file was dropped: point the link at the file that now holds the content, or drop the link and keep the sentence as code text when the target is gone.',
        )
        // The stale-path walk is the same corpus as the link walk, on purpose: one system reads the text once, and a
        // mention of a file that moved is the sibling of a link to it. The baseline may only hold a research note
        // dated before its `since` (see tooling/agents-md/baseline.json); anything else is real staleness to fix.
        const baseline = Schema.decodeUnknownSync(
          Schema.fromJsonString(
            Schema.Struct({
              since: Schema.String,
              stalePaths: Schema.Array(Schema.Struct({ file: Schema.String, mention: Schema.String })),
            }),
          ),
        )(yield* fs.readFileString(path.join(root, 'tooling/agents-md/baseline.json')))
        const mentions = yield* checkMentions({ root, files: [...new Set([...files, ...docs])].toSorted(), baseline })
        assert.isAtLeast(mentions.files, 250, 'the mention walk reads the same corpus as the link walk')
        assert.isAtLeast(mentions.mentions, 700, 'the mention walk reads the backticked paths and scripts, not only the file names')
        assert.deepStrictEqual(
          mentions.stale,
          [],
          'A backticked repo path or `node --run <script>` points at something gone: point it at the current path, or delete the mention when the file or script no longer exists. Only a research note dated before baseline.json `since` may record a stale path as history.',
        )
        assert.deepStrictEqual(
          mentions.unusedBaseline,
          [],
          'A baseline entry no longer matches a finding: delete it from tooling/agents-md/baseline.json so the file only shrinks.',
        )
      }).pipe(Effect.provide(NodeServices.layer)),
    15_000,
  )

  it.effect('the read-before-edit baseline rule names the read tool and the thread workspace root', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = path.resolve(import.meta.dirname, '../../..')
      const rule = (yield* fs.readFileString(path.join(root, 'AGENTS.md'))).split('\n').find(line => /^3\.\s/.test(line))
      assert.isDefined(rule, 'AGENTS.md baseline keeps rule 3')
      assert.include(rule ?? '', 'fs.read', 'the rule names the read that records the receipt')
      for (const write of ['fs.write', 'fs.edit']) assert.include(rule ?? '', write, `the rule names ${write}`)
      assert.include((rule ?? '').toLowerCase(), 'workspace root', 'the rule bounds edits to the thread workspace root')
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  /**
   * A background shell that polls the land queue keeps its harness session pinned warm while it sleeps: thread 745ca6b0
   * held one for about 1.5 h on entries 1625, 1632 and 1639 (2026-12-18), and pinned sessions count against the idle cap.
   */
  it.effect('the waiting baseline rule sends a land wait to the foreground or a trigger, never a background poll', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = path.resolve(import.meta.dirname, '../../..')
      const rule = (yield* fs.readFileString(path.join(root, 'AGENTS.md'))).split('\n').find(line => /^5\.\s/.test(line))
      assert.isDefined(rule, 'AGENTS.md baseline keeps rule 5')
      for (const wait of ['landq.sh wait', 'landing_queue', 'trigger']) assert.include(rule ?? '', wait, `the rule names ${wait}`)
      assert.include((rule ?? '').toLowerCase(), 'background shell', 'the rule forbids the background shell poll')
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
