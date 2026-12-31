import { RevealActiveListRow } from '@notrecode/web-plugin/keyboard-list'
import { Menu, MenuEvents } from '@effect/ui-kit'
import { Subscription } from '@effect/ui'
import { HtmlCommand } from '@effect/ui/html'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Schema } from 'effect'
import FilesIsland, {
  Files,
  FilesMessage,
  FilesNoDeps,
  filesUrl,
  HighlightFile,
  ListFolder,
  ListEditors,
  OpenEditor,
  DownloadFile,
  OpenFile,
  parseQuery,
  LoadChanges,
  LoadDrafts,
  LoadRoots,
  OpenPath,
  LoadThreads,
  SaveFile,
  SearchFiles,
  StartFiles,
  WriteComments,
} from '../src/ui/files.ts'
import { CodeHighlight } from '@notrecode/web-plugin/markdown'
import { FileIcons } from '@notrecode/web-plugin/file-icons'
import { FilesPackage } from '../src/ui/files-package.ts'
import { FilesText } from '../src/ui/files-text.ts'
import {
  downloadPathOpener,
  filesDownloadCommand,
  filesGoToFileCommand,
  filesMentionSource,
  filesOpenCommand,
  filesPanel,
  filesPathOpener,
  pagePathOpener,
} from '../src/ui-metadata.ts'
import { IslandEvents } from '@notrecode/web-plugin'
import { UiContribution } from '@notrecode/runtime-contracts/ui-contribution'
import { pagePathOpeners, pathOpening } from '@notrecode/web-plugin/path-openers'
import { SelectField, SelectFieldEvents } from '@notrecode/web-plugin/select-field'

/**
 * The Files panel (dshfiles' editor, `plugins/tools-core/README.md`): the scenes drive the component one press
 * at a time and assert the operation each press asks for; `fs-browse.test.ts` proves the operations themselves.
 */

const root = [
  { name: 'src', kind: 'directory', ignored: false },
  { name: 'dist', kind: 'directory', ignored: true },
  { name: 'notes.yaml', kind: 'file', ignored: false },
] as const

const src = [{ name: 'index.ts', kind: 'file', ignored: false }] as const

/** A thread with nothing changed against its base yet. */
const unchanged = FilesMessage.LoadedChanges({ files: [], note: '' })

/** A project root with the files the viewer draws as documents: a README, a package.json and its pnpm lock file. */
const project = [
  { name: 'docs', kind: 'directory', ignored: false },
  { name: 'README.md', kind: 'file', ignored: false },
  { name: 'package.json', kind: 'file', ignored: false },
  { name: 'pnpm-lock.yaml', kind: 'file', ignored: false },
] as const

/** A panel of thread `t1` with its root folder listed. */
const opened = (thread = 't1', entries: ReadonlyArray<(typeof root)[number] | (typeof project)[number]> = root) =>
  Effect.map(HtmlScene.make(FilesNoDeps, {}), s =>
    s
      .resolve(StartFiles, FilesMessage.Started({ thread, file: '', line: 0, diff: false, view: 'preview', changesAs: 'list' }))
      .resolve(LoadDrafts, FilesMessage.DraftsUnavailable())
      .resolve(LoadChanges, unchanged)
      .resolve(ListFolder, FilesMessage.Listed({ path: '', entries, truncated: false })),
  )

