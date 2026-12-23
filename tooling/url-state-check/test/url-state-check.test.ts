import { assert, describe, it } from '@effect/vitest'
import { UrlStateCheck, type ViewFile } from '../main.ts'

/**
 * The check is the guard for golden rule 8 of "writing plugins": a view's shareable filter, sort and search live in the
 * address bar (`apps/web/src/web/url-state.ts`). The tree rule `url-state` judges this
 * checkout's views; the cases below prove it catches a view that keeps one of those choices to itself.
 */

/** A view module as the check reads it: its path, which is what an exemption names, and its text. */
const view = (path: string, text: string): ViewFile => ({ path, text })

/** The parameters `url-state.ts` declares: what a view may name, and nothing else. */
const keys = ['q', 'sort', 'filter', 'boardFilter', 'settingsQ', 'configQ', 'pluginsQ', 'discover', 'trace', 'teamOwner', 'memoryQ', 'activitySince']

const findingsOf = (files: ReadonlyArray<ViewFile>) => UrlStateCheck.judge({ views: new Map(files.map(file => [file.path, UrlStateCheck.scan(file)])), keys })

describe('a view keeps its shareable choices in the URL', () => {
  it('a view with a local `filter` and no URL key is a finding, naming the file, the field and the line', () => {
    const fixture = view(
      'apps/web/src/web/views/fixture-list-component.ts',
      [
        'const FixtureListDef = Html.component({',
        "  name: 'FixtureList',",
        '  model: Schema.Struct({',
        '    threads: Schema.Array(Thread),',
        '    filter: ThreadFilter,',
        '  }),',
        '})',
      ].join('\n'),
    )
    const findings = findingsOf([fixture])
    assert.deepStrictEqual(
      findings.map(finding => [finding.rule, finding.name, finding.line]),
      [['unshared-choice', 'filter', 5]],
    )
    assert.include(findings[0]?.hint ?? '', 'PageUrl')
  })

  it('the same view once it reads and writes the URL is clean', () => {
    const fixture = view(
      'apps/web/src/web/views/fixture-list-component.ts',
      [
        'const FixtureListDef = Html.component({',
        "  name: 'FixtureList',",
        '  model: Schema.Struct({ filter: PageUrl.read().filter }),',
        "  update: { Filtered: $ => (PageUrl.write({ filter: 'unread' }), $.evolve({ filter: 'unread' })) },",
        '})',
      ].join('\n'),
    )
    assert.deepStrictEqual(findingsOf([fixture]), [])
  })

  it('a plugin view counts too, and is clean once it declares its panel URL state or imports a module that does', () => {
    const local = view('plugins/runs/src/ui/runs.ts', 'const RunsModel = Schema.Struct({ query: Schema.String })')
    assert.deepStrictEqual(
      findingsOf([local]).map(finding => [finding.path, finding.name]),
      [['plugins/runs/src/ui/runs.ts', 'query']],
    )
    assert.include(findingsOf([local])[0]?.hint ?? '', 'PanelUrl')
    const declared = view(
      'plugins/runs/src/ui/runs.ts',
      "const url = PanelUrl.make({ plugin: 'runs', fields: { q: Schema.String }, defaults: { q: '' } })\nconst RunsModel = Schema.Struct({ query: Schema.String })",
    )
    assert.deepStrictEqual(findingsOf([declared]), [])
    const seam = view('plugins/threads/src/ui/list-url.ts', "export const listUrl = PanelUrl.make({ plugin: 'threads', fields: {}, defaults: {} })")
    const list = view('plugins/threads/src/ui/thread-list.ts', "import { listUrl } from './list-url.ts'\nconst ListModel = Schema.Struct({ sort: ThreadSort })")
    assert.deepStrictEqual(findingsOf([seam, list]), [])
    const byHand = view(
      'plugins/runs/src/ui/runs.ts',
      "globalThis.history.replaceState(null, '', `?p.runs.q=${q}`)\nconst RunsModel = Schema.Struct({ query: Schema.String })",
    )
    assert.deepStrictEqual(
      findingsOf([byHand]).map(finding => finding.name),
      ['query'],
      'an address bar written by hand is not per-panel state',
    )
  })

  it('a search, a sort and an activity window count like a filter', () => {
    const fixture = (field: string) =>
      view('apps/web/src/web/views/fixture-component.ts', `const FixtureDef = Html.component({ model: Schema.Struct({ ${field}: Schema.String }) })`)
    for (const field of ['search', 'q', 'sort', 'query', 'since', 'level', 'kindsFilter'])
      assert.deepStrictEqual(
        findingsOf([fixture(field)]).map(finding => finding.name),
        [field],
        `a local \`${field}\` is a shareable choice the URL should carry`,
      )
  })

  it('an exemption names a module and says why it stays out of the URL', () => {
    const fixture = view('apps/web/src/web/views/palette.ts', 'const PaletteState = Schema.Struct({ query: Schema.String })')
    assert.deepStrictEqual(findingsOf([fixture]), [])
    const elsewhere = view('apps/web/src/web/views/elsewhere.ts', 'const ElsewhereState = Schema.Struct({ query: Schema.String })')
    assert.deepStrictEqual(
      findingsOf([elsewhere]).map(finding => finding.name),
      ['query'],
      'the exemption is the path, not the field',
    )
  })

  it('a parameter a view writes that `url-state.ts` does not declare is a finding', () => {
    const fixture = view('apps/web/src/web/views/fixture-component.ts', "PageUrl.write({ boardFiltr: 'attention' })")
    assert.deepStrictEqual(
      findingsOf([fixture]).map(finding => [finding.rule, finding.name]),
      [['unknown-parameter', 'boardFiltr']],
    )
    const known = view('apps/web/src/web/views/fixture-component.ts', "PageUrl.write({ boardFilter: 'attention' }, 'push')\nPageUrl.read().boardFilter")
    assert.deepStrictEqual(findingsOf([known]), [])
  })

  it('a state variable declared without a value is read, not a crash', () => {
    const fixture = view('apps/web/src/web/views/fixture-component.ts', 'let listState: ListState\nconst ListModel = Schema.Struct({ filter: Filter })')
    assert.deepStrictEqual(
      findingsOf([fixture]).map(finding => finding.name),
      ['filter'],
    )
  })
})
