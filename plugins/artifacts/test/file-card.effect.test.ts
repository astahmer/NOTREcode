// @vitest-environment happy-dom
import * as NodeServices from '@effect/platform-node/NodeServices'
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { uiHostPlugin } from '@notrecode/runtime-contracts/ui-host'
import { IslandEvents } from '@notrecode/web-plugin'
import { CodeView, defaultHighlightMax } from '@notrecode/web-plugin/code-view'
import { Effect } from 'effect'
import type { DeliveredFile } from '../src/contracts.ts'
import { FileCardMessage, FileCardNoDeps, LoadFiles, SaveDelivered } from '../src/ui/file-card.ts'
import { type ArtifactPreview, FileFacts } from '../src/ui/file-preview-content.ts'
import { CopySource, FilePreviewMessage, FilePreviewNoDeps, LoadFile, SavePreviewed } from '../src/ui/file-preview.ts'
import { artifactsKernel, scratch } from './harness.ts'

/**
 * The delivered files under an `artifacts.deliver` tool row and the File preview panel they open: a press on a row opens
 * the panel, only Download downloads, and two panels keep their own view (writing plugins, rule 7).
 */

const idOf = (letter: string) => `sha256:${letter.repeat(64)}`

const file = (name: string, over: Partial<DeliveredFile> = {}): DeliveredFile => ({
  id: idOf('a'),
  uri: `artifact:${idOf('a')}`,
  name,
  mediaType: 'text/markdown',
  size: 4_120,
  note: null,
  source: null,
  ...over,
})

const loaded = (...files: ReadonlyArray<DeliveredFile>) => FileCardMessage.Loaded({ threadId: 't1', files })

const preview = (name: string, over: Partial<ArtifactPreview> = {}): ArtifactPreview => ({
  id: idOf('a'),
  kind: 'markdown',
  name,
  artifact: {
    id: idOf('a'),
    uri: `artifact:${idOf('a')}`,
    mediaType: 'text/markdown',
    size: 4_120,
    name,
    createdAt: 1,
    createdBy: { id: 'claude', kind: 'agent' },
    thread: 't1',
    pinned: true,
    expiresAt: null,
  },
  href: '/artifacts/x?token=t',
  src: null,
  text: '# Install\n\n![logo](https://example.com/track.png)',
  truncated: false,
  ...over,
})

const csv = (name: string, text: string, over: Partial<ArtifactPreview> = {}): ArtifactPreview => {
  const base = preview(name)
  return { ...base, kind: 'table', text, artifact: { ...base.artifact, mediaType: 'text/csv' }, ...over }
}

const show = (one: ArtifactPreview) => FilePreviewMessage.Loaded({ preview: one })

const codeOf = (one: ArtifactPreview) =>
  CodeView({
    path: one.name,
    // The same text on both sides: the file as it is, no line drawn as added.
    base: one.text ?? '',
    head: one.text ?? '',
    layout: 'unified',
    side: 'head',
    line: 0,
    reveal: 0,
    chunk: { count: 0, delta: 0 },
    search: 0,
    collapse: false,
    marks: [],
    highlightMax: defaultHighlightMax,
  })

