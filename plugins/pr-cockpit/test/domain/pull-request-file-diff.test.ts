import '../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { cutDiffLineText, diffFileSectionBytes, FILE_PATCH_CHARACTER_LIMIT, gitPathToken, validateFilePatch } from '../../src/domain/pull-request-file-diff.ts'

const file = (
  path: string,
  overrides: Partial<{ previousPath: string | null; status: 'modified' | 'added' | 'removed' | 'renamed'; additions: number; deletions: number }> = {},
) => ({
  path,
  previousPath: null,
  status: 'modified' as const,
  additions: 1,
  deletions: 1,
  ...overrides,
})

const bytesOf = (text: string) => new TextEncoder().encode(text)
const sectionBytes = (diff: string, asked: ReturnType<typeof file>) => diffFileSectionBytes(bytesOf(diff), asked)

describe('diffFileSectionBytes', () => {
  it('cuts the exact section by path, with spaces, quoted paths and renames', () => {
    const diff = [
      'diff --git a/src/one.ts b/src/one.ts',
      'index 1..2 100644',
      '--- a/src/one.ts',
      '+++ b/src/one.ts',
      '@@ -1 +1 @@',
      '-const one = 1',
      '+const one = 2',
      'diff --git a/docs/my file.txt b/docs/my file.txt',
      '--- a/docs/my file.txt',
      '+++ b/docs/my file.txt',
      '@@ -1 +1 @@',
      '-old',
      '+new',
      String.raw`diff --git "a/caf\303\251.txt" "b/caf\303\251.txt"`,
      String.raw`--- "a/caf\303\251.txt"`,
      String.raw`+++ "b/caf\303\251.txt"`,
      '@@ -1 +1 @@',
      '-un',
      '+deux',
      'diff --git a/old name.ts b/new name.ts',
      'similarity index 90%',
      'rename from old name.ts',
      'rename to new name.ts',
      '--- a/old name.ts',
      '+++ b/new name.ts',
      '@@ -1 +1 @@',
      '-left',
      '+right',
    ].join('\n')
    expect(sectionBytes(diff, file('src/one.ts'))).toEqual({ _tag: 'Found', section: expect.stringContaining('diff --git a/src/one.ts b/src/one.ts') })
    const one = sectionBytes(diff, file('src/one.ts'))
    expect(one._tag === 'Found' && one.section).not.toContain('docs/my file.txt')
    const spaced = sectionBytes(diff, file('docs/my file.txt'))
    expect(spaced._tag === 'Found' && spaced.section).toContain('-old\n+new')
    const quoted = sectionBytes(diff, file('café.txt'))
    expect(quoted._tag === 'Found' && quoted.section).toContain('-un\n+deux')
    const renamed = sectionBytes(diff, file('new name.ts', { previousPath: 'old name.ts', status: 'renamed' }))
    expect(renamed._tag === 'Found' && renamed.section).toContain('-left\n+right')
    expect(sectionBytes(diff, file('missing.ts'))).toEqual({ _tag: 'Unavailable', reason: 'absent' })
  })

  it('does not split on a content line that looks like a file header', () => {
    const diff = [
      'diff --git a/src/a.ts b/src/a.ts',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1,3 +1,4 @@',
      ' keep',
      '-diff --git a/src/b.ts b/src/b.ts',
      '+diff --git a/src/b.ts b/src/b.ts',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
    ].join('\n')
    expect(sectionBytes(diff, file('src/a.ts'))).toEqual({ _tag: 'Found', section: diff })
  })

  it('matches a removed file and reads quoted path tokens', () => {
    const diff = ['diff --git a/gone.ts b/gone.ts', 'deleted file mode 100644', '--- a/gone.ts', '+++ /dev/null', '@@ -1 +0,0 @@', '-bye'].join('\n')
    expect(sectionBytes(diff, file('gone.ts', { status: 'removed', additions: 0, deletions: 1 }))).toEqual({ _tag: 'Found', section: diff })
    expect(gitPathToken(String.raw`"b/caf\303\251.txt"`)).toBe('b/café.txt')
    expect(gitPathToken('b/my file.txt\t2020-01-01')).toBe('b/my file.txt')
  })

  it('finds a section without diff --git lines by its paths', () => {
    const diff = ['--- a/one.ts', '+++ b/one.ts', '@@ -1 +1 @@', '-old', '+new'].join('\n')
    expect(sectionBytes(diff, file('one.ts'))).toEqual({ _tag: 'Found', section: diff })
    expect(sectionBytes(diff, file('other.ts'))).toEqual({ _tag: 'Unavailable', reason: 'absent' })
  })

  it('names a type change, another double section refused, and absent only when there is none', () => {
    const typeChange = [
      'diff --git a/link b/link',
      'deleted file mode 100644',
      '--- a/link',
      '+++ /dev/null',
      '@@ -1 +0,0 @@',
      '-target',
      'diff --git a/link b/link',
      'new file mode 120000',
      '--- /dev/null',
      '+++ b/link',
      '@@ -0,0 +1 @@',
      '+target',
      '',
    ].join('\n')
    const double = [section('same.ts'), section('same.ts')].join('')
    expect(sectionBytes(typeChange, file('link'))).toEqual({ _tag: 'Unavailable', reason: 'type-change' })
    expect(sectionBytes(double, file('same.ts'))).toEqual({ _tag: 'Unavailable', reason: 'refused' })
    expect(sectionBytes(section('one.ts'), file('missing.ts'))).toEqual({ _tag: 'Unavailable', reason: 'absent' })
    expect(sectionBytes(section('one.ts'), file('one.ts'))).toEqual({ _tag: 'Found', section: section('one.ts') })
  })

  it('finds the section before decoding strictly, so another file not UTF-8 does not break it', () => {
    const badOther = new Uint8Array([0xff, 0xfe, 0x0a])
    const text = section('src/ok.ts')
    const full = new TextEncoder().encode(section('src/other.ts'))
    const bytes = new Uint8Array([...full, ...badOther, ...new TextEncoder().encode(text)])
    expect(diffFileSectionBytes(bytes, file('src/ok.ts'))).toEqual({ _tag: 'Found', section: text })
    expect(diffFileSectionBytes(new Uint8Array([0xff, 0xfe]), file('src/ok.ts'))).toEqual({ _tag: 'Unavailable', reason: 'not-text' })
  })
})

