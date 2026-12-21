import { Subscription } from '@effect/ui'
import { HtmlScene } from '@effect/ui/html/testing'
import { Menu, MenuEvents } from '@effect/ui-kit'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { IslandEvents } from '@notrecode/web-plugin'
import { vcsResolveSource } from '@notrecode/workspace/vcs-source-contracts'
import { Effect } from 'effect'
import { CodeView, defaultHighlightMax } from '@notrecode/web-plugin/code-view'
import {
  AddComment,
  CodeViewerNoDeps,
  LoadFile,
  LoadHighlightMax,
  LoadSource,
  Navigate,
  ReadParams,
  Trust,
  ViewerRecovery,
  ViewerMessage,
  viewerUrl,
} from '../src/ui/viewer.ts'

/**
 * The viewer panel's states and keys, driven as data (AGENTS.md rule 12): the params name a source, `vcs.resolveSource`
 * answers its files, `vcs.file` the two sides of the current one, and the code area is a mount whose arguments say what
 * CodeMirror draws. The two-panels-on-one-page check is `viewer-instances.effect.test.ts`.
 */

const source = { _tag: 'ChangeSet', thread: 'th_viewer' } as const
const sourceText = 'changeset:th_viewer'

const resolved: typeof vcsResolveSource.output.Type = {
  root: '/repo',
  vcs: 'jj',
  source,
  base: { changeId: 'kq', commitId: 'base0001', label: 'main', author: '' },
  head: { changeId: 'oz', commitId: 'head0001', label: '@', author: '' },
  files: [
    { path: 'src/server.ts', status: 'modified', additions: 6, deletions: 2, oldPath: null, binary: false },
    { path: 'src/routes/health.ts', status: 'added', additions: 14, deletions: 0, oldPath: null, binary: false },
    { path: 'README.md', status: 'modified', additions: 2, deletions: 0, oldPath: null, binary: false },
  ],
  truncated: false,
  origin: 'local',
  trusted: true,
  pullRequest: null,
}

const texts = (path: string) => ({ path, base: 'const a = 1\n', head: 'const a = 2\n', binary: false, truncated: false })

const codeArgs = (path: string, over: Partial<Parameters<typeof CodeView>[0]> = {}) =>
  CodeView({
    path,
    base: 'const a = 1\n',
    head: 'const a = 2\n',
    layout: 'split',
    side: 'head',
    line: 0,
    reveal: 1,
    chunk: { count: 0, delta: 1 },
    search: 0,
    collapse: true,
    marks: [],
    spot: { side: over.side ?? 'head', line: over.line ?? 0, col: 0 },
    highlightMax: defaultHighlightMax,
    ...over,
  })

/** A panel on the change set, its source read and its first file in tree order (`src/routes/health.ts`) open. */
const opened = (answer: typeof vcsResolveSource.output.Type = resolved) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(CodeViewerNoDeps, {})
    s.resolve(ReadParams, ViewerMessage.Located({ sourceText, path: '', side: 'head', line: 0 }))
      .resolve(viewerUrl.reading, viewerUrl.defaults)
      .resolve(LoadHighlightMax, ViewerMessage.ReadHighlightMax({ max: defaultHighlightMax }))
      .resolve(LoadSource, ViewerMessage.Resolved({ resolved: answer }))
      .emitted(IslandEvents.TitleChanged({ title: 'Changes of th_viewer' }))

    return s
  })

const first = 'src/routes/health.ts'