describe('the delivered files card', () => {
  it.live('is contributed under each artifacts.deliver row; cards: false contributes nothing', () =>
    Effect.gen(function* () {
      const on = yield* artifactsKernel({ scratch: yield* scratch, providers: [uiHostPlugin()] })
      const entries = yield* on.invoke(uiContributions, { slot: 'timeline.card:artifacts.deliver' })
      assert.deepStrictEqual(
        entries.map(entry => [entry.id, 'source' in entry ? entry.source : null]),
        [['artifacts.file-card', { _tag: 'Island', module: '@notrecode/artifacts/ui/file-card' }]],
      )
      const off = yield* artifactsKernel({ scratch: yield* scratch, providers: [uiHostPlugin()], artifacts: { cards: false } })
      assert.deepStrictEqual(yield* off.invoke(uiContributions, { slot: 'timeline.card:artifacts.deliver' }), [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('names each file, its kind and size; a press on the row opens the preview beside the thread', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(FileCardNoDeps, {})
      s.resolve(LoadFiles, loaded(file('README.md', { note: 'How to install it' })))
        .expect(Locator.attr('data-file-facts'))
        .toHaveText('Document · MD · 4.1 kB')
        .expect(Locator.attr('data-file-note'))
        .toHaveText('How to install it')
        .click(Locator.attr('data-file-open'))
        .emitted(IslandEvents.RunCommand({ command: 'artifacts.preview', input: { threadId: 't1', id: idOf('a'), name: 'README.md' } }))
    }),
  )

  it.effect('a row says it opens a preview, except for a file nothing previews', () =>
    Effect.gen(function* () {
      const readme = yield* HtmlScene.make(FileCardNoDeps, {})
      readme
        .resolve(LoadFiles, loaded(file('README.md')))
        .expect(Locator.attr('data-file-cue'))
        .toHaveText('Preview')
      const archive = yield* HtmlScene.make(FileCardNoDeps, {})
      archive
        .resolve(LoadFiles, loaded(file('screens.zip', { mediaType: 'application/zip' })))
        .expect(Locator.attr('data-file-cue'))
        .toBeAbsent()
    }),
  )

  it.effect('Download saves that file and opens nothing; a refused one says which file and why', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(FileCardNoDeps, {})
      s.resolve(LoadFiles, loaded(file('README.md')))
        .click(Locator.attr('data-file-download'))
        .expect(Locator.attr('data-file-download'))
        .toBeDisabled()
        .resolve(SaveDelivered.make({ id: idOf('a'), name: 'README.md' }), FileCardMessage.SaveFailed({ name: 'README.md', message: 'gone' }))
        .expect(HtmlLocator.role('alert'))
        .toHaveText('README.md could not be downloaded: gone')
        // The button is free again: another press asks again.
        .click(Locator.attr('data-file-download'))
        .expectExact(SaveDelivered.make({ id: idOf('a'), name: 'README.md' }))
        .resolve(SaveDelivered, FileCardMessage.Saved({ name: 'README.md' }))
    }),
  )

  it.effect('shows four of six files, then all of them', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(FileCardNoDeps, {})
      s.resolve(LoadFiles, loaded(...['1', '2', '3', '4', '5', '6'].map(each => file(`${each}.md`))))
        .expect(Locator.attr('data-file-row', '4.md'))
        .toExist()
        .expect(Locator.attr('data-file-row', '5.md'))
        .toBeAbsent()
        .expect(Locator.attr('data-file-more'))
        .toHaveText('Show 2 more')
        .click(Locator.attr('data-file-more'))
        .expect(Locator.attr('data-file-row', '6.md'))
        .toExist()
        .expect(Locator.attr('data-file-more'))
        .toBeAbsent()
    }),
  )

  it.effect('five files all show: no line stands in for a single row', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(FileCardNoDeps, {})
      s.resolve(LoadFiles, loaded(...['a.md', 'b.md', 'c.md', 'd.md', 'e.md'].map(name => file(name))))
        .expect(Locator.attr('data-file-row', 'e.md'))
        .toExist()
        .expect(Locator.attr('data-file-more'))
        .toBeAbsent()
    }),
  )

  it.effect('a call that failed or still runs draws nothing', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(FileCardNoDeps, {})
      s.resolve(LoadFiles, loaded()).expect(Locator.attr('data-file-card', 'none')).toExist()
    }),
  )
})