describe('validateFilePatch', () => {
  it('requires parseable hunks, matching added and removed counts and the character limit', () => {
    const patch = '@@ -1,2 +1,2 @@\n keep\n-old\n+new\n+more'
    expect(validateFilePatch(patch, { additions: 2, deletions: 1 })).toEqual({ _tag: 'Ok', patch })
    expect(validateFilePatch(patch, { additions: 1, deletions: 1 })).toEqual({ _tag: 'Refused' })
    expect(validateFilePatch('not a diff', { additions: 2, deletions: 1 })).toEqual({ _tag: 'Refused' })
    expect(validateFilePatch('@'.repeat(FILE_PATCH_CHARACTER_LIMIT + 1), { additions: 1, deletions: 1 })).toEqual({ _tag: 'TooLarge' })
  })
})

describe('cutDiffLineText', () => {
  it('cuts long lines at 1,000 characters and says how many remain', () => {
    const text = 'x'.repeat(5200)
    expect(cutDiffLineText(text)).toEqual({ displayed: `${'x'.repeat(1000)} … 4,200 more characters`, omitted: 4200 })
    expect(cutDiffLineText('short')).toEqual({ displayed: 'short', omitted: 0 })
  })
})

describe('cutDiffLineText at the limit', () => {
  it('returns a line of exactly the limit unchanged', () => {
    const atLimit = 'x'.repeat(1000)
    expect(cutDiffLineText(atLimit)).toEqual({ displayed: atLimit, omitted: 0 })
    expect(cutDiffLineText(`${atLimit}yy`)).toEqual({ displayed: `${atLimit} … 2 more characters`, omitted: 2 })
  })
})

const section = (path: string) => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old\n+new\n`