describe('the Files panel', () => {
  it('is a per-thread panel kind drawn by the tools-core island', () => {
    assert.deepInclude(filesPanel, { plugin: 'tools-core', id: 'files', multiple: true })
    assert.deepStrictEqual(filesPanel.params, ['threadId', 'path', 'line', 'goto', 'revision'])
    assert.deepStrictEqual(filesPanel.source, { _tag: 'Island', module: '@notrecode/tools-core/ui/files' })
    assert.strictEqual(FilesIsland.component, Files)
  })

  // Open from anywhere: a file mention's chip offers Open in Files, a typed page command an agent may run too.
  it('opens from a file mention at that path, through one page command', () => {
    assert.deepInclude(filesOpenCommand, { id: 'page.toolscore.files.open', authority: 'any' })
    assert.deepStrictEqual(filesOpenCommand.run, {
      _tag: 'OpenPanel',
      kind: 'files',
      params: { threadId: '{input.thread}', path: '{input.path}', line: '{input.line}', revision: '{input.revision}' },
    })
    assert.deepInclude(filesMentionSource.chip.actions, { label: 'Open in Files', command: 'page.toolscore.files.open', input: { path: '{target}' } })
  })

  // A linked path, a review diff head, a failing test's location and a Problems row run the highest-priority opener:
  // Files claims every path above host-open's editor (priority 0), on the thread the link sits in.
  it('opens every path a page links, on the link\u2019s thread and line, above the editor', () => {
    assert.deepStrictEqual(Schema.decodeUnknownSync(UiContribution)(filesPathOpener), filesPathOpener)
    assert.strictEqual(filesPathOpener.command, filesOpenCommand.id)
    const editor = {
      _tag: 'PathOpener',
      plugin: 'host-open',
      id: 'editor',
      title: 'Open in editor',
      command: 'page.hostopen.path',
      input: { thread: '{threadId}', path: '{path}', line: '{line}' },
    } as const
    const opening = pathOpening({ openers: [editor, filesPathOpener], facts: { path: 'src/a.ts', line: 42, threadId: 't2' } })
    assert.deepStrictEqual(opening, {
      title: 'Open in Files',
      command: 'page.toolscore.files.open',
      input: { thread: 't2', path: 'src/a.ts', line: 42 },
      href: '/?file=src%2Fa.ts&thread=t2',
    })
    // An answer's link carries the commit the answer was written against: Files opens the file as it was then.
    const anchored = pathOpening({ openers: [editor, filesPathOpener], facts: { path: 'src/a.ts', line: undefined, threadId: 't2', revision: 'c0ffee12' } })
    assert.deepStrictEqual(anchored?.input, { thread: 't2', path: 'src/a.ts', revision: 'c0ffee12' })
  })

  // An archive an answer names is a file to take home, not to read: its link downloads it (VS Code's explorer
  // Download…), above Files, while a source file still opens in Files.
  it('downloads an archive a page links, and still opens a source file in Files', () => {
    assert.deepStrictEqual(Schema.decodeUnknownSync(UiContribution)(downloadPathOpener), downloadPathOpener)
    assert.deepStrictEqual(Schema.decodeUnknownSync(UiContribution)(filesDownloadCommand), filesDownloadCommand)
    assert.deepInclude(filesDownloadCommand, { id: 'page.toolscore.files.download', authority: 'human', needsThread: true })
    assert.deepStrictEqual(filesDownloadCommand.run, {
      _tag: 'Download',
      operation: 'fs.download',
      input: { path: '{input.path}', thread: '{threadId}' },
      field: 'url',
    })
    const openers = [filesPathOpener, downloadPathOpener]
    assert.deepStrictEqual(pathOpening({ openers, facts: { path: 'dist/site.ZIP', line: undefined, threadId: 't2' } }), {
      title: 'Download',
      command: 'page.toolscore.files.download',
      input: { path: 'dist/site.ZIP' },
    })
    assert.strictEqual(pathOpening({ openers, facts: { path: '/tmp/release.tar.gz', line: undefined, threadId: 't2' } })?.command, filesDownloadCommand.id)
    assert.strictEqual(pathOpening({ openers, facts: { path: 'src/a.ts', line: 3, threadId: 't2' } })?.command, filesOpenCommand.id)
    assert.deepInclude(filesMentionSource.chip.actions, { label: 'Download', command: 'page.toolscore.files.download', input: { path: '{target}' } })
  })

  // The code viewer claims every link pinned to a revision (priority 2); an archive has no code to show there.
  it('downloads an archive from a pinned link too, and one no revision holds', () => {
    const viewer = {
      _tag: 'PathOpener',
      plugin: 'code-viewer',
      id: 'viewer',
      title: 'Open in viewer',
      command: 'page.codeviewer.open',
      input: { path: '{path}' },
      needs: ['revision'],
      priority: 2,
    } as const
    const openers = [filesPathOpener, viewer, downloadPathOpener]
    const command = (path: string, facts: { readonly revision?: string; readonly unversioned?: boolean }) =>
      pathOpening({ openers, facts: { path, line: undefined, threadId: 't1', ...facts } })?.command
    assert.strictEqual(command('docs/spec.pdf', { revision: 'c0ffee12' }), filesDownloadCommand.id)
    assert.strictEqual(command('src/a.ts', { revision: 'c0ffee12' }), viewer.command)
    assert.strictEqual(command('dist/site.zip', { unversioned: true }), filesDownloadCommand.id)
    assert.isUndefined(command('src/later.ts', { unversioned: true }))
  })

  // Owner, 2026-12-24: a page an agent names opens as a page, in a browser tab.
  it('opens a named page in a new tab, pinned to a revision or held by none', () => {
    assert.deepStrictEqual(Schema.decodeUnknownSync(UiContribution)(pagePathOpener), pagePathOpener)
    const opening = (facts: { readonly revision?: string; readonly unversioned?: boolean }) =>
      pathOpening({ openers: [filesPathOpener, pagePathOpener], facts: { path: '/w/.tmp/a.html', line: undefined, threadId: 't2', ...facts } })
    for (const facts of [{}, { revision: 'c0ffee12' }, { unversioned: true }])
      assert.deepInclude(opening(facts), { title: 'Open in a new tab', href: '/?file=%2Fw%2F.tmp%2Fa.html&thread=t2', newTab: true })
  })

  it.effect('downloads the open file from its bar, and a binary file from where it says it has no text', () =>
    Effect.gen(function* () {
      // The page's own openers, Download among them: the notice offers it once, as its own button, never as a view to open in.
      yield* Effect.acquireRelease(
        Effect.sync(() => pagePathOpeners.provide(() => [downloadPathOpener, filesPathOpener])),
        () => Effect.sync(() => pagePathOpeners.provide(() => [])),
      )
      const s = yield* HtmlScene.make(FilesNoDeps, {})
      s.resolve(StartFiles, FilesMessage.Started({ thread: 't1', file: 'dist/site.zip', line: 0, diff: false, view: 'preview', changesAs: 'list' }))
        .resolve(LoadDrafts, FilesMessage.DraftsUnavailable())
        .resolve(LoadChanges, unchanged)
        .resolve(ListFolder, FilesMessage.Listed({ path: '', entries: root, truncated: false }))
        .resolve(ListFolder, FilesMessage.Listed({ path: 'dist', entries: [{ name: 'site.zip', kind: 'file', ignored: true }], truncated: false }))
        .resolve(OpenFile, FilesMessage.OpenedBinary({ path: 'dist/site.zip' }))
        .expect(Locator.attr('data-files-binary'))
        .toHaveText(/Binary file: it has no text to show/u)
        .expect(Locator.attr('data-files-action', 'binary-opener'))
        .toBeAbsent()
        .expect(Locator.attr('data-files-action', 'download'))
        .toHaveAttribute('aria-label', 'Download site.zip')
        .click(Locator.attr('data-files-action', 'download-binary'))
        .expectExact(DownloadFile.make({ thread: 't1', path: 'dist/site.zip' }))
        .expect(Locator.attr('data-files-state'))
        .toHaveText(/Preparing the download/u)
        .resolve(DownloadFile, FilesMessage.Downloaded({ name: 'site.zip' }))
        .expect(Locator.attr('data-files-state'))
        .toHaveText(/Downloading site\.zip/u)
        .click(Locator.attr('data-files-action', 'download'))
        .expectExact(DownloadFile.make({ thread: 't1', path: 'dist/site.zip' }))
        .resolve(DownloadFile, FilesMessage.DownloadFailed({ message: 'this download link expired' }))
        .expect(Locator.attr('data-files-state'))
        .toHaveText(/expired/u)
    }),
  )

  it.effect('lists the tree a folder at a time, opens a file with line numbers and selects a line in its URL state', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.expect(Locator.attr('data-files-folder', 'src'))
        .toExist()
        .expect(Locator.attr('data-files-file', 'notes.yaml'))
        .toExist()
        .click(Locator.attr('data-files-folder', 'src'))
        .expectExact(ListFolder.make({ thread: 't1', path: 'src' }))
        .resolve(ListFolder, FilesMessage.Listed({ path: 'src', entries: src, truncated: false }))
        .click(Locator.attr('data-files-file', 'src/index.ts'))
        .expectExact(filesUrl.save({ file: 'src/index.ts', line: '', diff: '', view: '' }, 'push'), OpenFile.make({ thread: 't1', path: 'src/index.ts' }))
        .resolve(filesUrl.writing, undefined)
        .resolve(OpenFile, FilesMessage.Opened({ path: 'src/index.ts', text: 'const a = 1\nconst b = 2\n', bytes: 24 }))
        .expect(Locator.attr('data-files-line'))
        .toHaveCount(2)
        // The one highlighter the timeline's code blocks use (`@notrecode/web-plugin/highlight`) colours the file in place.
        .expectExact(HighlightFile.make({ path: 'src/index.ts', text: 'const a = 1\nconst b = 2\n' }))
        .resolve(
          HighlightFile,
          FilesMessage.Highlighted({
            path: 'src/index.ts',
            text: 'const a = 1\nconst b = 2\n',
            lines: [
              [
                { text: 'const', tone: 'keyword' },
                { text: ' a = ', tone: null },
                { text: '1', tone: 'constant' },
              ],
              [{ text: 'const b = 2', tone: null }],
            ],
          }),
        )
        .expect(Locator.inside(Locator.attr('data-files-line', '1'), Locator.attr('data-tone', 'keyword')))
        .toHaveText('const')
        .expect(Locator.attr('data-files-line', '1'))
        .toHaveText(/const a = 1/u)
        .expect(Locator.attr('data-files-file', 'src/index.ts'))
        .toHaveAttribute('aria-current', 'true')
        .click(Locator.attr('aria-label', 'Line 2'))
        .expectExact(filesUrl.save({ line: '2' }))
        .resolve(filesUrl.writing, undefined)
        .expect(Locator.attr('data-files-viewer', 'src/index.ts'))
        .toHaveAttribute('data-files-selected-line', '2')
    }),
  )

  // Owner, 2026-12-15: a file an answer names opens as the answer saw it (a GitHub permalink), read-only, with the way to
  // the workspace's own version beside it.
  it.effect('opens a file read-only at the revision its opener named, and Open current shows the workspace version', () =>
    Effect.gen(function* () {
      const revision = 'c0ffee1234567890'
      const s = yield* HtmlScene.make(FilesNoDeps, {})
      s.resolve(StartFiles, FilesMessage.Started({ thread: 't1', file: 'src/index.ts', line: 0, diff: false, view: 'preview', changesAs: 'list', revision }))
        .expect(Locator.attr('data-files-revision', revision))
        .toExist()
        .resolve(LoadDrafts, FilesMessage.DraftsUnavailable())
        .resolve(LoadChanges, unchanged)
        .resolve(ListFolder, FilesMessage.Listed({ path: '', entries: root, truncated: false }))
        .resolve(ListFolder, FilesMessage.Listed({ path: 'src', entries: src, truncated: false }))
        .resolve(OpenFile, FilesMessage.Opened({ path: 'src/index.ts', text: 'const a = 0\n', bytes: 12 }))
        .resolve(HighlightFile, FilesMessage.Highlighted({ path: 'src/index.ts', text: 'const a = 0\n', lines: [[{ text: 'const a = 0', tone: null }]] }))
        .expect(Locator.attr('data-files-revision', revision))
        .toHaveText(/At c0ffee123456/u)
        .expect(Locator.attr('data-files-state'))
        .toHaveText(/read-only/u)
        .expect(Locator.attr('data-files-action', 'edit'))
        .toBeAbsent()
        .expect(Locator.attr('data-files-action', 'download'))
        .toBeAbsent()
        .click(Locator.attr('data-files-action', 'current'))
        .expectExact(OpenFile.make({ thread: 't1', path: 'src/index.ts' }), filesUrl.save({ file: 'src/index.ts', line: '' }))
        .resolve(filesUrl.writing, undefined)
        .resolve(OpenFile, FilesMessage.Opened({ path: 'src/index.ts', text: 'const a = 1\n', bytes: 12 }))
        .resolve(HighlightFile, FilesMessage.Highlighted({ path: 'src/index.ts', text: 'const a = 1\n', lines: [[{ text: 'const a = 1', tone: null }]] }))
        .expect(Locator.attr('data-files-revision'))
        .toBeAbsent()
        .expect(Locator.attr('data-files-action', 'edit'))
        .toExist()
    }),
  )

  // Owner, 2026-12-23: a link to a file opens that file, so a panel opened on one says when it shows another.
  it.effect('tells the layout which file it moved to when it was opened on one; an explorer says nothing', () =>
    Effect.gen(function* () {
      const started = { thread: 't1', file: 'notes.yaml', line: 0, diff: false, view: 'preview', changesAs: 'list' } as const
      const pick = (panelPath?: string) =>
        Effect.gen(function* () {
          const s = yield* HtmlScene.make(FilesNoDeps, {})
          const drawn = s.resolve(StartFiles, FilesMessage.Started(panelPath === undefined ? started : { ...started, panelPath }))
          const answered = panelPath === undefined ? drawn : drawn.emitted(IslandEvents.PanelMoved({ params: { path: 'notes.yaml' } }))

          return answered
            .resolve(LoadDrafts, FilesMessage.DraftsUnavailable())
            .resolve(LoadChanges, unchanged)
            .resolve(ListFolder, FilesMessage.Listed({ path: '', entries: root, truncated: false }))
            .resolve(OpenFile, FilesMessage.OpenFailed({ path: 'notes.yaml', message: 'Nothing exists at notes.yaml.' }))
            .expect(Locator.attr('data-files-open-error', 'notes.yaml'))
            .toHaveText(/Could not open notes\.yaml.*Nothing exists/u)
            .type(Locator.attr('data-files-query'), '/other/b.ts:2')
            .keydown(Locator.attr('data-files-query'), 'Enter')
        })
      const wrote = [
        filesUrl.save({ file: '/other/b.ts', line: '2', diff: '', view: '' }, 'push'),
        OpenPath.make({ thread: 't1', path: '/other/b.ts' }),
      ] as const
      const refused = FilesMessage.AnyFailed({ path: '/other/b.ts', message: 'Nothing exists at /other/b.ts.' })
      const explorer = yield* pick()
      explorer
        .expectExact(...wrote)
        .resolve(filesUrl.writing, undefined)
        .resolve(OpenPath, refused)
      const panel = yield* pick('notes.yaml')
      panel
        .emitted(IslandEvents.PanelMoved({ params: { path: '/other/b.ts', line: '', revision: '', goto: '' } }))
        .expectExact(...wrote)
        .resolve(filesUrl.writing, undefined)
        .resolve(OpenPath, refused)
    }),
  )

  // GitHub's code view and VS Code put the tree beside the file; a narrow pane (a phone, a thin dock) shows one at a
  // time, as GitHub mobile does: a file replaces the tree, Back returns to it.
  // A plugin that declares a view for a kind of file (print3d's 3D view for `.stl`) is offered where Files cannot draw it.
  it.effect('offers the plugin view that claims a binary file it cannot draw, and runs it on the file', () =>
    Effect.gen(function* () {
      const opener = {
        _tag: 'PathOpener',
        plugin: 'print3d',
        id: 'model',
        title: '3D view',
        command: 'page.print3d.view',
        input: { path: '{path}', threadId: '{threadId}' },
        extensions: ['stl'],
        priority: 5,
      } as const
      yield* Effect.acquireRelease(
        Effect.sync(() => pagePathOpeners.provide(() => [opener, filesPathOpener])),
        () => Effect.sync(() => pagePathOpeners.provide(() => [])),
      )
      const s = yield* opened()
      s.click(Locator.attr('data-files-folder', 'src'))
        .resolve(
          ListFolder,
          FilesMessage.Listed({
            path: 'src',
            entries: [
              { name: 'photo.raw', kind: 'file', ignored: false },
              { name: 'plate.stl', kind: 'file', ignored: false },
            ],
            truncated: false,
          }),
        )
        .click(Locator.attr('data-files-file', 'src/photo.raw'))
        .resolve(filesUrl.writing, undefined)
        .resolve(OpenFile, FilesMessage.OpenedBinary({ path: 'src/photo.raw' }))
        .expect(Locator.attr('data-files-binary'))
        .toExist()
        .expect(Locator.attr('data-files-action', 'binary-opener'))
        .toBeAbsent()
        .click(Locator.attr('data-files-file', 'src/plate.stl'))
        .resolve(filesUrl.writing, undefined)
        .resolve(OpenFile, FilesMessage.OpenedBinary({ path: 'src/plate.stl' }))
        .expect(Locator.attr('data-files-action', 'binary-opener'))
        .toHaveText('3D view')
        .click(Locator.attr('data-files-action', 'binary-opener'))
        .emitted(IslandEvents.RunCommand({ command: 'print3d.view', input: { path: 'src/plate.stl', threadId: 't1' } }))
    }).pipe(Effect.scoped),
  )

  it.effect('shows the file beside the tree, and in a narrow pane takes turns with it: a file replaces the tree, Back returns', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.expect(Locator.attr('data-files-panel', 't1'))
        .toHaveAttribute('data-files-pane', 'tree')
        .click(Locator.attr('data-files-file', 'notes.yaml'))
        .resolve(filesUrl.writing, undefined)
        .resolve(OpenFile, FilesMessage.Opened({ path: 'notes.yaml', text: 'Hello\n', bytes: 8 }))
        .resolve(HighlightFile, FilesMessage.Highlighted({ path: 'notes.yaml', text: 'Hello\n', lines: null }))
        .expect(Locator.attr('data-files-panel', 't1'))
        .toHaveAttribute('data-files-pane', 'file')
        .expect(Locator.attr('data-files-tree-column'))
        .toExist()
        .click(Locator.attr('data-files-action', 'back'))
        .resolve(HtmlCommand.Focus, { found: true })
        .expect(Locator.attr('data-files-panel', 't1'))
        .toHaveAttribute('data-files-pane', 'tree')
    }),
  )

  // The page's own Go to file (⌘P with the focus outside the panel, or its palette row) reuses the Files panel already open
  // for the thread (`instanceKey: 'path'`): the opener's `goto` arrives over that panel's own params, so it keeps the file
  // it shows and its box takes the caret.
  it.effect('reused by Go to file, a panel keeps the file it shows and its Go to file box takes the caret', () =>
    Effect.gen(function* () {
      assert.deepInclude(filesGoToFileCommand, { id: 'page.toolscore.files.goto', authority: 'any', needsThread: true, readOnly: true })
      assert.deepStrictEqual(filesGoToFileCommand.keys, ['Mod+P'])
      assert.deepStrictEqual(filesGoToFileCommand.run, { _tag: 'OpenPanel', kind: 'files', params: { goto: 'file' } })
      assert.strictEqual(filesPanel.instanceKey, 'path')
      const text = 'a\n'
      const s = yield* HtmlScene.make(FilesNoDeps, {})
      s.resolve(StartFiles, FilesMessage.Started({ thread: 't1', file: 'src/index.ts', line: 0, diff: false, view: 'preview', changesAs: 'list', goto: true }))
        .resolve(LoadDrafts, FilesMessage.DraftsUnavailable())
        .resolve(LoadChanges, unchanged)
        .resolve(ListFolder, FilesMessage.Listed({ path: '', entries: root, truncated: false }))
        .resolve(ListFolder, FilesMessage.Listed({ path: 'src', entries: src, truncated: false }))
        .resolve(HtmlCommand.Focus, { found: true })
        .resolve(HtmlCommand.Select, { found: true })
        .resolve(OpenFile, FilesMessage.Opened({ path: 'src/index.ts', text, bytes: text.length }))
        .resolve(HighlightFile, FilesMessage.Highlighted({ path: 'src/index.ts', text, lines: null }))
        .expect(Locator.attr('data-files-query'))
        .toExist()
        .expect(Locator.attr('data-files-viewer', 'src/index.ts'))
        .toExist()
    }),
  )

  // GitHub's Go to file at the top of the tree, with VS Code's Quick Open keys: ⌘P from anywhere in the panel, the
  // ranked paths of the panel's thread replace the tree while there is text, ↑↓ Enter open, `path:42` lands on a line.
  it.effect('goes to a file by name with ⌘P: ranked paths of the thread, arrow keys, Enter opens it at the line typed', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      const query = Locator.attr('data-files-query')
      s.keydown(Locator.attr('data-files-folder', 'src'), 'p', { meta: true })
        .expectDefaultPrevented()
        .resolve(HtmlCommand.Focus, { found: true })
        .resolve(HtmlCommand.Select, { found: true })
        .type(query, 'idx:2')
        .expectExact(SearchFiles.make({ thread: 't1', query: 'idx' }))
        .resolve(SearchFiles, FilesMessage.FoundFiles({ query: 'idx', paths: ['src/index.ts', 'test/index.test.ts'] }))
        .expectMount(RevealActiveListRow({ id: 'files-result-0' }))
        .expect(Locator.attr('data-files-tree'))
        .toBeAbsent()
        .expect(Locator.attr('data-files-result', 'src/index.ts'))
        .toHaveAttribute('aria-selected', 'true')
        .keydown(query, 'ArrowDown')
        .expect(Locator.attr('data-files-result', 'test/index.test.ts'))
        .toHaveAttribute('aria-selected', 'true')
        .keydown(query, 'ArrowUp')
        .keydown(query, 'Enter')
        .expectExact(
          filesUrl.save({ file: 'src/index.ts', line: '2', diff: '', view: '' }, 'push'),
          OpenFile.make({ thread: 't1', path: 'src/index.ts' }),
          ListFolder.make({ thread: 't1', path: 'src' }),
        )
        .resolve(filesUrl.writing, undefined)
        .resolve(ListFolder, FilesMessage.Listed({ path: 'src', entries: src, truncated: false }))
        .resolve(OpenFile, FilesMessage.Opened({ path: 'src/index.ts', text: 'a\nb\n', bytes: 4 }))
        .resolve(HighlightFile, FilesMessage.Highlighted({ path: 'src/index.ts', text: 'a\nb\n', lines: null }))
        .resolve(HtmlCommand.ScrollIntoView, { found: true })
        .expect(Locator.attr('data-files-tree'))
        .toExist()
        .expect(Locator.attr('data-files-viewer', 'src/index.ts'))
        .toHaveAttribute('data-files-selected-line', '2')
        .expect(Locator.attr('data-files-panel', 't1'))
        .toHaveAttribute('data-files-pane', 'file')
      assert.deepStrictEqual(parseQuery('src/a.ts:42'), { path: 'src/a.ts', line: 42 })
      assert.deepStrictEqual(parseQuery(':7'), { path: '', line: 7 })
      assert.deepStrictEqual(parseQuery('a.ts'), { path: 'a.ts', line: 0 })
    }),
  )

  // VS Code's find box: ⌘F from anywhere in the panel, every match marked over the colours, `n of m`, Enter and ⇧Enter
  // step and wrap, Esc closes and keeps the text for next time.
  it.effect('finds in the open file with ⌘F: marks every match, counts them, steps and wraps with Enter and ⇧Enter', () =>
    Effect.gen(function* () {
      const text = 'retry once\nno match\nRetry twice\n'
      const s = yield* opened()
      const find = Locator.attr('data-files-find-input')
      s.click(Locator.attr('data-files-file', 'notes.yaml'))
        .resolve(filesUrl.writing, undefined)
        .resolve(OpenFile, FilesMessage.Opened({ path: 'notes.yaml', text, bytes: text.length }))
        .resolve(HighlightFile, FilesMessage.Highlighted({ path: 'notes.yaml', text, lines: null }))
        .keydown(Locator.attr('data-files-viewer', 'notes.yaml'), 'f', { ctrl: true })
        .expectDefaultPrevented()
        .resolve(HtmlCommand.Focus, { found: true })
        .resolve(HtmlCommand.Select, { found: true })
        .type(find, 'retry')
        .resolve(HtmlCommand.ScrollIntoView, { found: true })
        .expect(Locator.attr('data-files-match'))
        .toHaveCount(2)
        .expect(Locator.attr('data-files-find-count'))
        .toHaveText('1 of 2')
        .expect(Locator.inside(Locator.attr('data-files-line', '3'), Locator.attr('data-files-match', '1')))
        .toHaveText('Retry')
        .keydown(find, 'Enter')
        .resolve(HtmlCommand.ScrollIntoView, { found: true })
        .expect(Locator.attr('data-files-find-count'))
        .toHaveText('2 of 2')
        .keydown(find, 'Enter')
        .resolve(HtmlCommand.ScrollIntoView, { found: true })
        .expect(Locator.attr('data-files-find-count'))
        .toHaveText('1 of 2')
        .keydown(find, 'Enter', { shift: true })
        .resolve(HtmlCommand.ScrollIntoView, { found: true })
        .expect(Locator.attr('data-files-find-count'))
        .toHaveText('2 of 2')
        .keydown(find, 'Escape')
        .expect(Locator.attr('data-files-find'))
        .toBeAbsent()
        .expect(Locator.attr('data-files-match'))
        .toBeAbsent()
    }),
  )

  // The thread's change against its base (reviews.threadDiff): VS Code's explorer letters and folder dots, Zed's gutter
  // bars and expanded hunks, GitHub's `+N −M` and its pull request file tree. Without the reviews plugin, none of it.
  it.effect('shows what the thread changed against its base: tree letters, gutter marks, the change inline and a changed-files list', () =>
    Effect.gen(function* () {
      const text = 'a\nB2\nc\n'
      const change = {
        path: 'src/index.ts',
        status: 'modified',
        additions: 1,
        deletions: 2,
        binary: false,
        hunks: [
          {
            newStart: 1,
            newLines: 3,
            lines: [
              { kind: 'context', text: 'a', oldLine: 1, newLine: 1 },
              { kind: 'delete', text: 'b', oldLine: 2, newLine: null },
              { kind: 'delete', text: 'b again', oldLine: 3, newLine: null },
              { kind: 'add', text: 'B2', oldLine: null, newLine: 2 },
              { kind: 'context', text: 'c', oldLine: 4, newLine: 3 },
            ],
          },
        ],
      } as const
      const s = yield* HtmlScene.make(FilesNoDeps, {})
      s.resolve(StartFiles, FilesMessage.Started({ thread: 't1', file: '', line: 0, diff: false, view: 'preview', changesAs: 'list' }))
        .resolve(LoadDrafts, FilesMessage.DraftsUnavailable())
        .resolve(ListFolder, FilesMessage.Listed({ path: '', entries: root, truncated: false }))
        .resolve(LoadChanges, FilesMessage.LoadedChanges({ files: [change], note: '' }))
        .expect(Locator.attr('data-files-holds-changes'))
        .toHaveCount(1)
        .click(Locator.attr('data-files-action', 'changed'))
        .expect(Locator.attr('data-files-tree'))
        .toBeAbsent()
        .click(Locator.attr('data-files-change', 'src/index.ts'))
        .expectExact(
          filesUrl.save({ file: 'src/index.ts', line: '', diff: '1', view: '' }, 'push'),
          OpenFile.make({ thread: 't1', path: 'src/index.ts' }),
          ListFolder.make({ thread: 't1', path: 'src' }),
        )
        .resolve(filesUrl.writing, undefined)
        .resolve(ListFolder, FilesMessage.Listed({ path: 'src', entries: src, truncated: false }))
        .resolve(OpenFile, FilesMessage.Opened({ path: 'src/index.ts', text, bytes: text.length }))
        .resolve(HighlightFile, FilesMessage.Highlighted({ path: 'src/index.ts', text, lines: null }))
        .expect(Locator.attr('data-files-viewer', 'src/index.ts'))
        .toHaveAttribute('data-files-diff', 'true')
        .expect(Locator.attr('data-files-deleted'))
        .toHaveCount(2)
        .expect(Locator.attr('data-files-deleted', '3'))
        .toHaveText(/b again/u)
        .expect(Locator.attr('data-files-line', '2'))
        .toHaveAttribute('data-files-added', 'true')
        .expect(Locator.attr('data-files-action', 'diff'))
        .toHaveText(/\+1\s*−2/u)
        .click(Locator.attr('data-files-action', 'diff'))
        .expectExact(filesUrl.save({ diff: '' }))
        .resolve(filesUrl.writing, undefined)
        .expect(Locator.attr('data-files-deleted'))
        .toBeAbsent()
        .expect(Locator.attr('data-files-removed-above', '2'))
        .toExist()
        .click(Locator.attr('data-files-action', 'changed'))
        .expect(Locator.attr('data-files-status', 'modified'))
        .toHaveText('M')
    }),
  )

  // VS Code's Source Control View as List / View as Tree, GitHub's pull request file tree: the changed files flat or by
  // folder, single-child chains compacted into one row; a folder row opens and closes by click and by ← →, as the
  // workspace tree's rows do; the choice is this panel's own URL state.
  it.effect('lists the changed files flat or as a tree of compacted folders that open and close by click and by ← →', () =>
    Effect.gen(function* () {
      const change = (path: string, status: 'added' | 'modified') => ({ path, status, additions: 1, deletions: 0, binary: false, hunks: [] })
      const files = [
        change('src/queue/drain.ts', 'modified'),
        change('src/queue/limits.ts', 'modified'),
        change('src/upload.ts', 'added'),
        change('packages/core/src/index.ts', 'modified'),
        change('README.md', 'modified'),
      ]
      const withChanges = Effect.map(HtmlScene.make(FilesNoDeps, {}), s =>
        s
          .resolve(StartFiles, FilesMessage.Started({ thread: 't1', file: '', line: 0, diff: false, view: 'preview', changesAs: 'list' }))
          .resolve(LoadDrafts, FilesMessage.DraftsUnavailable())
          .resolve(ListFolder, FilesMessage.Listed({ path: '', entries: root, truncated: false }))
          .resolve(LoadChanges, FilesMessage.LoadedChanges({ files, note: '' }))
          .click(Locator.attr('data-files-action', 'changed')),
      )
      const s = yield* withChanges
      const other = yield* withChanges
      const changes = Locator.attr('data-files-changed')
      s.expect(changes)
        .toHaveAttribute('data-files-changed', 'list')
        .expect(Locator.attr('data-files-change'))
        .toHaveCount(5)
        .expect(Locator.attr('data-files-change-folder'))
        .toBeAbsent()
        .click(Locator.attr('data-files-changes-as', 'tree'))
        .expectExact(filesUrl.save({ changesAs: 'tree' }))
        .resolve(filesUrl.writing, undefined)
        .expect(Locator.attr('data-files-change-folder', 'packages/core/src'))
        .toHaveText('packages/core/src')
        .expect(Locator.inside(Locator.attr('data-files-change-node', 'src'), Locator.attr('data-files-change-folder', 'src/queue')))
        .toHaveText('queue')
        .expect(Locator.attr('data-files-change', 'README.md'))
        .toExist()
        // A folder row is a button: a click closes it and hides what it holds, another opens it again.
        .click(Locator.attr('data-files-change-folder', 'src'))
        .expect(Locator.attr('data-files-change-node', 'src'))
        .toHaveAttribute('aria-expanded', 'false')
        .expect(Locator.attr('data-files-change', 'src/upload.ts'))
        .toBeAbsent()
        .expect(Locator.attr('data-files-change-folder', 'src'))
        .toHaveAttribute('tabindex', '0')
        // → opens the folder under the cursor, then enters it; ← closes an open folder, then climbs to its parent.
        .keydown(changes, 'ArrowRight')
        .expect(Locator.attr('data-files-change-node', 'src'))
        .toHaveAttribute('aria-expanded', 'true')
        .keydown(changes, 'ArrowRight')
        .resolve(HtmlCommand.Focus, { found: true })
        .expect(Locator.attr('data-files-change-folder', 'src/queue'))
        .toHaveAttribute('tabindex', '0')
        .keydown(changes, 'ArrowLeft')
        .expect(Locator.attr('data-files-change-node', 'src/queue'))
        .toHaveAttribute('aria-expanded', 'false')
        .keydown(changes, 'ArrowLeft')
        .resolve(HtmlCommand.Focus, { found: true })
        .expect(Locator.attr('data-files-change-folder', 'src'))
        .toHaveAttribute('tabindex', '0')
        .keydown(changes, 'End')
        .resolve(HtmlCommand.Focus, { found: true })
        .expect(Locator.attr('data-files-change', 'README.md'))
        .toHaveAttribute('tabindex', '0')
        .click(Locator.attr('data-files-change', 'src/upload.ts'))
        .expectExact(
          filesUrl.save({ file: 'src/upload.ts', line: '', diff: '1', view: '' }, 'push'),
          OpenFile.make({ thread: 't1', path: 'src/upload.ts' }),
          ListFolder.make({ thread: 't1', path: 'src' }),
        )
        .resolve(filesUrl.writing, undefined)
        .resolve(ListFolder, FilesMessage.Listed({ path: 'src', entries: src, truncated: false }))
        .resolve(OpenFile, FilesMessage.Opened({ path: 'src/upload.ts', text: 'a\n', bytes: 2 }))
        .resolve(HighlightFile, FilesMessage.Highlighted({ path: 'src/upload.ts', text: 'a\n', lines: null }))
        .expect(Locator.attr('data-files-change', 'src/upload.ts'))
        .toHaveAttribute('aria-current', 'true')
      // Writing-plugins rule 7: the other panel keeps its own list.
      other.expect(changes).toHaveAttribute('data-files-changed', 'list')
      assert.deepStrictEqual(
        FilesText.changedTree(files.map(file => ({ path: file.path }))).folders.map(folder => folder.label),
        ['packages/core/src', 'src'],
      )
    }),
  )

  // The workspace tree's folder rows answer a click and ← → the same way (VS Code's explorer).
  it.effect('opens and closes a workspace folder by clicking its row, and by → and ←', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      const tree = Locator.attr('data-files-tree')
      s.click(Locator.attr('data-files-folder', 'src'))
        .resolve(ListFolder, FilesMessage.Listed({ path: 'src', entries: src, truncated: false }))
        .expect(Locator.attr('data-files-node', 'src'))
        .toHaveAttribute('aria-expanded', 'true')
        .click(Locator.attr('data-files-folder', 'src'))
        .expect(Locator.attr('data-files-node', 'src'))
        .toHaveAttribute('aria-expanded', 'false')
        .keydown(tree, 'ArrowRight')
        .expect(Locator.attr('data-files-node', 'src'))
        .toHaveAttribute('aria-expanded', 'true')
        .keydown(tree, 'ArrowLeft')
        .expect(Locator.attr('data-files-node', 'src'))
        .toHaveAttribute('aria-expanded', 'false')
        .expectNone()
    }),
  )

  // VS Code's quick diff: the gutter marks each change (green added, blue changed, a red wedge where lines went); a press
  // opens a peek under it with the removed and added lines, which of how many, ↑ ↓, Open changes and × / Esc. No revert.
  it.effect('peeks at a change from its gutter mark: the lines it removed and added, the others with ↑ ↓, Open changes', () =>
    Effect.gen(function* () {
      const text = 'a\nB\nc\nd\nE\n'
      const change = {
        path: 'src/index.ts',
        status: 'modified',
        additions: 2,
        deletions: 1,
        binary: false,
        hunks: [
          {
            newStart: 1,
            newLines: 5,
            lines: [
              { kind: 'context', text: 'a', oldLine: 1, newLine: 1 },
              { kind: 'delete', text: 'b', oldLine: 2, newLine: null },
              { kind: 'add', text: 'B', oldLine: null, newLine: 2 },
              { kind: 'context', text: 'c', oldLine: 3, newLine: 3 },
              { kind: 'context', text: 'd', oldLine: 4, newLine: 4 },
              { kind: 'add', text: 'E', oldLine: null, newLine: 5 },
            ],
          },
        ],
      } as const
      const peek = Locator.attr('data-files-peek')
      const s = yield* HtmlScene.make(FilesNoDeps, {})
      s.resolve(StartFiles, FilesMessage.Started({ thread: 't1', file: 'src/index.ts', line: 0, diff: false, view: 'source', changesAs: 'list' }))
        .resolve(LoadDrafts, FilesMessage.DraftsUnavailable())
        .resolve(LoadChanges, FilesMessage.LoadedChanges({ files: [change], note: '' }))
        .resolve(ListFolder, FilesMessage.Listed({ path: '', entries: root, truncated: false }))
        .resolve(ListFolder, FilesMessage.Listed({ path: 'src', entries: src, truncated: false }))
        .resolve(OpenFile, FilesMessage.Opened({ path: 'src/index.ts', text, bytes: text.length }))
        .resolve(HighlightFile, FilesMessage.Highlighted({ path: 'src/index.ts', text, lines: null }))
        .expect(Locator.attr('data-files-change-marker'))
        .toHaveCount(2)
        .expect(Locator.inside(Locator.attr('data-files-line', '2'), Locator.attr('data-files-change-marker', '0')))
        .toHaveAttribute('data-files-change-kind', 'modified')
        .expect(Locator.inside(Locator.attr('data-files-line', '5'), Locator.attr('data-files-change-marker', '1')))
        .toHaveAttribute('data-files-change-kind', 'added')
        .expect(peek)
        .toBeAbsent()
        .click(Locator.attr('data-files-change-marker', '0'))
        .resolve(HtmlCommand.Focus, { found: true })
        .expect(peek)
        .toHaveAttribute('aria-label', 'Change 1 of 2')
        .expect(Locator.inside(peek, Locator.attr('data-files-peek-removed', '2')))
        .toHaveText(/b/u)
        .expect(Locator.inside(peek, Locator.attr('data-files-peek-added', '2')))
        .toHaveText(/B/u)
        .expect(Locator.text('Revert'))
        .toBeAbsent()
        .click(Locator.attr('data-files-action', 'peek-next'))
        .resolve(HtmlCommand.Focus, { found: true })
        .resolve(HtmlCommand.ScrollIntoView, { found: true })
        .expect(peek)
        .toHaveAttribute('data-files-peek', '1')
        .expect(Locator.inside(peek, Locator.attr('data-files-peek-added', '5')))
        .toHaveText(/E/u)
        .keydown(peek, 'Escape')
        .expectDefaultPrevented()
        .resolve(HtmlCommand.Focus, { found: true })
        .expect(peek)
        .toBeAbsent()
        .click(Locator.attr('data-files-change-marker', '1'))
        .resolve(HtmlCommand.Focus, { found: true })
        .click(Locator.attr('data-files-action', 'peek-diff'))
        .expectHas(filesUrl.save({ diff: '1', line: '5' }))
        .resolve(filesUrl.writing, undefined)
        .resolve(HtmlCommand.ScrollIntoView, { found: true })
        .expect(Locator.attr('data-files-viewer', 'src/index.ts'))
        .toHaveAttribute('data-files-diff', 'true')
        .expect(Locator.attr('data-files-viewer', 'src/index.ts'))
        .toHaveAttribute('data-files-selected-line', '5')
        .expect(peek)
        .toBeAbsent()
    }),
  )

  // VS Code's Seti / Material icon themes and git decorations: a glyph and colour per kind of file, folders tinted by what
  // they hold, a changed file's letter and name in its status colour (M amber, A green, D red), a deleted name struck.
  it.effect('draws each file and folder with its type’s icon and colour, and colours the status letters and names', () =>
    Effect.gen(function* () {
      const entries = [
        { name: 'node_modules', kind: 'directory', ignored: true },
        { name: 'src', kind: 'directory', ignored: false },
        { name: 'misc', kind: 'directory', ignored: false },
        { name: 'README.md', kind: 'file', ignored: false },
        { name: 'package.json', kind: 'file', ignored: false },
        { name: 'pnpm-lock.yaml', kind: 'file', ignored: false },
        { name: 'retry.test.ts', kind: 'file', ignored: false },
        { name: 'retry.ts', kind: 'file', ignored: false },
        { name: 'logo.png', kind: 'file', ignored: false },
        { name: 'tsconfig.json', kind: 'file', ignored: false },
        { name: 'notes.bin', kind: 'file', ignored: false },
      ] as const
      const change = (path: string, status: 'added' | 'modified' | 'deleted') => ({ path, status, additions: 1, deletions: 1, binary: false, hunks: [] })
      const s = yield* HtmlScene.make(FilesNoDeps, {})
      s.resolve(StartFiles, FilesMessage.Started({ thread: 't1', file: '', line: 0, diff: false, view: 'preview', changesAs: 'list' }))
        .resolve(LoadDrafts, FilesMessage.DraftsUnavailable())
        .resolve(ListFolder, FilesMessage.Listed({ path: '', entries, truncated: false }))
        .resolve(
          LoadChanges,
          FilesMessage.LoadedChanges({ files: [change('retry.ts', 'modified'), change('retry.test.ts', 'added'), change('old.md', 'deleted')], note: '' }),
        )
      const iconOf = (path: string) => Locator.inside(Locator.attr('data-files-file', path), Locator.attr('data-files-icon'))
      for (const [path, kind] of [
        ['README.md', 'readme'],
        ['package.json', 'package'],
        ['pnpm-lock.yaml', 'lock'],
        ['retry.test.ts', 'test'],
        ['retry.ts', 'typescript'],
        ['logo.png', 'image'],
        ['tsconfig.json', 'config'],
        ['notes.bin', 'file'],
      ] as const)
        s.expect(iconOf(path)).toHaveAttribute('data-files-icon', kind)
      const folderIcon = (path: string) => Locator.inside(Locator.attr('data-files-folder', path), Locator.attr('data-files-icon'))
      const has = (className: string) =>
        new RegExp(
          className
            .split(' ')
            .map(name => `(?=.*\\b${name}\\b)`)
            .join(''),
          'u',
        )
      s.expect(iconOf('retry.ts'))
        .toHaveAttribute('class', FileIcons.file({ path: 'retry.ts', ignored: false }).className)
        .expect(folderIcon('src'))
        .toHaveAttribute('class', FileIcons.folder({ path: 'src', open: false, ignored: false }))
        .expect(folderIcon('node_modules'))
        .toHaveAttribute('class', FileIcons.folder({ path: 'node_modules', open: false, ignored: true }))
        .expect(Locator.attr('data-files-status', 'modified'))
        .toHaveAttribute('class', has(FileIcons.status('modified')))
        .expect(Locator.attr('data-files-status', 'added'))
        .toHaveAttribute('class', has(FileIcons.status('added')))
        .expect(Locator.inside(Locator.attr('data-files-file', 'retry.ts'), Locator.text('retry.ts')))
        .toHaveAttribute('class', has(FileIcons.status('modified')))
        .click(Locator.attr('data-files-action', 'changed'))
        .expect(Locator.inside(Locator.attr('data-files-change', 'old.md'), Locator.attr('aria-label', 'deleted')))
        .toHaveAttribute('class', has(FileIcons.status('deleted')))
      // Each kind its own look: sources tinted, a folder whose name says nothing quiet, an ignored one quieter still.
      const looks = [
        FileIcons.folder({ path: 'src', open: false, ignored: false }),
        FileIcons.folder({ path: 'misc', open: false, ignored: false }),
        FileIcons.folder({ path: 'node_modules', open: false, ignored: true }),
        FileIcons.folder({ path: 'src', open: true, ignored: false }),
      ]
      assert.lengthOf(new Set(looks), 4)
      assert.lengthOf(new Set(['a.ts', 'a.js', 'a.json', 'a.md', 'a.png', 'a.sh'].map(path => FileIcons.file({ path, ignored: false }).className)), 6)
      assert.lengthOf(new Set((['added', 'modified', 'deleted', 'renamed'] as const).map(FileIcons.status)), 4)
    }),
  )

  it.effect('opened by Go to file (⌘P anywhere on the page), the caret is in the Go to file box', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(FilesNoDeps, {})
      s.resolve(StartFiles, FilesMessage.Started({ thread: 't1', file: '', line: 0, diff: false, view: 'preview', changesAs: 'list', goto: true }))
        .resolve(LoadDrafts, FilesMessage.DraftsUnavailable())
        .resolve(ListFolder, FilesMessage.Listed({ path: '', entries: root, truncated: false }))
        .resolve(LoadChanges, FilesMessage.LoadedChanges({ files: [], note: '' }))
        // The caret goes to the box and its words are selected, as the panel's own ⌘P does.
        .resolve(HtmlCommand.Focus, { found: true })
        .resolve(HtmlCommand.Select, { found: true })
        .expect(Locator.attr('data-files-query'))
        .toExist()
    }),
  )

  it.effect('without the reviews plugin it draws no change marks and keeps working', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(FilesNoDeps, {})
      s.resolve(StartFiles, FilesMessage.Started({ thread: 't1', file: '', line: 0, diff: false, view: 'preview', changesAs: 'list' }))
        .resolve(LoadDrafts, FilesMessage.DraftsUnavailable())
        .resolve(ListFolder, FilesMessage.Listed({ path: '', entries: root, truncated: false }))
        .resolve(LoadChanges, FilesMessage.ChangesFailed({ message: 'reviews.threadDiff: no such operation' }))
        .expect(Locator.attr('data-files-action', 'changed'))
        .toBeAbsent()
        .expect(Locator.attr('data-files-file', 'notes.yaml'))
        .toExist()
    }),
  )

  // VS Code's breadcrumbs and GitHub's path: each folder of the open file is a button that shows it in the tree.
  it.effect('names the open file by its path, one button per folder that reveals the folder in the tree', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(FilesNoDeps, {})
      s.resolve(StartFiles, FilesMessage.Started({ thread: 't1', file: 'src/index.ts', line: 0, diff: false, view: 'preview', changesAs: 'list' }))
        .resolve(LoadDrafts, FilesMessage.DraftsUnavailable())
        .resolve(LoadChanges, unchanged)
        .resolve(ListFolder, FilesMessage.Listed({ path: '', entries: root, truncated: false }))
        .resolve(ListFolder, FilesMessage.Listed({ path: 'src', entries: src, truncated: false }))
        .resolve(OpenFile, FilesMessage.Opened({ path: 'src/index.ts', text: 'a\n', bytes: 2 }))
        .resolve(HighlightFile, FilesMessage.Highlighted({ path: 'src/index.ts', text: 'a\n', lines: null }))
        .expect(Locator.attr('data-files-crumb-file'))
        .toHaveText('index.ts')
        .click(Locator.attr('data-files-folder', 'src'))
        .expect(Locator.attr('data-files-node', 'src'))
        .toHaveAttribute('aria-expanded', 'false')
        .click(Locator.attr('data-files-crumb', 'src'))
        .resolve(HtmlCommand.Focus, { found: true })
        .expect(Locator.attr('data-files-node', 'src'))
        .toHaveAttribute('aria-expanded', 'true')
        .expect(Locator.attr('data-files-folder', 'src'))
        .toHaveAttribute('tabindex', '0')
        .expect(Locator.attr('data-files-panel', 't1'))
        .toHaveAttribute('data-files-pane', 'tree')
    }),
  )

  it.effect('opens the selected file or folder in this panel only and reports a refused open', () =>
    Effect.gen(function* () {
      const listed = FilesMessage.EditorsListed({
        listing: {
          preferred: 'zed',
          editors: [
            { id: 'vscode', label: 'VS Code' },
            { id: 'zed', label: 'Zed' },
            { id: 'file-manager', label: 'Finder' },
          ],
        },
      })
      const panel = (localPanel: string) =>
        Effect.map(HtmlScene.make(FilesNoDeps, {}), scene =>
          scene
            .resolve(
              StartFiles,
              FilesMessage.Started({ localPanel, thread: 't1', file: 'notes.yaml', line: 0, diff: false, view: 'preview', changesAs: 'list' }),
            )
            .resolve(ListEditors, listed)
            .resolve(ListFolder, FilesMessage.Listed({ path: '', entries: root, truncated: false }))
            .resolve(LoadChanges, unchanged)
            .resolve(LoadDrafts, FilesMessage.DraftsUnavailable())
            .resolve(OpenFile, FilesMessage.Opened({ path: 'notes.yaml', text: 'Hi', bytes: 2 }))
            .resolve(HighlightFile, FilesMessage.Highlighted({ path: 'notes.yaml', text: 'Hi', lines: null })),
        )
      const first = yield* panel('one')
      const second = yield* panel('two')
      first
        .click(Locator.attr('data-files-action', 'open-in'))
        .expectExact(OpenEditor.make({ thread: 't1', path: 'notes.yaml', editor: 'zed' }))
        .resolve(OpenEditor, FilesMessage.EditorResult({ error: 'Try another app' }))
        .expect(Locator.attr('role', 'alert'))
        .toHaveText(/Try another app/u)
        .click(Locator.attr('id', 'files-open-one-row-src'))
        .resolve(ListEditors, listed)
        .expect(Locator.attr('id', 'files-open-one-row-src'))
        .toHaveAttribute('aria-expanded', 'true')
      second.expect(Locator.attr('id', 'files-open-two-row-src')).toHaveAttribute('aria-expanded', 'false')
      first
        .childEmit(Menu, 'files-open', MenuEvents.Picked({ value: 'file-manager' }))
        .expectExact(OpenEditor.make({ thread: 't1', path: 'src', editor: 'file-manager' }))
        .resolve(OpenEditor, FilesMessage.EditorResult({ error: '' }))
        .resolve(ListEditors, listed)
      const remote = yield* opened()
      remote.expect(Locator.attr('aria-label', 'Open src in…')).toBeAbsent()
    }),
  )

  // Writing-plugins rule 7: two panels of the kind keep their own tree, file and line.
  it.effect('two panels keep their own state: opening a file in one leaves the other’s tree and file alone', () =>
    Effect.gen(function* () {
      const first = yield* opened('t1')
      const second = yield* opened('t1')
      first
        .click(Locator.attr('data-files-file', 'notes.yaml'))
        .resolve(filesUrl.writing, undefined)
        .resolve(OpenFile, FilesMessage.Opened({ path: 'notes.yaml', text: 'Hello\n', bytes: 8 }))
        .resolve(HighlightFile, FilesMessage.Highlighted({ path: 'notes.yaml', text: 'Hello\n', lines: null }))
        .click(Locator.attr('data-files-folder', 'src'))
        .resolve(ListFolder, FilesMessage.Listed({ path: 'src', entries: src, truncated: false }))
      first.expect(Locator.attr('data-files-viewer', 'notes.yaml')).toExist()
      first.expect(Locator.attr('data-files-file', 'src/index.ts')).toExist()
      second.expect(Locator.attr('data-files-viewer')).toBeAbsent()
      second.expect(Locator.attr('data-files-file', 'src/index.ts')).toBeAbsent()
      second.expect(Locator.attr('data-files-node', 'src')).toHaveAttribute('aria-expanded', 'false')
    }),
  )

  // GitHub's review comments and Cursor's Add to chat: select a line or a shift-click range, comment, collect the comments
  // as drafts on the panel's thread (the annotations), then send them as one message to this, another or a new thread.
  it.effect('comments on a line range, keeps the comments as drafts and sends them together to a thread the person picks', () =>
    Effect.gen(function* () {
      const text = 'const a = 1\nconst b = 2\nconst c = 3\n'
      const draft = { id: 'd1', path: 'src/index.ts', startLine: 2, endLine: 3, side: 'new' as const, comment: 'Merge these' }
      const s = yield* HtmlScene.make(FilesNoDeps, {})
      s.resolve(StartFiles, FilesMessage.Started({ thread: 't1', file: 'src/index.ts', line: 0, diff: false, view: 'preview', changesAs: 'list' }))
        .resolve(LoadChanges, unchanged)
        .resolve(LoadDrafts, FilesMessage.LoadedDrafts({ drafts: [] }))
        .resolve(ListFolder, FilesMessage.Listed({ path: '', entries: root, truncated: false }))
        .resolve(ListFolder, FilesMessage.Listed({ path: 'src', entries: src, truncated: false }))
        .resolve(OpenFile, FilesMessage.Opened({ path: 'src/index.ts', text, bytes: text.length }))
        .resolve(HighlightFile, FilesMessage.Highlighted({ path: 'src/index.ts', text, lines: null }))
        .expect(Locator.attr('data-files-action', 'comment'))
        .toBeAbsent()
        .click(Locator.attr('aria-label', 'Line 2'))
        .resolve(filesUrl.writing, undefined)
        .fire(Locator.attr('aria-label', 'Line 3'), 'click', { button: 0, shift: true, ctrl: false, alt: false, meta: false })
        .expect(Locator.attr('aria-label', 'Line 3'))
        .toHaveAttribute('aria-pressed', 'true')
        .expect(Locator.attr('data-files-action', 'comment'))
        .toHaveText('Comment on lines 2–3')
        .click(Locator.attr('data-files-action', 'comment'))
        .resolve(HtmlCommand.Focus, { found: true })
        .type(Locator.attr('data-files-comment', ''), 'Merge these')
        .keydown(Locator.attr('data-files-comment', ''), 'Enter', { meta: true })
        .expectHas(
          WriteComments.make({
            thread: 't1',
            write: { _tag: 'Add', path: 'src/index.ts', startLine: 2, endLine: 3, text: 'const b = 2\nconst c = 3', comment: 'Merge these' },
          }),
        )
        .resolve(WriteComments, FilesMessage.LoadedDrafts({ drafts: [draft] }))
        .expectHas(LoadThreads.make())
        .resolve(
          LoadThreads,
          FilesMessage.LoadedThreads({
            threads: [
              { id: 't1', title: 'Here' },
              { id: 't2', title: 'Fixes' },
            ],
          }),
        )
        .expect(Locator.attr('data-files-comment-box'))
        .toBeAbsent()
        .expect(Locator.attr('data-files-draft', 'd1'))
        .toHaveText(/Lines 2–3.*Merge these/u)
        .expect(Locator.attr('data-files-comments', '1'))
        .toHaveText(/1 comment/u)
        .expect(Locator.attr('data-files-action', 'comments-send'))
        .toHaveText('Send 1')
        .childEmit(SelectField, 'send-to', SelectFieldEvents.Changed({ value: 't2' }))
        .expect(Locator.attr('data-files-send-to', 't2'))
        .toExist()
        .click(Locator.attr('data-files-action', 'comments-send'))
        .expectHas(WriteComments.make({ thread: 't1', write: { _tag: 'Send', to: 't2' } }))
        .resolve(WriteComments, FilesMessage.SentComments({ threadId: 't2' }))
        .expect(Locator.attr('data-files-comments'))
        .toBeAbsent()
        .expect(Locator.text('Comments sent to Fixes'))
        .toExist()
    }),
  )

  it.effect('comments on an added line of the change drawn inline, as on a plain file', () =>
    Effect.gen(function* () {
      const text = 'a\nB2\nc\n'
      const change = {
        path: 'src/index.ts',
        status: 'modified',
        additions: 1,
        deletions: 1,
        binary: false,
        hunks: [
          {
            newStart: 1,
            newLines: 3,
            lines: [
              { kind: 'context', text: 'a', oldLine: 1, newLine: 1 },
              { kind: 'delete', text: 'b', oldLine: 2, newLine: null },
              { kind: 'add', text: 'B2', oldLine: null, newLine: 2 },
              { kind: 'context', text: 'c', oldLine: 3, newLine: 3 },
            ],
          },
        ],
      } as const
      const s = yield* HtmlScene.make(FilesNoDeps, {})
      s.resolve(StartFiles, FilesMessage.Started({ thread: 't1', file: 'src/index.ts', line: 0, diff: true, view: 'preview', changesAs: 'list' }))
        .resolve(LoadChanges, FilesMessage.LoadedChanges({ files: [change], note: '' }))
        .resolve(LoadDrafts, FilesMessage.LoadedDrafts({ drafts: [] }))
        .resolve(ListFolder, FilesMessage.Listed({ path: '', entries: root, truncated: false }))
        .resolve(ListFolder, FilesMessage.Listed({ path: 'src', entries: src, truncated: false }))
        .resolve(OpenFile, FilesMessage.Opened({ path: 'src/index.ts', text, bytes: text.length }))
        .resolve(HighlightFile, FilesMessage.Highlighted({ path: 'src/index.ts', text, lines: null }))
        .expect(Locator.attr('data-files-diff', 'true'))
        .toExist()
        .click(Locator.attr('aria-label', 'Line 2'))
        .resolve(filesUrl.writing, undefined)
        .click(Locator.attr('data-files-action', 'comment'))
        .resolve(HtmlCommand.Focus, { found: true })
        .type(Locator.attr('data-files-comment', ''), 'Why B2?')
        .click(Locator.attr('data-files-action', 'comment-add'))
        .expectHas(WriteComments.make({ thread: 't1', write: { _tag: 'Add', path: 'src/index.ts', startLine: 2, endLine: 2, text: 'B2', comment: 'Why B2?' } }))
        .resolve(
          WriteComments,
          FilesMessage.LoadedDrafts({ drafts: [{ id: 'd1', path: 'src/index.ts', startLine: 2, endLine: 2, side: 'new', comment: 'Why B2?' }] }),
        )
        .resolve(LoadThreads, FilesMessage.LoadedThreads({ threads: [] }))
        .expect(Locator.attr('data-files-draft', 'd1'))
        .toHaveText(/Line 2.*Why B2\?/u)
        .click(Locator.attr('data-files-action', 'comments-discard'))
        .expectHas(WriteComments.make({ thread: 't1', write: { _tag: 'RemoveAll' } }))
        .resolve(WriteComments, FilesMessage.LoadedDrafts({ drafts: [] }))
        .expect(Locator.attr('data-files-comments'))
        .toBeAbsent()
    }),
  )

  it.effect('offers no Comment when the annotations are not installed', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(FilesNoDeps, {})
      s.resolve(StartFiles, FilesMessage.Started({ thread: 't1', file: 'src/index.ts', line: 2, diff: false, view: 'source', changesAs: 'list' }))
        .resolve(LoadDrafts, FilesMessage.DraftsUnavailable())
        .resolve(LoadChanges, unchanged)
        .resolve(ListFolder, FilesMessage.Listed({ path: '', entries: root, truncated: false }))
        .resolve(ListFolder, FilesMessage.Listed({ path: 'src', entries: src, truncated: false }))
        .resolve(OpenFile, FilesMessage.Opened({ path: 'src/index.ts', text: 'a\nb\n', bytes: 4 }))
        .resolve(HighlightFile, FilesMessage.Highlighted({ path: 'src/index.ts', text: 'a\nb\n', lines: null }))
        .resolve(HtmlCommand.ScrollIntoView, { found: true })
        .expect(Locator.attr('data-files-line', '2'))
        .toExist()
        .expect(Locator.attr('data-files-action', 'comment'))
        .toBeAbsent()
    }),
  )

  // Multiplayer M14 (D53): who comments is read from `threads.access`. A commenter comments; a viewer has no Comment.
  it.effect('a viewer offers no Comment: its rights name no comment', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(FilesNoDeps, {})
      s.resolve(StartFiles, FilesMessage.Started({ thread: 't1', file: 'src/index.ts', line: 2, diff: false, view: 'source', changesAs: 'list' }))
        .resolve(LoadDrafts, FilesMessage.LoadedDrafts({ drafts: [], rights: ['read'] }))
        .resolve(LoadChanges, unchanged)
        .resolve(ListFolder, FilesMessage.Listed({ path: '', entries: root, truncated: false }))
        .resolve(ListFolder, FilesMessage.Listed({ path: 'src', entries: src, truncated: false }))
        .resolve(OpenFile, FilesMessage.Opened({ path: 'src/index.ts', text: 'a\nb\n', bytes: 4 }))
        .resolve(HighlightFile, FilesMessage.Highlighted({ path: 'src/index.ts', text: 'a\nb\n', lines: null }))
        .resolve(HtmlCommand.ScrollIntoView, { found: true })
        .expect(Locator.attr('data-files-line', '2'))
        .toExist()
        .expect(Locator.attr('data-files-action', 'comment'))
        .toBeAbsent()
    }),
  )

  it.effect('a commenter comments, and its comments wait without a Send to the agent it may not queue', () =>
    Effect.gen(function* () {
      const draft = { id: 'd1', path: 'src/index.ts', startLine: 2, endLine: 2, side: 'new' as const, comment: 'Why b?' }
      const s = yield* HtmlScene.make(FilesNoDeps, {})
      s.resolve(StartFiles, FilesMessage.Started({ thread: 't1', file: 'src/index.ts', line: 2, diff: false, view: 'source', changesAs: 'list' }))
        .resolve(LoadDrafts, FilesMessage.LoadedDrafts({ drafts: [], rights: ['read', 'comment'] }))
        .resolve(LoadChanges, unchanged)
        .resolve(ListFolder, FilesMessage.Listed({ path: '', entries: root, truncated: false }))
        .resolve(ListFolder, FilesMessage.Listed({ path: 'src', entries: src, truncated: false }))
        .resolve(OpenFile, FilesMessage.Opened({ path: 'src/index.ts', text: 'a\nb\n', bytes: 4 }))
        .resolve(HighlightFile, FilesMessage.Highlighted({ path: 'src/index.ts', text: 'a\nb\n', lines: null }))
        .resolve(HtmlCommand.ScrollIntoView, { found: true })
        .expect(Locator.attr('data-files-action', 'comment'))
        .toHaveText('Comment on line 2')
        .click(Locator.attr('data-files-action', 'comment'))
        .resolve(HtmlCommand.Focus, { found: true })
        .type(Locator.attr('data-files-comment', ''), 'Why b?')
        .click(Locator.attr('data-files-action', 'comment-add'))
        .expectHas(WriteComments.make({ thread: 't1', write: { _tag: 'Add', path: 'src/index.ts', startLine: 2, endLine: 2, text: 'b', comment: 'Why b?' } }))
        .resolve(WriteComments, FilesMessage.LoadedDrafts({ drafts: [draft] }))
        .expect(Locator.attr('data-files-draft', 'd1'))
        .toHaveText(/Line 2.*Why b\?/u)
        .expect(Locator.attr('data-files-comments', '1'))
        .toHaveText(/1 comment/u)
        .expect(Locator.attr('data-files-action', 'comments-send'))
        .toBeAbsent()
        .expect(Locator.attr('data-files-comments-held'))
        .toHaveText(/cannot send to the agent/u)
        .expect(Locator.attr('data-files-action', 'comments-discard'))
        .toExist()
    }),
  )

  // Multiplayer M15: with the comments plugin, a commenter's comments go to the people sharing the thread, never the agent.
  it.effect('a commenter sends its comments to people, as discussions on their lines', () =>
    Effect.gen(function* () {
      const draft = { id: 'd1', path: 'src/index.ts', startLine: 2, endLine: 2, side: 'new' as const, comment: 'Why b?' }
      const s = yield* HtmlScene.make(FilesNoDeps, {})
      s.resolve(StartFiles, FilesMessage.Started({ thread: 't1', file: 'src/index.ts', line: 2, diff: false, view: 'source', changesAs: 'list' }))
        .resolve(LoadDrafts, FilesMessage.LoadedDrafts({ drafts: [draft], rights: ['read', 'comment'], canDiscuss: true }))
        .resolve(LoadChanges, unchanged)
        .resolve(ListFolder, FilesMessage.Listed({ path: '', entries: root, truncated: false }))
        .resolve(ListFolder, FilesMessage.Listed({ path: 'src', entries: src, truncated: false }))
        .resolve(OpenFile, FilesMessage.Opened({ path: 'src/index.ts', text: 'a\nb\n', bytes: 4 }))
        .resolve(HighlightFile, FilesMessage.Highlighted({ path: 'src/index.ts', text: 'a\nb\n', lines: null }))
        .resolve(HtmlCommand.ScrollIntoView, { found: true })
        .expect(Locator.attr('data-files-comments', '1'))
        .toHaveText(/1 comment/u)
        .expect(Locator.attr('data-files-action', 'comments-send'))
        .toBeAbsent()
        .expect(Locator.attr('data-files-comments-held'))
        .toBeAbsent()
        .expect(Locator.attr('data-files-action', 'comments-discuss'))
        .toHaveText('Send to people')
        .click(Locator.attr('data-files-action', 'comments-discuss'))
        .expectHas(WriteComments.make({ thread: 't1', write: { _tag: 'Discuss' } }))
        .resolve(WriteComments, FilesMessage.DiscussedComments({ drafts: [], posted: 1 }))
        .expect(Locator.attr('data-files-comments'))
        .toBeAbsent()
        .expect(Locator.text('Comments sent to people'))
        .toExist()
    }),
  )

  it.effect('opens the file its opener named with its folders revealed, and scrolls to the line', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(FilesNoDeps, {})
      s.resolve(StartFiles, FilesMessage.Started({ thread: 't1', file: 'src/index.ts', line: 2, diff: false, view: 'preview', changesAs: 'list' }))
        .resolve(LoadDrafts, FilesMessage.DraftsUnavailable())
        .resolve(LoadChanges, unchanged)
        .expectHas(OpenFile)
        .resolve(ListFolder, FilesMessage.Listed({ path: '', entries: root, truncated: false }))
        .resolve(ListFolder, FilesMessage.Listed({ path: 'src', entries: src, truncated: false }))
        .resolve(OpenFile, FilesMessage.Opened({ path: 'src/index.ts', text: 'a\nb\nc\n', bytes: 6 }))
        .resolve(HighlightFile, FilesMessage.Highlighted({ path: 'src/index.ts', text: 'a\nb\nc\n', lines: null }))
        .resolve(HtmlCommand.ScrollIntoView, { found: true })
        .expect(Locator.attr('data-files-node', 'src'))
        .toHaveAttribute('aria-expanded', 'true')
        .expect(Locator.attr('data-files-viewer', 'src/index.ts'))
        .toHaveAttribute('data-files-selected-line', '2')
    }),
  )

  // VS Code reloads an open file an agent or a build changed under it, keeps the reader's place, and refreshes the tree;
  // a file being edited keeps the person's draft (Save then offers Reload or Overwrite).
  it.effect('follows the open file and the open folders on disk, reloading in place and never over a draft', () =>
    Effect.gen(function* () {
      const key = (name: string, path: string) => Subscription.keyOf(name, name === 'folder' ? ['t1', path] : ['t1', path, false])
      const file = 'src/index.ts'
      const s = yield* HtmlScene.make(FilesNoDeps, {})
      s.resolve(StartFiles, FilesMessage.Started({ thread: 't1', file, line: 2, diff: false, view: 'preview', changesAs: 'list' }))
        .resolve(LoadDrafts, FilesMessage.DraftsUnavailable())
        .resolve(LoadChanges, unchanged)
        .expectHas(OpenFile)
        .resolve(ListFolder, FilesMessage.Listed({ path: '', entries: root, truncated: false }))
        .resolve(ListFolder, FilesMessage.Listed({ path: 'src', entries: src, truncated: false }))
      assert.notInclude([...s.subscriptions], key('file', file), 'a file still opening is not followed')
      s.resolve(OpenFile, FilesMessage.Opened({ path: file, text: 'a\nb\nc\n', bytes: 6 }))
        .resolve(HighlightFile, FilesMessage.Highlighted({ path: file, text: 'a\nb\nc\n', lines: null }))
        .resolve(HtmlCommand.ScrollIntoView, { found: true })
      assert.includeMembers([...s.subscriptions], [key('file', file), key('changes', file), key('folder', ''), key('folder', 'src')])
      s.subscription(key('changes', file), unchanged)
        .subscription(key('file', file), FilesMessage.Opened({ path: file, text: 'a\nB\nc\n', bytes: 6, again: true }))
        .resolve(HighlightFile, FilesMessage.Highlighted({ path: file, text: 'a\nB\nc\n', lines: null }))
        // No scroll to the line: the reader keeps their place.
        .expectNone()
        .expect(Locator.attr('data-files-line', '2'))
        .toHaveText(/B/u)
        .subscription(
          key('folder', 'src'),
          FilesMessage.Listed({ path: 'src', entries: [...src, { name: 'new.ts', kind: 'file', ignored: false }], truncated: false }),
        )
        .expect(Locator.attr('data-files-file', 'src/new.ts'))
        .toExist()
        .click(Locator.attr('data-files-action', 'edit'))
        .resolve(HtmlCommand.Focus, { found: true })
        .expectNone()
      assert.notInclude([...s.subscriptions], key('file', file), 'a draft is never read over')
      assert.include([...s.subscriptions], key('folder', 'src'))
    }),
  )

  // GitHub's code view editor: Edit keeps the same view, the text box lies over the drawn lines (numbers and colours
  // stay), Esc leaves an unchanged edit; ⌘S saves, and an agent's write since offers Reload or Overwrite.
  it.effect('edits in place over the drawn lines, saves with ⌘S, and offers Reload or Overwrite when an agent changed the file since', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      const editor = Locator.attr('data-files-editor', 'notes.yaml')
      s.click(Locator.attr('data-files-file', 'notes.yaml'))
        .resolve(filesUrl.writing, undefined)
        .resolve(OpenFile, FilesMessage.Opened({ path: 'notes.yaml', text: 'Hello\n', bytes: 8 }))
        .resolve(HighlightFile, FilesMessage.Highlighted({ path: 'notes.yaml', text: 'Hello\n', lines: null }))
        .click(Locator.attr('data-files-action', 'edit'))
        .resolve(HtmlCommand.Focus, { found: true })
        .expect(Locator.inside(Locator.attr('data-files-viewer', 'notes.yaml'), editor))
        .toExist()
        .expect(Locator.attr('data-files-line', '1'))
        .toHaveText(/Hello/u)
        .keydown(editor, 'Escape')
        .expect(editor)
        .toBeAbsent()
        .click(Locator.attr('data-files-action', 'edit'))
        .resolve(HtmlCommand.Focus, { found: true })
        .expect(Locator.attr('data-files-action', 'save'))
        .toBeDisabled()
        .type(editor, 'Hello, world\n')
        .resolve(HighlightFile, FilesMessage.Highlighted({ path: 'notes.yaml', text: 'Hello, world\n', lines: null }))
        .expect(Locator.attr('data-files-state'))
        .toHaveText('Unsaved')
        .expect(Locator.attr('data-files-line', '1'))
        .toHaveText(/Hello, world/u)
        .keydown(Locator.attr('data-files-editor', 'notes.yaml'), 's', { meta: true })
        .expectExact(SaveFile.make({ thread: 't1', path: 'notes.yaml', text: 'Hello, world\n', overwrite: false }))
        .resolve(SaveFile, FilesMessage.SaveConflict())
        .expect(Locator.attr('data-files-conflict'))
        .toExist()
        .click(Locator.attr('data-files-action', 'overwrite'))
        .expectExact(SaveFile.make({ thread: 't1', path: 'notes.yaml', text: 'Hello, world\n', overwrite: true }))
        .resolve(SaveFile, FilesMessage.Saved({ path: 'notes.yaml', text: 'Hello, world\n' }))
        .resolve(LoadChanges, unchanged)
        .resolve(HighlightFile, FilesMessage.Highlighted({ path: 'notes.yaml', text: 'Hello, world\n', lines: null }))
        .expect(Locator.attr('data-files-viewer', 'notes.yaml'))
        .toHaveText(/Hello, world/u)
        .expect(Locator.attr('data-files-state'))
        .toHaveText('Saved')
    }),
  )

  // VS Code's explorer keys: one tab stop, ↑↓ walk the visible rows, → opens a folder then enters it, ← closes it then
  // climbs to its parent, Home and End jump to the ends; Enter and Space stay the row button's own press.
  it.effect('walks the tree with the explorer keys, one tab stop that follows the cursor', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      const tree = Locator.attr('data-files-tree')
      s.expect(Locator.attr('data-files-folder', 'src'))
        .toHaveAttribute('tabindex', '0')
        .expect(Locator.attr('data-files-folder', 'dist'))
        .toHaveAttribute('tabindex', '-1')
        .keydown(tree, 'ArrowDown')
        .resolve(HtmlCommand.Focus, { found: true })
        .expect(Locator.attr('data-files-folder', 'dist'))
        .toHaveAttribute('tabindex', '0')
        .keydown(tree, 'End')
        .resolve(HtmlCommand.Focus, { found: true })
        .expect(Locator.attr('data-files-file', 'notes.yaml'))
        .toHaveAttribute('tabindex', '0')
        .keydown(tree, 'Home')
        .resolve(HtmlCommand.Focus, { found: true })
        .keydown(tree, 'ArrowRight')
        .expectExact(ListFolder.make({ thread: 't1', path: 'src' }))
        .resolve(ListFolder, FilesMessage.Listed({ path: 'src', entries: src, truncated: false }))
        .expect(Locator.attr('data-files-node', 'src'))
        .toHaveAttribute('aria-expanded', 'true')
        .keydown(tree, 'ArrowRight')
        .resolve(HtmlCommand.Focus, { found: true })
        .expect(Locator.attr('data-files-file', 'src/index.ts'))
        .toHaveAttribute('tabindex', '0')
        .keydown(tree, 'ArrowLeft')
        .resolve(HtmlCommand.Focus, { found: true })
        .expect(Locator.attr('data-files-folder', 'src'))
        .toHaveAttribute('tabindex', '0')
        .keydown(tree, 'ArrowLeft')
        .expect(Locator.attr('data-files-node', 'src'))
        .toHaveAttribute('aria-expanded', 'false')
        .keydown(tree, 'ArrowUp')
        .expect(Locator.attr('data-files-folder', 'src'))
        .toHaveAttribute('tabindex', '0')
        .expectNone()
    }),
  )

  // GitHub's README view: Preview by default, Source one press away (and for a line, find or the change inline); the
  // shared Markdown renderer draws tables and fenced blocks; a relative link opens its file in this panel.
  it.effect('draws a Markdown file as a document, with Preview and Source, and opens its relative links here', () =>
    Effect.gen(function* () {
      const readme = '# Demo\n\nRead [the notes](docs/notes.md#L3).\n\n| a | b |\n| --- | --- |\n| 1 | 2 |\n\n```ts\nconst a = 1\n```\n'
      const s = yield* opened('t1', project)
      const markdown = Locator.attr('data-files-markdown', 'README.md')
      s.click(Locator.attr('data-files-file', 'README.md'))
        .expectExact(filesUrl.save({ file: 'README.md', line: '', diff: '', view: '' }, 'push'), OpenFile.make({ thread: 't1', path: 'README.md' }))
        .resolve(filesUrl.writing, undefined)
        .resolve(OpenFile, FilesMessage.Opened({ path: 'README.md', text: readme, bytes: readme.length }))
        .resolve(HighlightFile, FilesMessage.Highlighted({ path: 'README.md', text: readme, lines: null }))
        .expect(markdown)
        .toExist()
        .expect(Locator.attr('data-files-viewer'))
        .toBeAbsent()
        .expect(Locator.inside(markdown, Locator.attr('data-markdown-heading', '1')))
        .toHaveText('Demo')
        .expect(Locator.inside(markdown, Locator.tag('table')))
        .toExist()
        .expect(Locator.inside(markdown, Locator.attr('data-language', 'ts')))
        .toHaveText('const a = 1')
        .expectMount(CodeHighlight({ code: 'const a = 1', language: 'ts' }))
        .expect(Locator.attr('data-files-view', 'preview'))
        .toHaveAttribute('aria-pressed', 'true')
        .click(Locator.attr('data-files-view', 'source'))
        .expectExact(filesUrl.save({ view: 'source' }))
        .resolve(filesUrl.writing, undefined)
        .expect(Locator.attr('data-files-viewer', 'README.md'))
        .toExist()
        .expect(Locator.attr('data-files-line', '1'))
        .toHaveText(/# Demo/u)
        .click(Locator.attr('data-files-view', 'preview'))
        .expectExact(filesUrl.save({ view: '', line: '', diff: '' }))
        .resolve(filesUrl.writing, undefined)
        .expectMount(CodeHighlight({ code: 'const a = 1', language: 'ts' }))
        // Find reads lines: ⌘F from the document turns to the source first, as GitHub's find does.
        .keydown(markdown, 'f', { meta: true })
        .expectDefaultPrevented()
        .expectHas(filesUrl.save({ view: 'source' }))
        .resolve(filesUrl.writing, undefined)
        .resolve(HtmlCommand.Focus, { found: true })
        .resolve(HtmlCommand.Select, { found: true })
        .expect(Locator.attr('data-files-find'))
        .toExist()
        .click(Locator.attr('data-files-view', 'preview'))
        .resolve(filesUrl.writing, undefined)
        .expectMount(CodeHighlight({ code: 'const a = 1', language: 'ts' }))
        // A relative link opens its file in this panel, at the line it names (GitHub's `#L3`), in Source.
        .click(Locator.attr('data-files-link', 'docs/notes.md'))
        .expectExact(
          filesUrl.save({ file: 'docs/notes.md', line: '3', diff: '', view: '' }, 'push'),
          OpenFile.make({ thread: 't1', path: 'docs/notes.md' }),
          ListFolder.make({ thread: 't1', path: 'docs' }),
        )
        .resolve(filesUrl.writing, undefined)
        .resolve(ListFolder, FilesMessage.Listed({ path: 'docs', entries: [{ name: 'notes.md', kind: 'file', ignored: false }], truncated: false }))
        .resolve(OpenFile, FilesMessage.Opened({ path: 'docs/notes.md', text: 'a\nb\nc\n', bytes: 6 }))
        .resolve(HighlightFile, FilesMessage.Highlighted({ path: 'docs/notes.md', text: 'a\nb\nc\n', lines: null }))
        .resolve(HtmlCommand.ScrollIntoView, { found: true })
        .expect(Locator.attr('data-files-viewer', 'docs/notes.md'))
        .toHaveAttribute('data-files-selected-line', '3')
      assert.strictEqual(FilesText.resolveLink({ from: 'docs/guide/README.md', target: '../design.md' }), 'docs/design.md')
      assert.strictEqual(FilesText.resolveLink({ from: 'docs/guide/README.md', target: './img/a.png' }), 'docs/guide/img/a.png')
      assert.strictEqual(FilesText.resolveLink({ from: 'docs/guide/README.md', target: '/LICENSE' }), 'LICENSE')
    }),
  )

  // VS Code's NPM Scripts view and WebStorm's package.json: each script a row with Run, which opens a terminal on the
  // thread typing it with the project's package manager; the dependencies as name and version rows.
  it.effect('draws a package.json as its scripts and dependencies; Run opens a terminal that runs the script', () =>
    Effect.gen(function* () {
      const manifest = JSON.stringify({
        name: 'demo',
        version: '1.2.3',
        scripts: { test: 'vitest run', build: 'tsc -b' },
        dependencies: { effect: '4.1.7' },
        devDependencies: { vitest: '5.1.2' },
      })
      const s = yield* opened('t1', project)
      s.click(Locator.attr('data-files-file', 'package.json'))
        .resolve(filesUrl.writing, undefined)
        .resolve(OpenFile, FilesMessage.Opened({ path: 'package.json', text: manifest, bytes: manifest.length }))
        .resolve(HighlightFile, FilesMessage.Highlighted({ path: 'package.json', text: manifest, lines: null }))
        .expect(Locator.attr('data-files-package', 'demo'))
        .toExist()
        .expect(Locator.attr('data-files-package-version'))
        .toHaveText('1.2.3')
        .expect(Locator.attr('data-files-script'))
        .toHaveCount(2)
        .expect(Locator.attr('data-files-script', 'test'))
        .toHaveText(/vitest run/u)
        .expect(Locator.inside(Locator.attr('data-files-dependencies', 'dependencies'), Locator.attr('data-files-dependency', 'effect')))
        .toHaveText(/4\.1\.7/u)
        .expect(Locator.inside(Locator.attr('data-files-dependencies', 'devDependencies'), Locator.attr('data-files-dependency', 'vitest')))
        .toExist()
        .click(Locator.attr('data-files-run', 'test'))
        .emitted(IslandEvents.RunCommand({ command: 'terminal.run', input: { thread: 't1', text: 'pnpm run test', folder: '' } }))
        .click(Locator.attr('data-files-view', 'source'))
        .resolve(filesUrl.writing, undefined)
        .expect(Locator.attr('data-files-line', '1'))
        .toHaveText(/"name":"demo"/u)
      assert.strictEqual(FilesPackage.scriptCommand({ manager: 'npm', script: 'dev server' }), "npm run 'dev server'")
      assert.strictEqual(FilesPackage.manifestOf('{ "name": '), undefined)
    }),
  )

  it.effect('draws a package.json that does not parse as its source, with nothing to run', () =>
    Effect.gen(function* () {
      const s = yield* opened('t1', project)
      s.click(Locator.attr('data-files-file', 'package.json'))
        .resolve(filesUrl.writing, undefined)
        .resolve(OpenFile, FilesMessage.Opened({ path: 'package.json', text: '{ "name": \n', bytes: 11 }))
        .resolve(HighlightFile, FilesMessage.Highlighted({ path: 'package.json', text: '{ "name": \n', lines: null }))
        .expect(Locator.attr('data-files-package'))
        .toBeAbsent()
        .expect(Locator.attr('data-files-viewer', 'package.json'))
        .toExist()
    }),
  )

  it.effect('says which thread to open from when it has none, and reads nothing', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(FilesNoDeps, {})
      s.resolve(StartFiles, FilesMessage.Refused({ hint: 'Open Files from a thread: it shows that thread’s workspace.' }))
        .expect(Locator.text('Open Files from a thread: it shows that thread’s workspace.'))
        .toExist()
        .expectNone()
    }),
  )
})

