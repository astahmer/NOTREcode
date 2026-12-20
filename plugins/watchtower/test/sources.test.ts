import { assert, describe, it } from '@effect/vitest'
import { Schema } from 'effect'
import { Source } from '../src/contracts.ts'
import { defaultSources } from '../src/options.ts'

/**
 * The S3 shortlist of 2026-11-29: six projects admitted to the watch, and three narrow tools that stay research only
 * until one of them is admitted on its own evidence (plans/15, "Batch 2026-11-29"). A source row is a reading
 * instruction, never a way to run the product: nothing here executes an upstream CLI.
 */
const admitted = ['amp', 'delta', 'musubi', 'herdr', 'clove', 'kody'] as const
const researchOnly = ['kido', 'loupe', 'alchemy'] as const

const rowsOf = (id: string) => defaultSources.filter(source => source.id === id)

describe('watchtower sources', () => {
  it('holds exactly one stable row per admitted S3 project', () => {
    for (const id of admitted) {
      const rows = rowsOf(id)
      assert.strictEqual(rows.length, 1, `${id} is watched once, so its column and cache directory are stable`)
      const row = rows[0]
      assert.isDefined(row)
      assert.strictEqual(Schema.decodeUnknownSync(Source)(row).id, id, `${id} satisfies the Source contract`)
      assert.isTrue(
        [row.repo, row.localPath, row.docsUrls, row.helpFiles, row.help].some(value => value !== undefined),
        `${id} names content to read`,
      )
    }
  })

  it('reads the three new repositories as documentation, and runs no upstream CLI', () => {
    for (const [id, url] of [
      ['herdr', 'https://github.com/herdrdev/herdr.git'],
      ['clove', 'https://github.com/pierre-borckmans/clove.git'],
      ['kody', 'https://github.com/kody-hq/kody.git'],
    ] as const) {
      const row = rowsOf(id)[0]
      assert.isDefined(row)
      assert.strictEqual(row.repo, url, `${id} is cloned from its public repository, read only`)
      assert.include(row.docs ?? [], 'README.md', `${id} is read from its README`)
      assert.isUndefined(row.help, `${id} is never executed: no --help capture, no product run`)
    }
  })

  it('watches Tern from its repository: README, FEATURES.md, the user guide and its changelog, never its CLI', () => {
    const rows = rowsOf('tern')
    assert.strictEqual(rows.length, 1, 'one row, so the column and the cache directory are stable')
    const row = rows[0]
    assert.isDefined(row)
    assert.strictEqual(row.repo, 'https://github.com/stencil-hq/tern.git', 'cloned from its public repository, read only')
    assert.strictEqual(row.cohort, 'Workbenches', 'a terminal workbench with agent chats, beside cmux and herdr')
    assert.includeMembers([...(row.docs ?? [])], ['README.md', 'FEATURES.md'], 'FEATURES.md is its feature list with code pointers')
    assert.strictEqual(row.changelog, 'app/tern/CHANGELOG.md', 'the app changelog, not a root one')
    assert.isUndefined(row.help, 'Tern is never executed: no --help capture, no product run')
  })

  it('watches devlanes from its product repository only, and never runs its CLI', () => {
    const rows = rowsOf('devlanes')
    assert.strictEqual(rows.length, 1, 'one row, so the column and the cache directory are stable')
    const row = rows[0]
    assert.isDefined(row)
    assert.strictEqual(row.repo, 'https://github.com/devlanes-run/devlanes.git', 'the product repo, not its packaging repos')
    assert.include(row.docs ?? [], 'README.md', 'devlanes is read from its README and docs')
    assert.isUndefined(row.help, 'devlanes is never executed: no --help capture, no product run')
  })

  it("reads DSH's changes from its GitHub releases feed, because its install is a package store, not a git checkout", () => {
    const row = rowsOf('dsh')[0]
    assert.isDefined(row)
    assert.deepStrictEqual(row.feeds, ['https://github.com/deepseek-ai/deepseek-harness/releases.atom'])
  })

  it("reads pi's changes from its releases feed, because its checkout has no root changelog", () => {
    assert.deepStrictEqual(rowsOf('pi')[0]?.feeds, ['https://github.com/badlogic/pi-mono/releases.atom'])
  })

  it('moves only the ~/.references copies to their remote tip, never a checkout someone works in', () => {
    for (const source of defaultSources) {
      const isReference = source.localPath?.startsWith('~/.references/') === true
      assert.strictEqual(source.refreshLocal === true, isReference, `${source.id}: refreshLocal only on a ~/.references copy`)
    }
  })

  it('leaves the narrow tools on the research list, out of the default catalog', () => {
    for (const id of researchOnly) {
      assert.deepStrictEqual(
        rowsOf(id).map(source => source.name),
        [],
        `${id} is not watched until it is admitted on its own evidence`,
      )
    }
  })

  it('names no other product’s folder in its reading instructions', () => {
    for (const source of defaultSources) {
      const paths = [...(source.packageDirs ?? []), ...(source.docs ?? []), ...(source.docsUrls ?? []), ...(source.configSchemas ?? []), source.localPath ?? '']
      for (const path of paths) assert.notInclude(path, '.dsh', `${source.id}: a person adds another product's folder through sources, it is not a default`)
    }
  })

  it('reads no default from a personal layout', () => {
    for (const source of defaultSources) {
      const localPath = source.localPath ?? ''
      // A reference copy has one convention (`~/.references/<id>`); a person's own checkout, `~/dev/…` or `~/fleet/…`, is
      // named through `sources`, never baked into the shared catalog.
      for (const personal of ['~/dev/', '~/fleet/', '~/src/'])
        assert.notInclude(localPath, personal, `${source.id}: a personal checkout is configured, not assumed`)
    }
  })

  it('keeps the default catalog a valid Source array with no duplicate id', () => {
    const ids = defaultSources.map(source => source.id)
    assert.deepStrictEqual(ids, Array.from(new Set(ids)), 'each id names one column')
    for (const source of defaultSources) Schema.decodeUnknownSync(Source)(source)
  })
})
