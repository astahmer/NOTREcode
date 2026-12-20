import { HtmlScene } from '@effect/ui/html/testing'
import { HintActions } from '@notrecode/web-plugin/hint-actions'
import { HtmlFiles } from '@effect/ui/html'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import type { PageSummary, SpaceSummary } from '../src/contracts.ts'
import {
  AskSpaces,
  LoadSpaces,
  LoadTree,
  OpenPage,
  PageMediaText,
  PutMedia,
  ReadMediaLimit,
  RemoveMedia,
  SpacesMessage,
  SpacesNoDeps,
  maxMediaBytes,
  type PageMedia,
} from '../src/ui/spaces.ts'

/**
 * The Spaces panel's media (`plans/work/plugin-ui.md`, VISION §5.24): an Attach button and a file dropped on the open
 * page both store the file as an artifact the page holds (`spaces.media.put`), a file over the artifact store's limit is
 * refused with that limit and never leaves the browser, the media the body names draw through their read handle (a video
 * through the route that answers `Range`), Remove edits the line out after a second press and deletes no bytes, and a
 * rendered preview of the draft sits beside the editor.
 *
 * Scenes drive the component one press at a time; the operations themselves are proved over a real kernel in
 * `media.test.ts`, and on the running app in `apps/web/test/spaces-media.system.test.ts`.
 */

/** One space as `spaces.list` answers it; the fixtures only vary what the panel draws. */
const space = (over: Partial<SpaceSummary> = {}): SpaceSummary => ({
  id: 'sp-launch',
  slug: 'launch',
  title: 'Launch',
  scope: { kind: 'team', ref: null },
  createdBy: 'alice',
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_100_000,
  ...over,
})

/** One page as `spaces.get` answers it: metadata and the path, never the body. */
const page = (id: string, path: string, title: string, over: Partial<PageSummary> = {}): PageSummary => ({
  id,
  spaceId: 'sp-launch',
  parentId: null,
  slug: path.slice(path.lastIndexOf('/') + 1),
  title,
  path,
  position: 0,
  draftId: `draft-${id}`,
  createdBy: 'alice',
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_050_000,
  ...over,
})

const launch = space()
const plan = page('pg-plan', 'launch/plan', 'Plan')

/** A PNG of `bytes` bytes: the eight-byte signature a browser sniffs, then filler, so the size is the one tested. */
const pngFile = (name: string, bytes = 10 * 1024): File => {
  const data = new Uint8Array(bytes)
  data.set([137, 80, 78, 71, 13, 10, 26, 10], 0)
  return new File([data], name, { type: 'image/png' })
}

/** One media as `artifacts.get` resolves it for the panel: the facts a row shows and the handle that serves it. */
const media = (over: Partial<PageMedia> = {}): PageMedia => ({
  uri: 'artifact:sha256:ab12',
  name: 'logo.png',
  mediaType: 'image/png',
  size: 10 * 1024,
  src: '/artifacts/sha256:ab12?token=tok',
  missing: false,
  ...over,
})

/** A page body whose last line is the media line `spaces.media.put` appends. */
const bodyWith = (line: string, text = 'Ship the launch.') => `${text}\n\n${line}\n`

/**
 * The open page, one tree and one space, as every scene below starts: the same three reads the panel makes.
 * `mediaMaxBytes` is what `LoadSpaces` read from `artifacts.maxBytes`, left out when the panel takes the default.
 */
const opened = (text: string, options: { readonly media?: ReadonlyArray<PageMedia>; readonly mediaMaxBytes?: number } = {}) =>
  Effect.gen(function* () {
    const scene = yield* HtmlScene.make(SpacesNoDeps, {})

    return scene
      .resolve(
        LoadSpaces,
        SpacesMessage.LoadedSpaces({
          spaces: [launch],
          ...(options.mediaMaxBytes === undefined ? {} : { mediaMaxBytes: options.mediaMaxBytes }),
        }),
      )
      .resolve(LoadTree, SpacesMessage.LoadedTree({ space: launch, pages: [plan] }))
      .click(Locator.attr('data-page-open', 'launch/plan'))
      .expectExact(OpenPage.make({ page: 'launch/plan' }))
      .resolve(OpenPage, SpacesMessage.OpenedPage({ page: plan, text, version: 7, rev: 3, media: options.media ?? [] }))
  })