describe('the File preview panel', () => {
  it('tells a file by its type, then by its name, and never draws an SVG as an image', () => {
    assert.strictEqual(FileFacts.kindOf({ name: 'README.md', mediaType: 'text/plain' }), 'markdown')
    assert.strictEqual(FileFacts.kindOf({ name: 'report.pdf', mediaType: 'application/pdf' }), 'pdf')
    assert.notStrictEqual(FileFacts.kindOf({ name: 'logo.svg', mediaType: 'image/svg+xml' }), 'image')
    assert.strictEqual(FileFacts.line({ name: 'LICENSE', mediaType: 'text/plain', size: 12 }), 'Text · 12 B')
  })

  it.effect('renders Markdown without fetching its images, and shows its source on demand', () =>
    Effect.gen(function* () {
      const readme = preview('README.md')
      const s = yield* HtmlScene.make(FilePreviewNoDeps, {})
      s.expect(Locator.attr('data-file-preview', 'loading'))
        .toExist()
        .resolve(LoadFile, show(readme))
        .emitted(IslandEvents.TitleChanged({ title: 'README.md' }))
        .expect(Locator.attr('data-file-preview-markdown'))
        .toExist()
        .expect(Locator.attr('src', 'https://example.com/track.png'))
        .toBeAbsent()
        .click(Locator.attr('data-file-preview-view', 'source'))
        .expectMount(codeOf(readme))
        .expect(Locator.attr('data-file-preview-markdown'))
        .toBeAbsent()
    }),
  )

  it('a CSV or TSV file is a table by its type or its name, unless its bytes are not text', () => {
    assert.strictEqual(FileFacts.kindOf({ name: 'export', mediaType: 'text/csv; charset=utf-8' }), 'table')
    assert.strictEqual(FileFacts.kindOf({ name: 'export', mediaType: 'text/tab-separated-values' }), 'table')
    assert.strictEqual(FileFacts.kindOf({ name: 'Export.TSV', mediaType: 'text/plain' }), 'table')
    assert.strictEqual(FileFacts.kindOf({ name: 'export.csv', mediaType: 'application/octet-stream' }), 'file')
    assert.strictEqual(FileFacts.line({ name: 'timings.csv', mediaType: 'text/csv', size: 640 }), 'Table · CSV · 640 B')
  })

  it.effect('a CSV file opens as a table with a switch to its source, and one longer than the read says where it is cut', () =>
    Effect.gen(function* () {
      const file = csv('sales.csv', 'city,total\nParis,12\n')
      const s = yield* HtmlScene.make(FilePreviewNoDeps, {})
      s.resolve(LoadFile, show(file))
        .emitted(IslandEvents.TitleChanged({ title: 'sales.csv' }))
        .expect(Locator.attr('data-file-preview', 'table'))
        .toExist()
        .expect(Locator.attr('data-file-preview-none'))
        .toBeAbsent()
        .expect(Locator.attr('data-file-preview-view', 'rendered'))
        .toHaveText('Table')
        .click(Locator.attr('data-file-preview-view', 'source'))
        .expectMount(codeOf(file))
      const long = yield* HtmlScene.make(FilePreviewNoDeps, {})
      long
        .resolve(LoadFile, show(csv('long.csv', 'a,b\n1,2\n', { truncated: true })))
        .emitted(IslandEvents.TitleChanged({ title: 'long.csv' }))
        .expect(Locator.attr('data-file-preview-truncated'))
        .toHaveText(/first 2,000,000 characters/)
    }),
  )

  it.effect('Copy takes the source; a shortened file offers its download instead', () =>
    Effect.gen(function* () {
      const readme = preview('README.md')
      const s = yield* HtmlScene.make(FilePreviewNoDeps, {})
      s.resolve(LoadFile, show(readme))
        .emitted(IslandEvents.TitleChanged({ title: 'README.md' }))
        .click(Locator.attr('data-file-preview-copy'))
        .resolve(CopySource.make({ text: readme.text ?? '' }), FilePreviewMessage.Copied({ done: true }))
        .expect(Locator.attr('data-file-preview-copy'))
        .toHaveText('Copied')
      const long = yield* HtmlScene.make(FilePreviewNoDeps, {})
      long
        .resolve(LoadFile, show(preview('long.md', { truncated: true })))
        .emitted(IslandEvents.TitleChanged({ title: 'long.md' }))
        .expect(Locator.attr('data-file-preview-copy'))
        .toBeAbsent()
        .expect(Locator.attr('data-file-preview-truncated'))
        .toHaveText(/first 200,000 characters/)
    }),
  )

  it.effect('a file nothing previews says so and downloads', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(FilePreviewNoDeps, {})
      s.resolve(LoadFile, show(preview('a.zip', { kind: 'file', text: null })))
        .emitted(IslandEvents.TitleChanged({ title: 'a.zip' }))
        .expect(Locator.attr('data-file-preview-none'))
        .toHaveText(/No preview for this kind of file/)
        .click(Locator.attr('data-file-preview-download-large'))
        .resolve(SavePreviewed.make({ id: idOf('a'), name: 'a.zip' }), FilePreviewMessage.Saved())
        .expect(HtmlLocator.role('status'))
        .toHaveText('Downloading')
    }),
  )

  it.effect('a failed read names the file, and Retry reads it again', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(FilePreviewNoDeps, {})
      s.resolve(LoadFile, FilePreviewMessage.Failed({ name: 'README.md', message: 'no longer stored' }))
        .expect(HtmlLocator.role('alert'))
        .toHaveText(/README\.md: no longer stored/)
        .click(HtmlLocator.role('button', { name: 'Retry' }))
        .resolve(LoadFile, show(preview('README.md')))
        .emitted(IslandEvents.TitleChanged({ title: 'README.md' }))
        .expect(Locator.attr('data-file-preview', 'markdown'))
        .toExist()
    }),
  )

  it.effect('two panels keep their own view: one on Source leaves the other rendered', () =>
    Effect.gen(function* () {
      const readme = preview('README.md')
      const one = yield* HtmlScene.make(FilePreviewNoDeps, {})
      const two = yield* HtmlScene.make(FilePreviewNoDeps, {})
      one.resolve(LoadFile, show(readme)).emitted(IslandEvents.TitleChanged({ title: 'README.md' }))
      two.resolve(LoadFile, show(readme)).emitted(IslandEvents.TitleChanged({ title: 'README.md' }))
      one.click(Locator.attr('data-file-preview-view', 'source')).expectMount(codeOf(readme))
      two.expect(Locator.attr('data-file-preview-markdown')).toExist()
    }),
  )
})
