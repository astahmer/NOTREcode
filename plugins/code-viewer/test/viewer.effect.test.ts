import { Subscription } from '@effect/ui'
import { HtmlScene } from '@effect/ui/html/testing'
import { Menu, MenuEvents } from '@effect/ui-kit'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { IslandEvents } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { pageSlots, slotSource } from '@notrecode/web-plugin/page-sources'
import { vcsResolveSource } from '@notrecode/workspace/vcs-source-contracts'
import { Effect, Layer, Schema, Stream } from 'effect'
import { CodeView, defaultHighlightMax } from '@notrecode/web-plugin/code-view'
import {
  AddComment,
  CodeViewerNoDeps,
  failedSheet,
  FrameNarrow,
  LoadFile,
  LoadHighlightMax,
  LoadSource,
  Navigate,
  ReadPanel,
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
    narrow: false,
    ...over,
  })

type PhoneBarItem = 'files' | 'outline' | 'previous' | 'next' | 'definition' | 'references' | 'review'

/** A panel on the change set, its source read and its first file in tree order (`src/routes/health.ts`) open. */
const openedWith = (
  options: {
    readonly answer?: typeof vcsResolveSource.output.Type
    readonly phoneBar?: ReadonlyArray<PhoneBarItem>
    readonly phoneTapCard?: boolean
    readonly title?: string
    readonly project?: string
    readonly panel?: string
    /** The file the link or the command names. */
    readonly path?: string
  } = {},
) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(CodeViewerNoDeps, {})
    s.resolve(ReadParams, ViewerMessage.Located({ sourceText, path: options.path ?? '', side: 'head', line: 0 }))
      .resolve(viewerUrl.reading, viewerUrl.defaults)
      .resolve(ReadPanel, ViewerMessage.InstanceRead({ instance: options.panel ?? 'p1' }))
      .resolve(
        LoadHighlightMax,
        ViewerMessage.ReadHighlightMax({
          max: defaultHighlightMax,
          ...(options.phoneBar === undefined ? {} : { phoneBar: options.phoneBar }),
          ...(options.phoneTapCard === undefined ? {} : { phoneTapCard: options.phoneTapCard }),
        }),
      )
      .resolve(
        LoadSource,
        ViewerMessage.Resolved({ resolved: options.answer ?? resolved, title: options.title ?? 'Fix login redirect', project: options.project ?? '' }),
      )
      .emitted(IslandEvents.TitleChanged({ title: options.title ?? 'Fix login redirect' }))

    s.expectMount(FrameNarrow({}))
    return s
  })

const opened = (answer: typeof vcsResolveSource.output.Type = resolved) => openedWith({ answer })

const barIds = (scene: {
  readonly all: (locator: Locator.Locator) => ReadonlyArray<{ readonly attrs?: Readonly<Record<string, string | undefined>> | undefined }>
}) => scene.all(Locator.attr('data-code-viewer-bar')).map(node => node.attrs?.['data-code-viewer-bar'])

/** Where an element sits in the rendered view, in document order. */
const indexOfAttr = (scene: { readonly root: Locator.Node }, name: string, value?: string) =>
  Locator.elements(scene.root).findIndex(node => node.attrs?.[name] !== undefined && (value === undefined || node.attrs[name] === value))

const first = 'src/routes/health.ts'