describe('the viewer panel', () => {
  it.effect('a panel with no source says how to open one', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(CodeViewerNoDeps, {})
      s.resolve(ReadParams, ViewerMessage.Refused({ hint: 'Open a viewer from a thread’s menu.' }))
        .resolve(viewerUrl.reading, viewerUrl.defaults)
        .resolve(LoadHighlightMax, ViewerMessage.ReadHighlightMax({ max: defaultHighlightMax }))
        .expect(Locator.attr('data-code-viewer-empty'))
        .toExist()
    }),
  )

  it.effect('shows the loading state, then a source that does not resolve with its reason', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(CodeViewerNoDeps, {})
      s.resolve(ReadParams, ViewerMessage.Located({ sourceText, path: '', side: 'head', line: 0 }))
        .resolve(viewerUrl.reading, viewerUrl.defaults)
        .resolve(LoadHighlightMax, ViewerMessage.ReadHighlightMax({ max: defaultHighlightMax }))
        .expect(Locator.attr('data-code-viewer-loading'))
        .toExist()
        .resolve(LoadSource, ViewerMessage.Failed({ message: 'No revision named feature-x.', recovery: 'Check the source names a revision.' }))
        .expect(Locator.text('No revision named feature-x.'))
        .toExist()
    }),
  )

  it.effect('names the command that turns the workspace plugin back on when it is off, never a dead end', () =>
    Effect.gen(function* () {
      // A kernel without the workspace plugin: reading a source fails as an unknown operation.
      const kernel = yield* makeKernel([], {})
      const failure = yield* Effect.flip(kernel.invoke(vcsResolveSource, { source: { _tag: 'Revision', revision: 'main' } }))
      assert.isTrue(ViewerRecovery.workspaceOff(failure))
      assert.isFalse(ViewerRecovery.workspaceOff({ _tag: 'VcsRevisionNotFound', message: 'no main' }))
      const s = yield* HtmlScene.make(CodeViewerNoDeps, {})
      s.resolve(ReadParams, ViewerMessage.Located({ sourceText, path: '', side: 'head', line: 0 }))
        .resolve(viewerUrl.reading, viewerUrl.defaults)
        .resolve(LoadHighlightMax, ViewerMessage.ReadHighlightMax({ max: defaultHighlightMax }))
        .resolve(
          LoadSource,
          ViewerMessage.Failed({
            message: 'vcs.resolveSource is not registered in this generation',
            recovery: 'The viewer reads code through the workspace plugin, which is off: notre plugins enable workspace.',
          }),
        )
        .expect(Locator.text('notre plugins enable workspace'))
        .toExist()
    }),
  )

  it.effect('lists the files as a tree, opens the first one and hands both sides to the code mount', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.expect(Locator.attr('data-code-viewer-file'))
        .toHaveCount(3)
        .expect(Locator.attr('data-code-viewer-dir', 'src/routes'))
        .toExist()
        .expect(Locator.attr('data-code-viewer-panel'))
        .toHaveAttribute('data-code-viewer-path', first)
        .expect(Locator.attr('data-code-viewer-file-loading'))
        .toExist()
        .resolve(LoadFile, ViewerMessage.Read({ file: texts(first) }))
        .expectMount(codeArgs(first))
    }),
  )

  it.effect('j and k step through the files the filter keeps, in tree order', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.resolve(LoadFile, ViewerMessage.Read({ file: texts(first) }))
        .expectMount(codeArgs(first))
        .keydown(Locator.attr('data-code-viewer-panel'), 'j')
        .expect(Locator.attr('data-code-viewer-panel'))
        .toHaveAttribute('data-code-viewer-path', 'src/server.ts')
        .resolve(viewerUrl.writing, undefined)
        .resolve(LoadFile, ViewerMessage.Read({ file: texts('src/server.ts') }))
        .expectMount(codeArgs('src/server.ts', { reveal: 3 }))
        .keydown(Locator.attr('data-code-viewer-panel'), 'j')
        .expect(Locator.attr('data-code-viewer-panel'))
        .toHaveAttribute('data-code-viewer-path', 'README.md')
        .resolve(viewerUrl.writing, undefined)
        .resolve(LoadFile, ViewerMessage.Read({ file: texts('README.md') }))
        .expectMount(codeArgs('README.md', { reveal: 5 }))
        .keydown(Locator.attr('data-code-viewer-panel'), 'k')
        .expect(Locator.attr('data-code-viewer-panel'))
        .toHaveAttribute('data-code-viewer-path', 'src/server.ts')
        .resolve(viewerUrl.writing, undefined)
        .resolve(LoadFile, ViewerMessage.Read({ file: texts('src/server.ts') }))
        .expectMount(codeArgs('src/server.ts', { reveal: 7 }))
    }),
  )

  it.effect('a filter token narrows the tree, and the filter menu clears it', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.resolve(LoadFile, ViewerMessage.Read({ file: texts(first) }))
        .expectMount(codeArgs(first))
        .type(Locator.attr('data-code-viewer-filter'), 'status:added')
        .resolve(viewerUrl.writing, undefined)
        .expect(Locator.attr('data-code-viewer-file'))
        .toHaveCount(1)
        .childEmit(Menu, 'code-viewer-filter-menu', MenuEvents.Picked({ value: 'clear' }))
        .resolve(viewerUrl.writing, undefined)
        .expect(Locator.attr('data-code-viewer-file'))
        .toHaveCount(3)
    }),
  )

  it.effect('marks a file viewed with v, and u goes to the next unviewed one', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.resolve(LoadFile, ViewerMessage.Read({ file: texts(first) }))
        .expectMount(codeArgs(first))
        .keydown(Locator.attr('data-code-viewer-panel'), 'v')
        .expect(Locator.attr('data-code-viewer-file', first))
        .toHaveAttribute('data-viewed', 'true')
        .keydown(Locator.attr('data-code-viewer-panel'), 'u')
        .expect(Locator.attr('data-code-viewer-panel'))
        .toHaveAttribute('data-code-viewer-path', 'src/server.ts')
        .resolve(LoadFile, ViewerMessage.Read({ file: texts('src/server.ts') }))
        .resolve(viewerUrl.writing, undefined)
        .expectMount(codeArgs('src/server.ts', { reveal: 3 }))
    }),
  )

  it.effect('gd with one definition goes there and pushes the place; Alt+Left comes back', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.resolve(LoadFile, ViewerMessage.Read({ file: texts(first) }))
        .expectMount(codeArgs(first))
        .mounted(CodeView, { _tag: 'Placed', side: 'head', line: 3, col: 7 })
        .keydown(Locator.attr('data-code-viewer-panel'), 'g')
        .keydown(Locator.attr('data-code-viewer-panel'), 'd')
        .expect(Locator.attr('data-code-viewer-sheet', 'definition'))
        .toExist()
        .resolve(
          Navigate,
          ViewerMessage.Answered({
            kind: 'definition',
            shown: first,
            side: 'head',
            sheet: {
              kind: 'definition',
              loading: false,
              rows: [
                { path: 'src/server.ts', line: 12, col: 3, text: 'src/server.ts:12', depth: 0, external: false, kind: 'definition', matchFrom: 0, matchTo: 0 },
              ],
              markdown: null,
              note: null,
              hint: null,
              error: null,
              partial: false,
              filter: '',
              atDefinition: false,
            },
          }),
        )
        .expect(Locator.attr('data-code-viewer-panel'))
        .toHaveAttribute('data-code-viewer-path', 'src/server.ts')
        .expect(Locator.attr('data-code-viewer-panel'))
        .toHaveAttribute('data-code-viewer-line', '12')
        .expect(Locator.attr('data-code-viewer-panel'))
        .toHaveAttribute('data-code-viewer-back', '1')
        .expect(Locator.attr('data-code-viewer-sheet'))
        .toBeAbsent()
        .resolve(viewerUrl.writing, undefined)
        .resolve(LoadFile, ViewerMessage.Read({ file: texts('src/server.ts') }))
        .expectMount(codeArgs('src/server.ts', { line: 12, reveal: 3, spot: { side: 'head', line: 12, col: 3 } }))
        .keydown(Locator.attr('data-code-viewer-panel'), 'ArrowLeft', { alt: true })
        .expect(Locator.attr('data-code-viewer-panel'))
        .toHaveAttribute('data-code-viewer-path', 'src/routes/health.ts')
        .expect(Locator.attr('data-code-viewer-panel'))
        .toHaveAttribute('data-code-viewer-line', '3')
        .expect(Locator.attr('data-code-viewer-panel'))
        .toHaveAttribute('data-code-viewer-back', '0')
        .resolve(LoadFile, ViewerMessage.Read({ file: texts(first) }))
        .expectMount(codeArgs(first, { line: 3, reveal: 5, spot: { side: 'head', line: 3, col: 7 } }))
    }),
  )

  it.effect('a click on a name opens its card on desktop, Cmd/Ctrl-click asks for the definition, a phone tap only places', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.resolve(LoadFile, ViewerMessage.Read({ file: texts(first) }))
        .expectMount(codeArgs(first))
        .mounted(CodeView, { _tag: 'Placed', side: 'head', line: 3, col: 7, x: 40, y: 60, word: false })
        .expect(Locator.attr('data-code-viewer-sheet'))
        .toBeAbsent()
        .mounted(CodeView, { _tag: 'Placed', side: 'head', line: 3, col: 7, x: 40, y: 60, word: true })
        .expect(Locator.attr('data-code-viewer-sheet', 'hover'))
        .toExist()
        .mounted(CodeView, { _tag: 'Placed', side: 'head', line: 3, col: 7, x: 40, y: 60, word: true, jump: true })
        .expect(Locator.attr('data-code-viewer-sheet', 'definition'))
        .toExist()
        .resolve(
          Navigate,
          ViewerMessage.Answered({
            kind: 'definition',
            shown: first,
            side: 'head',
            sheet: {
              kind: 'definition',
              loading: false,
              rows: [],
              markdown: null,
              note: null,
              hint: null,
              error: null,
              partial: false,
              filter: '',
              atDefinition: false,
            },
          }),
        )
        .keydown(Locator.attr('data-code-viewer-panel'), 'Escape')
        .mounted(CodeView, { _tag: 'Narrow', narrow: true })
        .mounted(CodeView, { _tag: 'Placed', side: 'head', line: 3, col: 7, x: 40, y: 60, word: true })
        .expect(Locator.attr('data-code-viewer-sheet'))
        .toBeAbsent()
    }),
  )

  it.effect('on the base side of a renamed file, navigation asks for the old path and an answer there stays on the file', () =>
    Effect.gen(function* () {
      const renamed = 'src/new.ts'
      const s = yield* opened({
        ...resolved,
        files: [
          { path: renamed, status: 'renamed', additions: 1, deletions: 1, oldPath: 'src/old.ts', binary: false },
          { path: 'src/server.ts', status: 'modified', additions: 6, deletions: 2, oldPath: null, binary: false },
        ],
      })
      const sheet = { loading: false, markdown: null, note: null, hint: null, error: null, partial: false, filter: '', atDefinition: false }
      s.resolve(LoadFile, ViewerMessage.Read({ file: texts(renamed) }))
        .expectMount(codeArgs(renamed))
        .mounted(CodeView, { _tag: 'Placed', side: 'base', line: 1, col: 7 })
        .keydown(Locator.attr('data-code-viewer-panel'), 'g')
        .keydown(Locator.attr('data-code-viewer-panel'), 'd')
        .resolve(
          Navigate.make({ kind: 'definition', source, side: 'base', path: 'src/old.ts', shown: renamed, line: 1, col: 7, word: 'a', text: '' }),
          ViewerMessage.Answered({
            kind: 'definition',
            shown: renamed,
            side: 'base',
            sheet: {
              ...sheet,
              kind: 'definition',
              rows: [{ path: 'src/old.ts', line: 12, col: 3, text: 'src/old.ts:12', depth: 0, external: false, kind: 'definition', matchFrom: 0, matchTo: 0 }],
            },
          }),
        )
        .expect(Locator.attr('data-code-viewer-panel'))
        .toHaveAttribute('data-code-viewer-path', renamed)
        .expect(Locator.attr('data-code-viewer-panel'))
        .toHaveAttribute('data-code-viewer-side', 'base')
        .expect(Locator.attr('data-code-viewer-panel'))
        .toHaveAttribute('data-code-viewer-line', '12')
        .resolve(viewerUrl.writing, undefined)
    }),
  )

  it.effect('an outline that comes back after the person moved to another file is not that file’s outline', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      const outline = (path: string, text: string) =>
        Navigate.make({ kind: 'outline', source, side: 'head', path, shown: path, line: 1, col: 1, word: '', text })
      s.resolve(LoadFile, ViewerMessage.Read({ file: texts(first) }))
        .expectMount(codeArgs(first))
        .keydown(Locator.attr('data-code-viewer-panel'), ']')
        .keydown(Locator.attr('data-code-viewer-panel'), 'j')
        .resolve(viewerUrl.writing, undefined)
        .resolve(LoadFile, ViewerMessage.Read({ file: texts('src/server.ts') }))
        .expectMount(codeArgs('src/server.ts', { reveal: 3 }))
        .resolve(
          outline(first, 'const a = 2\n'),
          ViewerMessage.Answered({
            kind: 'outline',
            shown: first,
            side: 'head',
            sheet: {
              kind: 'outline',
              loading: false,
              rows: [{ path: first, line: 40, col: 1, text: 'health', depth: 0, external: false, kind: 'function', matchFrom: 0, matchTo: 0 }],
              markdown: null,
              note: null,
              hint: null,
              error: null,
              partial: false,
              filter: '',
              atDefinition: false,
            },
          }),
        )
        .expect(Locator.attr('data-code-viewer-panel'))
        .toHaveAttribute('data-code-viewer-line', '0')
        // The stale symbols were dropped: the next `]` asks this file's outline.
        .keydown(Locator.attr('data-code-viewer-panel'), ']')
        .resolve(
          outline('src/server.ts', 'const a = 2\n'),
          ViewerMessage.Answered({
            kind: 'outline',
            shown: 'src/server.ts',
            side: 'head',
            sheet: {
              kind: 'outline',
              loading: false,
              rows: [],
              markdown: null,
              note: null,
              hint: null,
              error: null,
              partial: false,
              filter: '',
              atDefinition: false,
            },
          }),
        )
    }),
  )

  it.effect('Back keeps at most 100 places, however long an agent steers the panel', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.resolve(LoadFile, ViewerMessage.Read({ file: texts(first) })).expectMount(codeArgs(first))
      for (let line = 1; line <= 105; line++)
        s.subscription(
          Subscription.keyOf('watch', [sourceText]),
          ViewerMessage.Requested({ request: { _tag: 'Goto', panel: 'p1@abcd', path: first, side: 'head', line, col: null } }),
        )
      s.expect(Locator.attr('data-code-viewer-panel')).toHaveAttribute('data-code-viewer-back', '100')
    }),
  )

  it.effect('navigation without code-intel says which plugin answers it', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.resolve(LoadFile, ViewerMessage.Read({ file: texts(first) }))
        .expectMount(codeArgs(first))
        .keydown(Locator.attr('data-code-viewer-panel'), 'K')
        .resolve(
          Navigate,
          ViewerMessage.Answered({
            kind: 'hover',
            shown: first,
            side: 'head',
            sheet: {
              kind: 'hover',
              loading: false,
              rows: [],
              markdown: null,
              note: null,
              hint: 'Code navigation comes from the code-intel plugin: notre plugins enable code-intel.',
              error: 'code.hover has no implementation.',
              partial: false,
              filter: '',
              atDefinition: false,
            },
          }),
        )
        .expect(Locator.attr('data-code-viewer-hint'))
        .toHaveText('Code navigation comes from the code-intel plugin: notre plugins enable code-intel.')
    }),
  )

  it.effect('viewer.goto from an agent moves this panel and keeps the place it left', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.resolve(LoadFile, ViewerMessage.Read({ file: texts(first) }))
        .expectMount(codeArgs(first))
        .subscription(Subscription.keyOf('watch', [sourceText]), ViewerMessage.Attached({ panel: 'p3@abcd' }))
        .expect(Locator.attr('data-code-viewer-panel', 'p3@abcd'))
        .toExist()
        .subscription(
          Subscription.keyOf('watch', [sourceText]),
          ViewerMessage.Requested({ request: { _tag: 'Goto', panel: 'p3@abcd', path: 'README.md', side: 'base', line: 2, col: null } }),
        )
        .expect(Locator.attr('data-code-viewer-panel'))
        .toHaveAttribute('data-code-viewer-path', 'README.md')
        .expect(Locator.attr('data-code-viewer-panel'))
        .toHaveAttribute('data-code-viewer-side', 'base')
        .expect(Locator.attr('data-code-viewer-panel'))
        .toHaveAttribute('data-code-viewer-line', '2')
        .expect(Locator.attr('data-code-viewer-panel'))
        .toHaveAttribute('data-code-viewer-back', '1')
        .resolve(LoadFile, ViewerMessage.Read({ file: texts('README.md') }))
        .expectMount(codeArgs('README.md', { side: 'base', line: 2, reveal: 3 }))
    }),
  )

  it.effect('a fork pull request asks a person to trust its head before language servers run', () =>
    Effect.gen(function* () {
      const s = yield* opened({ ...resolved, origin: 'fork-pull-request', trusted: false })
      s.expect(Locator.attr('data-code-viewer-trust'))
        .toExist()
        .click(Locator.attr('data-code-viewer-trust-button'))
        .resolve(Trust, ViewerMessage.Trusted())
        .resolve(LoadSource, ViewerMessage.Resolved({ resolved }))
        .emitted(IslandEvents.TitleChanged({ title: 'Changes of th_viewer' }))
        .expect(Locator.attr('data-code-viewer-trust'))
        .toBeAbsent()
        .resolve(LoadFile, ViewerMessage.Read({ file: texts(first) }))
        .expectMount(codeArgs(first))
    }),
  )

  it.effect('a narrow panel is unified and its tree is a drawer', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.resolve(LoadFile, ViewerMessage.Read({ file: texts(first) }))
        .expectMount(codeArgs(first))
        .mounted(CodeView, { _tag: 'Narrow', narrow: true })
        .expect(Locator.attr('data-code-viewer-panel'))
        .toHaveAttribute('data-layout', 'unified')
        .expect(Locator.attr('data-code-viewer-tree'))
        .toBeAbsent()
        .click(Locator.attr('data-code-viewer-tree-toggle'))
        .expect(Locator.attr('data-code-viewer-tree'))
        .toExist()
        .expect(Locator.attr('data-code-viewer-bar', 'definition'))
        .toExist()
    }),
  )

  it.effect('the keys card lists every key', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.resolve(LoadFile, ViewerMessage.Read({ file: texts(first) }))
        .expectMount(codeArgs(first))
        .keydown(Locator.attr('data-code-viewer-panel'), '?')
        .expect(Locator.attr('data-code-viewer-sheet', 'help'))
        .toExist()
        .expect(Locator.text('Go to definition'))
        .toExist()
    }),
  )

  it.effect('c on a line opens a comment that becomes the thread’s draft, anchored at the head’s change id', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.resolve(LoadFile, ViewerMessage.Read({ file: texts(first) }))
        .expectMount(codeArgs(first))
        .mounted(CodeView, { _tag: 'Comment', side: 'head', line: 1 })
        .expect(Locator.attr('data-code-viewer-comment', 'head:1'))
        .toExist()
        .type(Locator.attr('id', 'code-viewer-comment'), 'why 2?')
        .submit(Locator.attr('data-code-viewer-comment', 'head:1'))
        .resolve(
          AddComment.make({ threadId: 'th_viewer', path: first, side: 'head', line: 1, text: 'const a = 2', comment: 'why 2?', revision: 'oz' }),
          ViewerMessage.Commented(),
        )
        .expect(Locator.attr('data-code-viewer-comment-sent'))
        .toExist()
        .click(Locator.attr('data-code-viewer-comment-close'))
        .expect(Locator.attr('data-code-viewer-comment'))
        .toBeAbsent()
    }),
  )

  it.effect('the panel’s c comments on the place the cursor is at', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.resolve(LoadFile, ViewerMessage.Read({ file: texts(first) }))
        .expectMount(codeArgs(first))
        .mounted(CodeView, { _tag: 'Placed', side: 'base', line: 1, col: 3 })
        .keydown(Locator.attr('data-code-viewer-panel'), 'c')
        .expect(Locator.attr('data-code-viewer-comment', 'base:1'))
        .toExist()
    }),
  )
})
