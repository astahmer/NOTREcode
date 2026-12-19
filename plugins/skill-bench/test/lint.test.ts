import { assert, describe, it } from '@effect/vitest'
import { lintSkill } from '../src/lint.ts'

const checks = (report: ReturnType<typeof lintSkill>) => report.findings.map(finding => [finding.severity, finding.check])

describe('skill lint', () => {
  it('passes a skill with a routing description, a body and every file it names', () => {
    const report = lintSkill({
      name: 'pdf-forms',
      path: '/skills/pdf-forms',
      files: {
        'SKILL.md': [
          '---',
          'name: pdf-forms',
          'description: Fills and flattens PDF forms with pdftk. Use when the user asks to fill, read or flatten a PDF form.',
          '---',
          '',
          '# PDF forms',
          '',
          'Run [the filler](scripts/fill.py), then check with `scripts/check.sh`.',
        ].join('\n'),
        'scripts/fill.py': 'print(1)\n',
        'scripts/check.sh': 'true\n',
      },
    })
    assert.deepStrictEqual(checks(report), [])
    assert.strictEqual(report.score, 100)
    assert.deepStrictEqual(report.files, ['SKILL.md', 'scripts/check.sh', 'scripts/fill.py'])
  })

  it('finds what keeps a skill from being picked or read: no description, a missing file, a stray file', () => {
    const report = lintSkill({
      name: 'Bad_Name',
      path: '/skills/Bad_Name',
      files: {
        'SKILL.md': '---\nname: other\n---\nSee [the guide](references/guide.md) and `scripts\\run.ps1`.\n',
        'notes.txt': 'old\n',
      },
    })
    assert.deepStrictEqual(checks(report), [
      ['error', 'name-format'],
      ['warning', 'name-mismatch'],
      ['error', 'description-missing'],
      ['error', 'missing-file'],
      ['info', 'unreferenced-file'],
    ])
    assert.strictEqual(report.score, 100 - 25 * 3 - 8 - 2)
  })

  it('warns on a short, first-person description that never says when, and on a body too big to load every time', () => {
    const report = lintSkill({
      name: 'helper',
      path: '/skills/helper',
      files: { 'SKILL.md': `---\nname: helper\ndescription: I help with stuff.\n---\n${'line\n'.repeat(600)}` },
    })
    assert.deepStrictEqual(checks(report), [
      ['warning', 'description-short'],
      ['info', 'description-when'],
      ['warning', 'description-person'],
      ['warning', 'body-size'],
    ])
  })

  it('refuses no folder: a SKILL.md without front matter or body scores what it lacks', () => {
    const report = lintSkill({ name: 'empty', path: '/skills/empty', files: { 'SKILL.md': '' } })
    assert.deepStrictEqual(checks(report), [
      ['error', 'frontmatter'],
      ['error', 'description-missing'],
      ['error', 'body-empty'],
    ])
    assert.strictEqual(report.score, 25)
  })
})