describe('the viewer panel', () => {
  it.effect('a panel with no source says how to open one', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(CodeViewerNoDeps, {})
      s.resolve(ReadParams, ViewerMessage.Refused({ hint: 'Open a viewer from a thread’s menu.' }))
        .resolve(viewerUrl.reading, viewerUrl.defaults)
        .resolve(ReadPanel, ViewerMessage.InstanceRead({ instance: 'p1' }))
        .resolve(LoadHighlightMax, ViewerMessage.ReadHighlightMax({ max: defaultHighlightMax }))
        .expect(Locator.attr('data-code-viewer-empty'))
        .toExist()
        .expectMount(FrameNarrow({}))
    }),
  )

  it.effect('shows the loading state, then a source that does not resolve with its reason', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(CodeViewerNoDeps, {})
      s.resolve(ReadParams, ViewerMessage.Located({ sourceText, path: '', side: 'head', line: 0 }))
        .resolve(viewerUrl.reading, viewerUrl.defaults)
        .resolve(ReadPanel, ViewerMessage.InstanceRead({ instance: 'p1' }))
        .resolve(LoadHighlightMax, ViewerMessage.ReadHighlightMax({ max: defaultHighlightMax }))
        .expect(Locator.attr('data-code-viewer-loading'))
        .toExist()
        .resolve(LoadSource, ViewerMessage.Failed({ message: 'No revision named feature-x.', recovery: 'Check the source names a revision.' }))
        .expect(Locator.text('No revision named feature-x.'))
        .toExist()
        .expectMount(FrameNarrow({}))
    }),
  )

  it.effect('names the command that turns the workspace plugin back on when it is off, never a dead end', () =>
    Effect.gen(function* () {
      // A kernel without the workspace plugin: reading a source fails as an unknown operation.
      const kernel = yield* makeKernel([], {})
      const failure = yield* Effect.flip(kernel.invoke(vcsResolveSource, { source: { _tag: 'Revision', revision: 'main' } }))
      assert.isTrue(ViewerRecovery.pluginOff(failure))
      assert.isFalse(ViewerRecovery.pluginOff({ _tag: 'VcsRevisionNotFound', message: 'no main' }))
      const s = yield* HtmlScene.make(CodeViewerNoDeps, {})
      s.resolve(ReadParams, ViewerMessage.Located({ sourceText, path: '', side: 'head', line: 0 }))
        .resolve(viewerUrl.reading, viewerUrl.defaults)
        .resolve(ReadPanel, ViewerMessage.InstanceRead({ instance: 'p1' }))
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
        .expectMount(FrameNarrow({}))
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

  it.effect('the default phone bar keeps Files, Outline, Previous and Next (Review with a review slot), and says a tap opens the card', () =>
    Effect.gen(function* () {
      const s = yield* openedWith({ path: first })
      s.resolve(LoadFile, ViewerMessage.Read({ file: texts(first) }))
        .expectMount(codeArgs(first))
        .mounted(FrameNarrow, true)
      assert.deepStrictEqual(barIds(s), ['files', 'outline', 'previous', 'next'])
      s.expect(Locator.attr('data-code-viewer-tap-hint')).toHaveText('Touch a name for its definition and references')
    }),
  )

  it.effect('phoneBar orders the bottom bar and leaves the other keys out', () =>
    Effect.gen(function* () {
      const s = yield* openedWith({ path: first, phoneBar: ['next', 'outline', 'files'] })
      s.resolve(LoadFile, ViewerMessage.Read({ file: texts(first) }))
        .expectMount(codeArgs(first))
        .mounted(FrameNarrow, true)
      assert.deepStrictEqual(barIds(s), ['next', 'outline', 'files'])
      s.click(Locator.attr('data-code-viewer-bar', 'outline'))
        .expect(Locator.attr('data-code-viewer-sheet', 'outline'))
        .toExist()
        .resolve(
          Navigate,
          ViewerMessage.Answered({
            kind: 'outline',
            shown: first,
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

  it.effect('a tap on a name opens the card on a phone when phoneTapCard, and the hint is shown once', () =>
    Effect.gen(function* () {
      const s = yield* openedWith({ path: first, phoneTapCard: true })
      s.resolve(LoadFile, ViewerMessage.Read({ file: texts(first) }))
        .expectMount(codeArgs(first))
        .mounted(FrameNarrow, true)
        .expect(Locator.attr('data-code-viewer-tap-hint'))
        .toHaveText('Touch a name for its definition and references')
        .mounted(CodeView, { _tag: 'Placed', side: 'head', line: 3, col: 7, x: 40, y: 60, word: true })
        .expect(Locator.attr('data-code-viewer-sheet', 'hover'))
        .toExist()
        .expect(Locator.attr('data-code-viewer-tap-hint'))
        .toBeAbsent()
        .expectMount(codeArgs(first, { narrow: true, rowHeight: 24, line: 3, spot: { side: 'head', line: 3, col: 7 } }))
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

  it.effect('on the definition itself the sheet says so as text and keeps Find references', () =>
    Effect.gen(function* () {
      const s = yield* openedWith({ phoneTapCard: true })
      s.resolve(LoadFile, ViewerMessage.Read({ file: texts(first) }))
        .expectMount(codeArgs(first))
        .mounted(FrameNarrow, true)
        .mounted(CodeView, { _tag: 'Placed', side: 'head', line: 3, col: 7, x: 40, y: 60, word: true })
        .expectMount(codeArgs(first, { narrow: true, rowHeight: 24, line: 3, spot: { side: 'head', line: 3, col: 7 } }))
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
              markdown: 'const step2: number',
              note: null,
              hint: null,
              error: null,
              partial: false,
              filter: '',
              atDefinition: true,
            },
          }),
        )
        .expect(Locator.attr('data-code-viewer-hover-definition', 'here'))
        .toHaveText('You are at the definition')
        .expect(Locator.attr('data-code-viewer-hover-references'))
        .toExist()
    }),
  )

  it.effect('the review key is hidden without a viewer.review item and opens its sheet when the slot has one', () =>
    Effect.gen(function* () {
      const hidden = yield* openedWith({ phoneBar: ['files', 'review'] })
      hidden.resolve(LoadFile, ViewerMessage.Read({ file: texts(first) })).expectMount(codeArgs(first))
      assert.deepStrictEqual(barIds(hidden), ['files'])

      const before = slotSource()
      pageSlots.provide({
        ordered: slot => (slot === 'viewer.review' ? [{ id: 'reviews.decide' }] : []),
        load: () => new Promise(() => {}),
        version: () => 1,
        subscribe: () => () => undefined,
      })
      yield* Effect.addFinalizer(() => Effect.sync(() => pageSlots.provide(before)))
      const s = yield* openedWith({ phoneBar: ['files', 'outline', 'previous', 'next', 'review'] })
      s.resolve(LoadFile, ViewerMessage.Read({ file: texts(first) })).expectMount(codeArgs(first))
      assert.deepStrictEqual(barIds(s), ['files', 'outline', 'previous', 'next', 'review'])
      s.click(Locator.attr('data-code-viewer-bar', 'review'))
        .expect(Locator.attr('data-code-viewer-sheet', 'review'))
        .toExist()
        .expect(Locator.attr('data-slot-item', 'reviews.decide'))
        .toExist()
    }).pipe(Effect.scoped),
  )

  it.effect('a click on a name opens its card on desktop, Cmd/Ctrl-click asks for the definition, a phone tap only places with phoneTapCard off', () =>
    Effect.gen(function* () {
      const s = yield* openedWith({ phoneTapCard: false })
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
        .mounted(FrameNarrow, true)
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

  it('a missing code-intel is a plain note with its switch, any other failure stays an error', () => {
    const off = failedSheet('hover', { kind: 'UnknownOperation', message: 'code.hover is not registered in this generation' })
    assert.isNull(off.error)
    assert.strictEqual(off.note, 'Definitions and references are off.')
    assert.include(off.hint ?? '', 'notre plugins enable code-intel')
    const failed = failedSheet('hover', new Error('The server stopped.'))
    assert.isNotNull(failed.error)
    assert.isNull(failed.note)
  })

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
        .resolve(LoadSource, ViewerMessage.Resolved({ resolved, title: 'Fix login redirect', project: '' }))
        .emitted(IslandEvents.TitleChanged({ title: 'Fix login redirect' }))
        .expect(Locator.attr('data-code-viewer-trust'))
        .toBeAbsent()
        .resolve(LoadFile, ViewerMessage.Read({ file: texts(first) }))
        .expectMount(codeArgs(first))
    }),
  )

  it.effect('a narrow panel starts on the whole file tree, and a picked file takes its place', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.mounted(FrameNarrow, true)
        .expect(Locator.attr('data-code-viewer-file'))
        .toHaveCount(3)
        .expect(Locator.attr('data-code-viewer-scrim'))
        .toBeAbsent()
        .expect(Locator.attr('data-code-viewer-bottom-bar'))
        .toBeAbsent()
        .resolve(LoadFile, ViewerMessage.Read({ file: texts(first) }))
        .expectMount(codeArgs(first, { narrow: true, rowHeight: 24 }))
        .click(Locator.attr('data-code-viewer-file', 'README.md'))
        .expect(Locator.attr('data-code-viewer-tree'))
        .toBeAbsent()
        .expect(Locator.attr('data-code-viewer-panel'))
        .toHaveAttribute('data-code-viewer-path', 'README.md')
        .expect(Locator.attr('data-code-viewer-bottom-bar'))
        .toExist()
        .resolve(viewerUrl.writing, undefined)
        .resolve(LoadFile, ViewerMessage.Read({ file: texts('README.md') }))
        .expectMount(codeArgs('README.md', { narrow: true, rowHeight: 24, reveal: 3 }))
    }),
  )

  it.effect('a narrow panel with one changed file, or asked for a named file, opens on the file', () =>
    Effect.gen(function* () {
      const single = yield* openedWith({ answer: { ...resolved, files: resolved.files.slice(0, 1) } })
      single
        .mounted(FrameNarrow, true)
        .expect(Locator.attr('data-code-viewer-tree'))
        .toBeAbsent()
        .resolve(LoadFile, ViewerMessage.Read({ file: texts('src/server.ts') }))
        .expectMount(codeArgs('src/server.ts', { narrow: true, rowHeight: 24 }))

      const named = yield* openedWith({ path: 'README.md' })
      named
        .mounted(FrameNarrow, true)
        .expect(Locator.attr('data-code-viewer-tree'))
        .toBeAbsent()
        .resolve(LoadFile, ViewerMessage.Read({ file: texts('README.md') }))
        .expectMount(codeArgs('README.md', { narrow: true, rowHeight: 24 }))
    }),
  )

  it.effect('a narrow panel on a named file is unified, has no layout switch and keeps its tree in a drawer', () =>
    Effect.gen(function* () {
      const s = yield* openedWith({ path: first })
      s.resolve(LoadFile, ViewerMessage.Read({ file: texts(first) }))
        .expectMount(codeArgs(first))
        .mounted(FrameNarrow, true)
        .expect(Locator.attr('data-code-viewer-panel'))
        .toHaveAttribute('data-layout', 'unified')
        .expect(Locator.attr('data-code-viewer-panel'))
        .toHaveAttribute('data-code-viewer-path', first)
        .expect(Locator.attr('data-code-viewer-layout'))
        .toBeAbsent()
        .expect(Locator.attr('data-code-viewer-tree'))
        .toBeAbsent()
        .expectMount(codeArgs(first, { narrow: true, rowHeight: 24 }))
        .click(Locator.attr('data-code-viewer-bar', 'files'))
        .expect(Locator.attr('data-code-viewer-tree'))
        .toExist()
        .expect(Locator.attr('data-code-viewer-bar', 'outline'))
        .toExist()
    }),
  )

  it.effect('a narrow frame is measured before a file is drawn: loading, empty and error states are one pane, and an empty change set says it once', () =>
    Effect.gen(function* () {
      const loading = yield* openedWith({ path: first })
      loading
        .mounted(FrameNarrow, true)
        .expect(Locator.attr('data-code-viewer-panel'))
        .toHaveAttribute('data-layout', 'unified')
        .expect(Locator.attr('data-code-viewer-layout'))
        .toBeAbsent()
        .expect(Locator.attr('data-code-viewer-tree'))
        .toBeAbsent()
        .expect(Locator.attr('data-code-viewer-file-loading'))
        .toExist()
        .resolve(LoadFile, ViewerMessage.Read({ file: texts(first) }))
        .expectMount(codeArgs(first, { narrow: true, rowHeight: 24 }))

      const empty = yield* openedWith({ answer: { ...resolved, files: [] } })
      empty
        .mounted(FrameNarrow, true)
        .expect(Locator.attr('data-code-viewer-panel'))
        .toHaveAttribute('data-layout', 'unified')
        .expect(Locator.attr('data-code-viewer-layout'))
        .toBeAbsent()
        .expect(Locator.attr('data-code-viewer-tree'))
        .toBeAbsent()
        .expect(Locator.attr('data-code-viewer-no-changed'))
        .toHaveText('No changed file.')
        .expect(Locator.text('No file to show.'))
        .toBeAbsent()

      const failed = yield* openedWith({ path: first })
      failed
        .resolve(LoadFile, ViewerMessage.FileFailed({ path: first, message: 'Nope.' }))
        .mounted(FrameNarrow, true)
        .expect(Locator.attr('data-code-viewer-panel'))
        .toHaveAttribute('data-layout', 'unified')
        .expect(Locator.attr('data-code-viewer-layout'))
        .toBeAbsent()
        .expect(Locator.attr('data-code-viewer-tree'))
        .toBeAbsent()
        .expect(Locator.attr('data-code-viewer-file-error'))
        .toExist()
    }),
  )

  it.effect('the head names the thread for a change set, and falls back to Changes without a title', () =>
    Effect.gen(function* () {
      const titled = yield* opened()
      titled
        .expect(Locator.attr('data-code-viewer-title'))
        .toHaveText('Fix login redirect')
        .resolve(LoadFile, ViewerMessage.Read({ file: texts(first) }))
        .expectMount(codeArgs(first))

      const untitled = yield* openedWith({ title: 'Changes' })
      untitled
        .expect(Locator.attr('data-code-viewer-title'))
        .toHaveText('Changes')
        .resolve(LoadFile, ViewerMessage.Read({ file: texts(first) }))
        .expectMount(codeArgs(first))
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

  it.effect('the phone head has Close, the project and More; Files and the VCS graph move out of the head', () =>
    Effect.gen(function* () {
      const s = yield* openedWith({
        phoneBar: ['files', 'outline', 'previous', 'next', 'review'],
        phoneTapCard: true,
        project: 'Potager',
        panel: 'p7',
      })
      s.resolve(LoadFile, ViewerMessage.Read({ file: texts(first) }))
        .expectMount(codeArgs(first))
        .mounted(FrameNarrow, true)
        .expectMount(codeArgs(first, { narrow: true, rowHeight: 24 }))
        .expect(Locator.attr('data-code-viewer-close'))
        .toExist()
        .expect(Locator.attr('data-code-viewer-close'))
        .toHaveAccessibleName('Close viewer')
        .expect(Locator.attr('data-code-viewer-project'))
        .toHaveText('Potager')
        .expect(Locator.attr('data-code-viewer-vcs'))
        .toBeAbsent()
        .expect(Locator.attr('data-code-viewer-tree-toggle'))
        .toBeAbsent()
        .expect(Locator.attr('data-code-viewer-more'))
        .toExist()
        .childEmit(Menu, 'code-viewer-more-menu', MenuEvents.RequestedOpen({ reason: 'trigger-press', triggerId: null }))
        .expect(Locator.attr('data-code-viewer-more-action', 'history'))
        .toExist()
        .expect(Locator.attr('data-code-viewer-more-action', 'copy'))
        .toExist()
        .childEmit(Menu, 'code-viewer-more-menu', MenuEvents.Picked({ value: 'history' }))
        .emitted(IslandEvents.RunCommand({ command: 'panel.open', input: { kind: 'vcs-history', params: { threadId: 'th_viewer' } } }))
        .click(Locator.attr('data-code-viewer-close'))
        .emitted(IslandEvents.RunCommand({ command: 'tab.close', input: { panel: 'p7' } }))

      const noFiles = yield* openedWith({ phoneBar: ['outline'], panel: 'p8' })
      noFiles.resolve(LoadFile, ViewerMessage.Read({ file: texts(first) })).expectMount(codeArgs(first))
      noFiles.mounted(FrameNarrow, true)
      noFiles.expectMount(codeArgs(first, { narrow: true, rowHeight: 24 }))
      noFiles.expect(Locator.attr('data-code-viewer-tree-toggle')).toExist()
      noFiles.expect(Locator.attr('data-code-viewer-project')).toBeAbsent()
      noFiles.expect(Locator.attr('data-code-viewer-close')).toExist()
    }),
  )

  it.effect('the phone file row names the file place, counts only when known, and arrows only where there is somewhere to go', () =>
    Effect.gen(function* () {
      const files = [
        { path: 'src/server.ts', status: 'modified' as const, additions: 6, deletions: 2, oldPath: null, binary: false },
        { path: 'src/routes/health.ts', status: 'modified' as const, additions: 3, deletions: 2, oldPath: null, binary: false },
        { path: 'README.md', status: 'modified' as const, additions: null, deletions: null, oldPath: null, binary: false },
      ]
      const s = yield* openedWith({ answer: { ...resolved, files }, phoneBar: ['files', 'outline', 'review'] })
      s.resolve(LoadFile, ViewerMessage.Read({ file: texts(first) }))
        .expectMount(codeArgs(first))
        .mounted(FrameNarrow, true)
        .expectMount(codeArgs(first, { narrow: true, rowHeight: 24 }))
        .expect(Locator.attr('data-code-viewer-file-place'))
        .toHaveText('File 1 of 3, +3 −2')
        .expect(Locator.attr('data-code-viewer-file-previous'))
        .toBeAbsent()
        .expect(Locator.attr('data-code-viewer-file-next'))
        .toExist()
        .expect(Locator.attr('data-code-viewer-copy-path'))
        .toBeAbsent()
        .expect(Locator.attr('data-code-viewer-viewed-box'))
        .toExist()
        .keydown(Locator.attr('data-code-viewer-panel'), 'j')
        .resolve(viewerUrl.writing, undefined)
        .resolve(LoadFile, ViewerMessage.Read({ file: texts('src/server.ts') }))
        .expectMount(codeArgs('src/server.ts', { reveal: 3, narrow: true, rowHeight: 24 }))
        .expect(Locator.attr('data-code-viewer-file-place'))
        .toHaveText('File 2 of 3, +6 −2')
        .expect(Locator.attr('data-code-viewer-file-previous'))
        .toExist()
        .expect(Locator.attr('data-code-viewer-file-next'))
        .toExist()
        .keydown(Locator.attr('data-code-viewer-panel'), 'j')
        .resolve(viewerUrl.writing, undefined)
        .resolve(LoadFile, ViewerMessage.Read({ file: texts('README.md') }))
        .expectMount(codeArgs('README.md', { reveal: 5, narrow: true, rowHeight: 24 }))
        .expect(Locator.attr('data-code-viewer-file-place'))
        .toHaveText('File 3 of 3')
        .expect(Locator.attr('data-code-viewer-file-previous'))
        .toExist()
        .expect(Locator.attr('data-code-viewer-file-next'))
        .toBeAbsent()

      const stepped = yield* openedWith({ answer: { ...resolved, files }, phoneBar: ['previous', 'next'] })
      stepped
        .resolve(LoadFile, ViewerMessage.Read({ file: texts(first) }))
        .expectMount(codeArgs(first))
        .mounted(FrameNarrow, true)
        .expectMount(codeArgs(first, { narrow: true, rowHeight: 24 }))
        .expect(Locator.attr('data-code-viewer-file-next'))
        .toBeAbsent()
    }),
  )

  it.effect('a plain file on a phone passes the plain flag so it keeps scrolling sideways', () =>
    Effect.gen(function* () {
      const plain = {
        ...resolved,
        source: { _tag: 'File' as const, revision: 'main', path: 'src/server.ts' },
        base: null,
        files: [{ path: 'src/server.ts', status: 'modified' as const, additions: null, deletions: null, oldPath: null, binary: false }],
      }
      const s = yield* openedWith({ answer: plain, phoneBar: ['files', 'outline'] })
      s.resolve(LoadFile, ViewerMessage.Read({ file: { path: 'src/server.ts', base: null, head: 'const a = 1\n', binary: false, truncated: false } }))
        .expectMount(codeArgs('src/server.ts', { base: null, head: 'const a = 1\n' }))
        .mounted(FrameNarrow, true)
        .expectMount(codeArgs('src/server.ts', { base: null, head: 'const a = 1\n', narrow: true, rowHeight: 24, plain: true }))
    }),
  )

  it.effect('a wide viewer keeps today’s head and file row', () =>
    Effect.gen(function* () {
      const s = yield* openedWith({ phoneBar: ['files', 'outline', 'previous', 'next', 'review'], project: 'Potager' })
      s.resolve(LoadFile, ViewerMessage.Read({ file: texts(first) }))
        .expectMount(codeArgs(first))
        .expect(Locator.attr('data-code-viewer-vcs'))
        .toExist()
        .expect(Locator.attr('data-code-viewer-tree-toggle'))
        .toExist()
        .expect(Locator.attr('data-code-viewer-title'))
        .toHaveText('Fix login redirect')
        .expect(Locator.attr('data-code-viewer-project'))
        .toBeAbsent()
        .expect(Locator.attr('data-code-viewer-close'))
        .toBeAbsent()
        .expect(Locator.attr('data-code-viewer-copy-path'))
        .toExist()
        .expect(Locator.attr('data-code-viewer-file-place'))
        .toBeAbsent()
        .expect(Locator.attr('data-code-viewer-file-previous'))
        .toExist()
        .expect(Locator.attr('data-code-viewer-file-next'))
        .toExist()
    }),
  )

  it.effect('a narrow viewer with an empty phoneBar keeps today’s head, file row and hint under the head', () =>
    Effect.gen(function* () {
      const s = yield* openedWith({ phoneBar: [], phoneTapCard: true, project: 'Potager' })
      s.resolve(LoadFile, ViewerMessage.Read({ file: texts(first) }))
        .expectMount(codeArgs(first))
        .mounted(FrameNarrow, true)
        .expectMount(codeArgs(first, { narrow: true }))
        .expect(Locator.attr('data-code-viewer-vcs'))
        .toExist()
        .expect(Locator.attr('data-code-viewer-tree-toggle'))
        .toExist()
        .expect(Locator.attr('data-code-viewer-project'))
        .toBeAbsent()
        .expect(Locator.attr('data-code-viewer-close'))
        .toBeAbsent()
        .expect(Locator.attr('data-code-viewer-copy-path'))
        .toExist()
        .expect(Locator.attr('data-code-viewer-file-place'))
        .toBeAbsent()
        .expect(Locator.attr('data-code-viewer-file-previous'))
        .toExist()
        .expect(Locator.attr('data-code-viewer-file-next'))
        .toExist()
        .expect(Locator.attr('data-code-viewer-tap-hint'))
        .toExist()
      assert.isBelow(indexOfAttr(s, 'data-code-viewer-tap-hint'), indexOfAttr(s, 'data-code-viewer-file-bar'), 'the hint stays under the head')
    }),
  )

  it.effect('on a phone the tap hint sits right above the bottom bar', () =>
    Effect.gen(function* () {
      const s = yield* openedWith({ path: first, phoneBar: ['files', 'outline', 'previous', 'next', 'review'], phoneTapCard: true })
      s.resolve(LoadFile, ViewerMessage.Read({ file: texts(first) }))
        .expectMount(codeArgs(first))
        .mounted(FrameNarrow, true)
        .expectMount(codeArgs(first, { narrow: true, rowHeight: 24 }))
        .expect(Locator.attr('data-code-viewer-tap-hint'))
        .toHaveText('Touch a name for its definition and references')
      assert.strictEqual(
        indexOfAttr(s, 'data-code-viewer-tap-hint') + 1,
        indexOfAttr(s, 'data-code-viewer-bottom-bar'),
        'the hint is the last thing before the bottom bar',
      )
    }),
  )

  it.effect('the phone head reads code at 24 px lines, splits the path and keeps a jump on its line', () =>
    Effect.gen(function* () {
      const s = yield* openedWith({ path: first, phoneBar: ['files', 'previous', 'next'], phoneTapCard: true })
      s.resolve(LoadFile, ViewerMessage.Read({ file: texts(first) }))
        .expectMount(codeArgs(first))
        .mounted(FrameNarrow, true)
        .expectMount(codeArgs(first, { narrow: true, rowHeight: 24 }))
        .expect(Locator.attr('data-code-viewer-file-path'))
        .toHaveText('src/routes/health.ts')
        .expect(Locator.attr('data-code-viewer-path-folder'))
        .toHaveText('src/routes/')
        .expect(Locator.attr('data-code-viewer-path-name'))
        .toHaveText('health.ts')
        .expect(Locator.attr('data-code-viewer-tap-hint'))
        .toExist()
        .click(Locator.attr('data-code-viewer-bar', 'next'))
        .expectMount(codeArgs(first, { narrow: true, rowHeight: 24, chunk: { count: 1, delta: 1 } }))
        .subscription(
          Subscription.keyOf('watch', [sourceText]),
          ViewerMessage.Requested({ request: { _tag: 'Goto', panel: 'p1@abcd', path: first, side: 'head', line: 12, col: 3 } }),
        )
        .expect(Locator.attr('data-code-viewer-panel'))
        .toHaveAttribute('data-code-viewer-line', '12')
        .expectMount(
          codeArgs(first, {
            narrow: true,
            rowHeight: 24,
            line: 12,
            spot: { side: 'head', line: 12, col: 3 },
            chunk: { count: 1, delta: 1 },
            reveal: 2,
          }),
        )

      const wide = yield* openedWith({ path: first, phoneBar: ['files', 'outline'] })
      wide
        .resolve(LoadFile, ViewerMessage.Read({ file: texts(first) }))
        .expectMount(codeArgs(first))
        .expect(Locator.attr('data-code-viewer-path-folder'))
        .toBeAbsent()
    }),
  )

  it.effect('a source with one file says 1 file on the wide head too', () =>
    Effect.gen(function* () {
      const one = {
        ...resolved,
        files: [{ path: 'src/server.ts', status: 'modified' as const, additions: 1, deletions: 0, oldPath: null, binary: false }],
      }
      const s = yield* openedWith({ answer: one })
      s.resolve(LoadFile, ViewerMessage.Read({ file: texts('src/server.ts') }))
        .expectMount(codeArgs('src/server.ts'))
        .expect(Locator.attr('data-code-viewer-tree-toggle'))
        .toHaveText('1 file')
    }),
  )
})

const testThreadsGet = defineOperation({
  id: 'threads.get',
  kind: 'query',
  description: 'test: one thread with its project',
  input: Schema.Struct({ thread: Schema.String }),
  output: Schema.Struct({ id: Schema.String, title: Schema.String, project: Schema.NullOr(Schema.String) }),
})

const testProjectsList = defineOperation({
  id: 'projects.list',
  kind: 'query',
  description: 'test: known projects with their names',
  input: Schema.Struct({ images: Schema.optionalKey(Schema.Boolean) }),
  output: Schema.Struct({ projects: Schema.Array(Schema.Struct({ path: Schema.String, name: Schema.String })) }),
})

const fixedProjectRepository = definePlugin({
  id: 'fixed-project-repository',
  version: '0.0.0',
  operations: [vcsResolveSource],
  setup: Effect.succeed([contribute(vcsResolveSource).impl({ name: 'fixed', strength: 'default', run: () => Effect.succeed(resolved) })]),
})

const threadsWithProject = (project: string | null) =>
  definePlugin({
    id: 'test-threads-with-project',
    version: '0.0.0',
    operations: [testThreadsGet],
    setup: Effect.succeed([
      contribute(testThreadsGet).impl({
        name: 'fixed',
        strength: 'default',
        run: ({ thread }: { readonly thread: string }) => Effect.succeed({ id: thread, title: 'Fix login redirect', project }),
      }),
    ]),
  })

const projectsWithNames = (projects: ReadonlyArray<{ readonly path: string; readonly name: string }>) =>
  definePlugin({
    id: 'test-projects-with-names',
    version: '0.0.0',
    operations: [testProjectsList],
    setup: Effect.succeed([contribute(testProjectsList).impl({ name: 'fixed', strength: 'default', run: () => Effect.succeed({ projects }) })]),
  })

const connection = (kernel: KernelShape) =>
  KernelClient.of({
    participant: { id: 'local', kind: 'human' },
    invoke: (operation, input) => kernel.invoke(operation, input),
    invokeById: (operation, input) => kernel.invokeEncoded(operation, input),
    stream: (operation, input) => kernel.stream(operation, input),
    generations: Stream.empty,
    status: Stream.empty,
    nextAttempt: Stream.empty,
    retryNow: Effect.void,
    protocol: Effect.succeed(2),
    backlog: Effect.succeed({ streams: 0, queued: 0 }),
  })

/** The project name the viewer reads for a change set through the plugins that are on. */
const projectOfChangeSet = (options: {
  readonly project: string | null
  readonly projects?: ReadonlyArray<{ readonly path: string; readonly name: string }>
  readonly withThreads?: boolean
  readonly withProjects?: boolean
}) =>
  Effect.gen(function* () {
    const kernel = yield* makeKernel(
      [
        fixedProjectRepository,
        ...(options.withThreads === false ? [] : [threadsWithProject(options.project)]),
        ...(options.withProjects === false || options.projects === undefined ? [] : [projectsWithNames(options.projects)]),
      ],
      {},
    )
    const client = connection(kernel)
    const load = yield* Effect.gen(function* () {
      const command = yield* LoadSource

      // SAFETY: LoadSource reads only the kernel client; the page framework services its type names are never touched.
      return yield* command({ source }) as Effect.Effect<ViewerMessage>
    }).pipe(Effect.provide(LoadSource.layer.pipe(Layer.provide(Layer.succeed(KernelClient, client)))))

    return load
  })

describe('the phone viewer’s project', () => {
  it.effect('is read from threads.get and projects.list by id, with a folder fallback and no line when unknown', () =>
    Effect.gen(function* () {
      const named = yield* projectOfChangeSet({ project: '/home/ada/potager', projects: [{ path: '/home/ada/potager', name: 'Potager' }] })
      assert.strictEqual(named._tag === 'Resolved' ? named.project : '', 'Potager')
      const folder = yield* projectOfChangeSet({ project: '/home/ada/potager', projects: [] })
      assert.strictEqual(folder._tag === 'Resolved' ? folder.project : '', 'potager')
      const noList = yield* projectOfChangeSet({ project: '/home/ada/potager', withProjects: false })
      assert.strictEqual(noList._tag === 'Resolved' ? noList.project : '', 'potager')
      const noProject = yield* projectOfChangeSet({ project: null })
      assert.strictEqual(noProject._tag === 'Resolved' ? noProject.project : '', '')
      const noThreads = yield* projectOfChangeSet({ project: '/home/ada/potager', withThreads: false })
      assert.strictEqual(noThreads._tag === 'Resolved' ? noThreads.project : '', '')
    }),
  )
})