describe('Spaces panel: media and preview', () => {
  it.effect('scene: Attach opens the picker, and a 10 KB PNG becomes one media row with a thumbnail', () =>
    Effect.gen(function* () {
      const file = pngFile('logo.png')
      const stored = media()
      const scene = yield* opened('Ship the launch.\n')
      scene
        // An open page with no media line says so, and names the button that adds one.
        .expect(Locator.attr('data-media-empty'))
        .toExist()
        .click(Locator.attr('data-page-attach'))
        .expectHas(HtmlFiles.Pick.make({ multiple: false }))
        .resolve(HtmlFiles.Pick, { opened: true, files: [file] })
        // The bytes are the page's: `spaces.media.put` takes the file under the page it was attached to.
        .expectHas(PutMedia.make({ page: 'launch/plan', file }))
        .resolve(
          PutMedia,
          SpacesMessage.AttachedMedia({
            name: 'logo.png',
            text: bodyWith(`![logo.png](${stored.uri})`),
            version: 8,
            rev: 4,
            media: [stored],
          }),
        )
        .expect(Locator.attr('data-media'))
        .toHaveCount(1)
        // The thumbnail is the read handle the plugin serves, never a `data:` URL carried in the Model.
        .expect(Locator.attr('data-media-thumb'))
        .toHaveAttribute('src', stored.src)
        .expect(Locator.attr('data-media', stored.uri))
        .toHaveText(/logo\.png · image\/png · 10 KB/)
        .expect(Locator.attr('data-spaces-notice'))
        .toHaveText(/Attached logo\.png: the page is at revision 4/)
        .expect(Locator.attr('data-media-empty'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: a file dropped on the open page attaches exactly as a picked one', () =>
    Effect.gen(function* () {
      const file = pngFile('diagram.png')
      const stored = media({ uri: 'artifact:sha256:cd34', name: 'diagram.png', src: '/artifacts/sha256:cd34?token=tok' })
      const scene = yield* opened('Ship the launch.\n')
      scene
        .drop(Locator.attr('data-spaces-page', 'launch/plan'), { files: [file] })
        .expectHas(PutMedia.make({ page: 'launch/plan', file }))
        .resolve(
          PutMedia,
          SpacesMessage.AttachedMedia({
            name: 'diagram.png',
            text: bodyWith(`![diagram.png](${stored.uri})`),
            version: 8,
            rev: 4,
            media: [stored],
          }),
        )
        .expect(Locator.attr('data-media', stored.uri))
        .toExist()
        .expect(Locator.attr('data-media-thumb'))
        .toHaveAttribute('src', stored.src)
    }),
  )

  it.effect('scene: a file over the limit is refused with that limit and a one-press raise to its size, and never leaves the browser', () =>
    Effect.gen(function* () {
      const tooBig = pngFile('huge.png', maxMediaBytes + 1024 * 1024)
      const scene = yield* opened('Ship the launch.\n')
      scene
        .click(Locator.attr('data-page-attach'))
        .expectHas(HtmlFiles.Pick.make({ multiple: false }))
        .resolve(HtmlFiles.Pick, { opened: true, files: [tooBig] })
        // The limit is read again before a refusal: the one the panel loaded may have been raised since.
        .expectExact(ReadMediaLimit.make({ file: tooBig }))
        .resolve(ReadMediaLimit, SpacesMessage.ReadMediaLimit({ file: tooBig, limit: maxMediaBytes }))
        // Nothing is stored: the refusal happens before a byte is read, and it names the limit and the command that raises it.
        .expectNone()
        .expect(Locator.attr('data-spaces-error'))
        .toHaveText(PageMediaText.tooLarge('huge.png', tooBig.size, maxMediaBytes))
        .expect(Locator.attr('data-spaces-error'))
        .toHaveText(/over the 20\.0 MB one media may hold/)
        .expect(Locator.attr('data-spaces-error'))
        .toHaveText(/raise it with `notre config set artifacts\.maxBytes 22020096`/)
        // The raise is one press: to the file's own size, so the same attach then fits.
        .expect(Locator.attr(HintActions.attribute, HintActions.encode({ _tag: 'ConfigSet', key: 'artifacts.maxBytes', value: '22020096' })))
        .toHaveText('Set artifacts.maxBytes')
        .expect(Locator.attr('data-media'))
        .toHaveCount(0)
      assert.strictEqual(
        PageMediaText.tooLarge('x.wav', 1024 * 1024, maxMediaBytes),
        'x.wav is 1.0 MB, over the 20.0 MB one media may hold. Attach a smaller file, or raise it with `notre config set artifacts.maxBytes 1048576`.',
      )
    }),
  )

  it.effect('scene: a limit raised after the panel loaded lets the same file through, and clears the refusal', () =>
    Effect.gen(function* () {
      const file = pngFile('diagram.png', 5000)
      const stored = media({ uri: 'artifact:sha256:d1a9', name: 'diagram.png', size: file.size })
      const scene = yield* opened('Ship the launch.\n', { mediaMaxBytes: 2048 })
      scene
        .click(Locator.attr('data-page-attach'))
        .resolve(HtmlFiles.Pick, { opened: true, files: [file] })
        .resolve(ReadMediaLimit, SpacesMessage.ReadMediaLimit({ file, limit: 2048 }))
        .expect(Locator.attr('data-spaces-error'))
        .toHaveText(/over the 2 KB one media may hold/)
        // The refusal's button set artifacts.maxBytes to 5000; Attach again reads that.
        .click(Locator.attr('data-page-attach'))
        .resolve(HtmlFiles.Pick, { opened: true, files: [file] })
        .resolve(ReadMediaLimit, SpacesMessage.ReadMediaLimit({ file, limit: 5000 }))
        .expectHas(PutMedia.make({ page: 'launch/plan', file }))
        .expect(Locator.attr('data-spaces-error'))
        .toHaveText('')
        .resolve(
          PutMedia,
          SpacesMessage.AttachedMedia({ name: 'diagram.png', text: bodyWith(`![diagram.png](${stored.uri})`), version: 8, rev: 4, media: [stored] }),
        )
        .expect(Locator.attr('data-media', stored.uri))
        .toExist()
    }),
  )

  it.effect('scene: the limit is the artifact store’s configured one, so a file it allows reaches spaces.media.put', () =>
    Effect.gen(function* () {
      // 50 MiB configured (`notre config set artifacts.maxBytes 52428800`): the browser keeps no number of its own.
      const configured = 50 * 1024 * 1024
      const file = pngFile('big.png', 30 * 1024 * 1024)
      const stored = media({ uri: 'artifact:sha256:beef', name: 'big.png', size: file.size })
      const scene = yield* opened('Ship the launch.\n', { mediaMaxBytes: configured })
      scene
        .click(Locator.attr('data-page-attach'))
        .expectHas(HtmlFiles.Pick.make({ multiple: false }))
        .resolve(HtmlFiles.Pick, { opened: true, files: [file] })
        // 30 MiB is over the store's default, never over the one this installation set.
        .expectHas(PutMedia.make({ page: 'launch/plan', file }))
        .expect(Locator.attr('data-spaces-error'))
        .toHaveText('')
        .resolve(PutMedia, SpacesMessage.AttachedMedia({ name: 'big.png', text: bodyWith(`![big.png](${stored.uri})`), version: 8, rev: 4, media: [stored] }))
        .expect(Locator.attr('data-media', stored.uri))
        .toHaveText(/big\.png · image\/png · 30\.0 MB/)
      // A file past the configured limit is still refused, and the words carry the limit the panel read.
      assert.strictEqual(
        PageMediaText.tooLarge('take.wav', 60 * 1024 * 1024, configured),
        'take.wav is 60.0 MB, over the 50.0 MB one media may hold. Attach a smaller file, or raise it with `notre config set artifacts.maxBytes 62914560`.',
      )
    }),
  )

  it.effect('scene: an Attach keeps the typing the page has not saved, and adds the media line under it', () =>
    Effect.gen(function* () {
      const file = pngFile('logo.png')
      const stored = media()
      const scene = yield* opened('Ship the launch.\n')
      const typed = 'Ship the launch.\nAnd tell the team.\n'
      scene
        .type(Locator.attr('data-page-draft'), typed)
        .click(Locator.attr('data-page-attach'))
        .expectHas(HtmlFiles.Pick.make({ multiple: false }))
        .resolve(HtmlFiles.Pick, { opened: true, files: [file] })
        .expectHas(PutMedia.make({ page: 'launch/plan', file }))
        .resolve(PutMedia, SpacesMessage.AttachedMedia({ name: 'logo.png', text: bodyWith(`![logo.png](${stored.uri})`), version: 8, rev: 4, media: [stored] }))
        // The read is the page's whole new text; the box keeps the sentence nobody saved, with the one line the attach added.
        .expect(Locator.attr('data-page-text'))
        .toHaveText(/^Ship the launch\.[\s\S]*logo\.png/)
        .expect(Locator.attr('data-page-draft'))
        .toHaveValue(`${typed}\n![logo.png](${stored.uri})\n`)
        .expect(Locator.attr('data-spaces-notice'))
        .toHaveText(/Attached logo\.png: the page is at revision 4/)
    }),
  )

  it.effect('scene: Remove takes the line out of the draft the person is writing, not out of the saved text', () =>
    Effect.gen(function* () {
      const stored = media()
      const body = bodyWith(`![logo.png](${stored.uri})`)
      const without = 'Ship the launch.\n\nAnd tell the team.\n'
      const scene = yield* opened(body, { media: [stored] })
      scene
        .type(Locator.attr('data-page-draft'), `${body}And tell the team.\n`)
        .click(Locator.attr('data-media-remove', stored.uri))
        .resolve(AskSpaces, SpacesMessage.ClickedRemoveMediaConfirmed())
        // The write carries the draft minus the line: the unsaved sentence is in it, so the save keeps it.
        .expectExact(RemoveMedia.make({ page: 'launch/plan', text: without, baseVersion: 7 }))
        .resolve(RemoveMedia, SpacesMessage.RemovedMedia({ text: without, version: 8, rev: 4, media: [] }))
        .expect(Locator.attr('data-page-draft'))
        .toHaveValue(without)
        .expect(Locator.attr('data-spaces-notice'))
        .toHaveText(/The bytes stay held by the page until the page goes/)
    }),
  )

  it.effect('scene: Remove asks first, then writes the body without the line, and deletes no bytes', () =>
    Effect.gen(function* () {
      const stored = media()
      const body = bodyWith(`![logo.png](${stored.uri})`)
      const scene = yield* opened(body, { media: [stored] })
      scene
        .expect(Locator.attr('data-media'))
        .toHaveCount(1)
        .click(Locator.attr('data-media-remove', stored.uri))
        // One press asks a person, in the page dialog, naming the media; nothing is written yet.
        .expectExact(
          AskSpaces.make({
            kind: 'media',
            title: `Remove ${stored.name} from the page?`,
            body: 'The line that shows it goes; the bytes stay held by the page until the page itself goes.',
            confirmLabel: `Remove ${stored.name}`,
          }),
        )
        .resolve(AskSpaces, SpacesMessage.ClickedRemoveMediaConfirmed())
        .expectHas(RemoveMedia.make({ page: 'launch/plan', text: 'Ship the launch.\n', baseVersion: 7 }))
        .resolve(RemoveMedia, SpacesMessage.RemovedMedia({ text: 'Ship the launch.\n', version: 8, rev: 4, media: [] }))
        .expect(Locator.attr('data-media'))
        .toHaveCount(0)
        .expect(Locator.attr('data-media-empty'))
        .toExist()
        .expect(Locator.attr('data-spaces-notice'))
        .toHaveText(/The bytes stay held by the page until the page goes/)
      // Removing is one body edit: the line goes, the rest of the page and every other line stay.
      assert.strictEqual(PageMediaText.without(body, stored.uri), 'Ship the launch.\n')
      assert.strictEqual(
        PageMediaText.without(`${bodyWith(`![logo.png](${stored.uri})`)}![second](artifact:sha256:ee)\n`, stored.uri),
        'Ship the launch.\n\n![second](artifact:sha256:ee)\n',
      )
    }),
  )

  it.effect('scene: Preview draws the draft as Markdown, with the page media drawn through its read handle', () =>
    Effect.gen(function* () {
      const stored = media()
      const text = bodyWith(`![logo.png](${stored.uri})`, '## Plan\n\nShip it.')
      const scene = yield* opened(text, { media: [stored] })
      scene
        // A body is characters until the reader asks for the preview: the read stays one escaped block.
        .expect(Locator.attr('data-page-preview'))
        .toBeAbsent()
        // The read stays one escaped block: its text is the characters, `![…](artifact:…)` included.
        .expect(Locator.attr('data-page-text'))
        .toHaveText(/## Plan[\s\S]*Ship it\.[\s\S]*!\[logo\.png\]\(artifact:sha256:ab12\)/)
        .click(Locator.attr('data-page-preview-toggle'))
        .expect(Locator.attr('data-page-preview'))
        .toExist()
        .expect(Locator.attr('data-page-preview-toggle'))
        .toHaveAttribute('aria-pressed', 'true')
        // The heading is a heading now, and the media line draws the handle: `artifact:` is not a URL a browser fetches.
        .expect(Locator.attr('data-page-preview'))
        .toHaveText(/Plan[\s\S]*Ship it\./)
        .expect(Locator.attr('data-preview-image'))
        .toHaveAttribute('src', stored.src)
        .click(Locator.attr('data-page-preview-toggle'))
        .expect(Locator.attr('data-page-preview'))
        .toBeAbsent()
        .expect(Locator.attr('data-page-preview-toggle'))
        .toHaveAttribute('aria-pressed', 'false')
    }),
  )

  it.effect('scene: a page with a video draws a player, and a media whose bytes are gone says so', () =>
    Effect.gen(function* () {
      const clip = media({
        uri: 'artifact:sha256:ff99',
        name: 'demo.mp4',
        mediaType: 'video/mp4',
        size: 2 * 1024 * 1024,
        src: '/artifacts/sha256:ff99?token=tok',
      })
      const gone = media({ uri: 'artifact:sha256:0000', name: 'old.png', mediaType: '', size: 0, src: '', missing: true })
      const scene = yield* opened(bodyWith(`![demo.mp4](${clip.uri})![old.png](${gone.uri})`), { media: [clip, gone] })
      scene
        // A video plays from the read handle, which answers `Range`: seeking never downloads the whole file again.
        .expect(Locator.attr('data-media-video'))
        .toHaveAttribute('src', clip.src)
        .expect(Locator.attr('data-media-video'))
        .toHaveAttribute('controls', '')
        .expect(Locator.attr('data-media', gone.uri))
        .toHaveText(/The bytes this line names are gone/)
        .expect(Locator.attr('data-media-thumb'))
        .toBeAbsent()
    }),
  )

  it.effect('the pieces a save or a rewind uses: which media a body names, and which rows it keeps', () =>
    Effect.sync(() => {
      const stored = media()
      const body = `# Plan\n\n![logo.png](${stored.uri})\n\n![logo.png](${stored.uri})\n`
      // One row per media, in body order, however many lines point at it.
      assert.deepStrictEqual(PageMediaText.refs(body), [{ uri: stored.uri, alt: 'logo.png' }])
      assert.deepStrictEqual(PageMediaText.kept(body, [stored, media({ uri: 'artifact:sha256:beef' })]), [stored])
      assert.deepStrictEqual(PageMediaText.kept('nothing here\n', [stored]), [])
      // The preview parses the handle, never the `artifact:` URI a Markdown parser refuses.
      assert.strictEqual(PageMediaText.previewSource(`![a](${stored.uri})`, [stored]), `![a](${stored.src})`)
      assert.strictEqual(PageMediaText.previewSource(`![a](${stored.uri})`, []), '![a]()')
      assert.isDefined(PageMediaText.previewDocument(PageMediaText.previewSource(body, [stored])))
      // A body outside the vocabulary (raw HTML) refuses the preview instead of breaking the panel.
      assert.isUndefined(PageMediaText.previewDocument('<b>bold</b>\n'))
    }),
  )
})