/**
 * Open any file on the machine (owner, 2026-12-11): the same Go to file box takes an absolute or `~` path, and Browse…
 * lists the server's home folder, its volumes and this device's recent folders; what is outside the thread's workspace
 * opens read-only, and Markdown previews through the renderer the panel already had.
 */
describe('the Files panel anywhere on the machine', () => {
  it.effect('opens a typed absolute path from its box: one row, Enter reads it, Markdown previews, no Edit', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      const query = Locator.attr('data-files-query')
      const note = '/Users/me/notes/checklist.md'
      s.type(query, note)
        .expect(Locator.attr('data-files-any-open', note))
        .toExist()
        .keydown(query, 'Enter')
        .expectExact(filesUrl.save({ file: note, line: '', diff: '', view: '' }, 'push'), OpenPath.make({ thread: 't1', path: note }))
        .resolve(filesUrl.writing, undefined)
        .resolve(
          OpenPath,
          FilesMessage.OpenedAny({
            requested: note,
            path: note,
            home: '/Users/me',
            insideWorkspace: false,
            kind: 'text',
            text: '# Today\n',
            mediaType: null,
            base64: null,
            bytes: 9,
          }),
        )
        .resolve(HighlightFile, FilesMessage.Highlighted({ path: note, text: '# Today\n', lines: null }))
        .expect(Locator.attr('data-files-markdown', note))
        .toExist()
        .expect(Locator.attr('data-files-action', 'edit'))
        .toBeAbsent()
        .expect(Locator.attr('data-files-state'))
        .toHaveText(/read-only/u)
    }),
  )

  it.effect('opens a typed ~ path: the server answers the expanded path and the viewer draws it, never stuck loading', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      const query = Locator.attr('data-files-query')
      const typed = '~/notes/checklist.md'
      const note = '/home/me/notes/checklist.md'
      s.type(query, typed)
        .keydown(query, 'Enter')
        .expectExact(filesUrl.save({ file: typed, line: '', diff: '', view: '' }, 'push'), OpenPath.make({ thread: 't1', path: typed }))
        .resolve(filesUrl.writing, undefined)
        .resolve(
          OpenPath,
          FilesMessage.OpenedAny({
            requested: typed,
            path: note,
            home: '/home/me',
            insideWorkspace: false,
            kind: 'text',
            text: '# Today\n',
            mediaType: null,
            base64: null,
            bytes: 9,
          }),
        )
        // The address bar names the file as the server answered it.
        .resolve(filesUrl.writing, undefined)
        .resolve(HighlightFile, FilesMessage.Highlighted({ path: note, text: '# Today\n', lines: null }))
        .expect(Locator.attr('data-files-markdown', note))
        .toExist()
        // Under the server's home the path reads from `~`, as a shell prompt and Finder's Go to Folder show it.
        .expect(Locator.attr('data-files-crumb', '/home/me'))
        .toHaveText('~')
        .expect(Locator.attr('data-files-crumb', '/'))
        .toBeAbsent()
        .expect(Locator.attr('data-files-crumb', '/home/me/notes'))
        .toHaveText('notes')
    }),
  )

  it.effect('browses from a volume: Browse… lists home and the volumes, a folder opens in the tree, a file opens read-only', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.click(Locator.attr('data-files-action', 'browse'))
        .expectExact(LoadRoots.make())
        .resolve(LoadRoots, FilesMessage.LoadedRoots({ home: '/Users/me', volumes: [{ name: 'Work', path: '/Volumes/Work' }] }))
        .expect(Locator.attr('data-files-root', '/Users/me'))
        .toExist()
        .expect(Locator.attr('data-files-root', '/Volumes/Work'))
        .toExist()
        // The root list replaces the project tree while it is open, as a chooser, never mixed with the project's rows.
        .expect(Locator.attr('data-files-tree'))
        .toBeAbsent()
        .click(Locator.attr('data-files-root', '/Volumes/Work'))
        .expectExact(OpenPath.make({ thread: 't1', path: '/Volumes/Work' }))
        .resolve(
          OpenPath,
          FilesMessage.Browsed({
            path: '/Volumes/Work',
            parent: '/Volumes',
            home: '/Users/me',
            entries: [
              { name: 'specs', path: '/Volumes/Work/specs', kind: 'directory', closed: false },
              { name: 'plan.md', path: '/Volumes/Work/plan.md', kind: 'file', closed: false },
              { name: '.env', path: '/Volumes/Work/.env', kind: 'file', closed: true },
            ],
            truncated: false,
          }),
        )
        .expect(Locator.attr('data-files-tree-browse', '/Volumes/Work'))
        .toExist()
        .expect(Locator.attr('data-files-browse-crumbs'))
        .toExist()
        .expect(Locator.attr('data-files-browse-crumb', '/Volumes/Work'))
        .toExist()
        .expect(Locator.attr('data-files-browse-up', '/Volumes'))
        .toExist()
        .expect(Locator.attr('data-files-browse-entry', '/Volumes/Work/.env'))
        .toBeDisabled()
        .expect(Locator.attr('data-files-browse-entry', '/Volumes/Work/.env'))
        .toHaveAttribute('data-tip', 'Kept closed: may hold secrets')
        .click(Locator.attr('data-files-browse-entry', '/Volumes/Work/plan.md'))
        .expectExact(
          filesUrl.save({ file: '/Volumes/Work/plan.md', line: '', diff: '', view: '' }, 'push'),
          OpenPath.make({ thread: 't1', path: '/Volumes/Work/plan.md' }),
        )
        .resolve(filesUrl.writing, undefined)
        .resolve(
          OpenPath,
          FilesMessage.OpenedAny({
            requested: '/Volumes/Work/plan.md',
            path: '/Volumes/Work/plan.md',
            home: '/Users/me',
            insideWorkspace: false,
            kind: 'text',
            text: '# Plan\n',
            mediaType: null,
            base64: null,
            bytes: 7,
          }),
        )
        .resolve(HighlightFile, FilesMessage.Highlighted({ path: '/Volumes/Work/plan.md', text: '# Plan\n', lines: null }))
        .expect(Locator.attr('data-files-markdown', '/Volumes/Work/plan.md'))
        .toExist()
        .expect(Locator.attr('data-files-action', 'edit'))
        .toBeAbsent()
        // A narrow pane hides the size line, so read-only keeps its own marker there.
        .expect(Locator.attr('data-files-readonly'))
        .toHaveText('Read-only')
    }),
  )

  it.effect('keeps Edit on a file opened by path that lives inside the thread’s workspace', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      const query = Locator.attr('data-files-query')
      s.type(query, '/work/src/index.ts')
        .keydown(query, 'Enter')
        .expectExact(
          filesUrl.save({ file: '/work/src/index.ts', line: '', diff: '', view: '' }, 'push'),
          OpenPath.make({ thread: 't1', path: '/work/src/index.ts' }),
        )
        .resolve(filesUrl.writing, undefined)
        .resolve(
          OpenPath,
          FilesMessage.OpenedAny({
            requested: '/work/src/index.ts',
            path: '/work/src/index.ts',
            home: '/Users/me',
            insideWorkspace: true,
            kind: 'text',
            text: 'a\n',
            mediaType: null,
            base64: null,
            bytes: 2,
          }),
        )
        .resolve(HighlightFile, FilesMessage.Highlighted({ path: '/work/src/index.ts', text: 'a\n', lines: null }))
        .expect(Locator.attr('data-files-action', 'edit'))
        .toExist()
        .expect(Locator.attr('data-files-state'))
        .toHaveText(/^2 B$/u)
    }),
  )
})
