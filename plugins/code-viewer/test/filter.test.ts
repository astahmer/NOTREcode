import { assert, describe, it } from '@effect/vitest'
import type { SourceFile } from '@notrecode/workspace/vcs-source-contracts'
import { filterFiles, isGenerated, parseFilter, withoutToken } from '../src/filter.ts'

/** The tree's filter: tokens the way GitHub's file filter and Linear's filter bar read them, and what each keeps. */

const file = (path: string, over: Partial<SourceFile> = {}): SourceFile => ({
  path,
  status: 'modified',
  additions: 1,
  deletions: 0,
  oldPath: null,
  binary: false,
  ...over,
})

const files = [
  file('src/app.ts'),
  file('src/new.tsx', { status: 'added' }),
  file('docs/old.md', { status: 'deleted', additions: 0, deletions: 4 }),
  file('src/moved.ts', { status: 'renamed', oldPath: 'lib/moved.ts', additions: 0, deletions: 0 }),
  file('pnpm-lock.yaml'),
  file('apps/web/src/plugin-islands.gen.ts'),
]

const paths = (text: string, viewed: ReadonlyArray<string> = []) => filterFiles(files, parseFilter(text), path => viewed.includes(path)).map(each => each.path)

describe('filter tokens', () => {
  it('reads keys, negation and bare words', () => {
    const parsed = parseFilter('status:a -lang:ts  app')
    assert.deepStrictEqual(
      parsed.tokens.map(token => [token.key, token.value, token.negated]),
      [
        ['status', 'a', false],
        ['lang', 'ts', true],
        ['text', 'app', false],
      ],
    )
    assert.deepStrictEqual(parsed.invalid, [])
  })

  it('names what an unknown key or value should be', () => {
    const parsed = parseFilter('kind:x status:weird is:maybe')
    assert.deepStrictEqual(
      parsed.invalid.map(each => each.raw),
      ['kind:x', 'status:weird', 'is:maybe'],
    )
    assert.match(parsed.invalid[0]?.reason ?? '', /status: lang: path: is: changed: generated:/u)
    assert.deepStrictEqual(parsed.tokens, [])
  })

  it('removes one chip from the text', () => {
    assert.strictEqual(withoutToken('status:a  lang:ts app', 'lang:ts'), 'status:a app')
    assert.strictEqual(withoutToken('app', 'lang:ts'), 'app')
  })
})

describe('filtered files', () => {
  it('keeps every file with no filter', () => {
    assert.strictEqual(paths('').length, files.length)
  })

  it('filters by status, by letter or word', () => {
    assert.deepStrictEqual(paths('status:a'), ['src/new.tsx'])
    assert.deepStrictEqual(paths('status:deleted'), ['docs/old.md'])
    assert.deepStrictEqual(paths('-status:m'), ['src/new.tsx', 'docs/old.md', 'src/moved.ts'])
  })

  it('filters by language extension or name', () => {
    assert.deepStrictEqual(paths('lang:ts'), ['src/app.ts', 'src/moved.ts', 'apps/web/src/plugin-islands.gen.ts'])
    assert.deepStrictEqual(paths('lang:typescript generated:hide'), ['src/app.ts', 'src/new.tsx', 'src/moved.ts'])
  })

  it('matches a path or the path a file moved from', () => {
    assert.deepStrictEqual(paths('path:lib/'), ['src/moved.ts'])
    assert.deepStrictEqual(paths('APP'), ['src/app.ts', 'apps/web/src/plugin-islands.gen.ts'])
  })

  it('keeps unviewed files, changed files and generated files on request', () => {
    assert.deepStrictEqual(paths('is:unviewed lang:md', ['src/app.ts']), ['docs/old.md'])
    assert.deepStrictEqual(paths('is:viewed', ['src/app.ts']), ['src/app.ts'])
    assert.notInclude(paths('changed:only'), 'src/moved.ts')
    assert.deepStrictEqual(paths('generated:only'), ['pnpm-lock.yaml', 'apps/web/src/plugin-islands.gen.ts'])
  })

  it('knows generated files by name', () => {
    assert.isTrue(isGenerated('a/__snapshots__/x.ts.snap'))
    assert.isTrue(isGenerated('dist/app.min.js'))
    assert.isFalse(isGenerated('src/generate.ts'))
  })
})
