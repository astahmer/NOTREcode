import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { Effect } from 'effect'
import type { Artifact } from '../src/contracts.ts'
import { deliverablesPanel } from '../src/ui-metadata.ts'
import deliverablesIsland, {
  Deliverables,
  DeliverablesEvents,
  DeliverablesMessage,
  DeliverablesNoDeps,
  LoadDeliverables,
  LoadPage,
  LoadPreview,
} from '../src/ui/deliverables.ts'

/**
 * The Deliverables panel (`VISION.md` line 118, "a view of deliverables"): one thread's stored artifacts, newest first,
 * paged by the cursor `artifacts.list` returns, each one previewed as an image, as text, or as a page in the same
 * sandboxed frame the conversation's cards use. It reads `artifacts.list` and `artifacts.get` and nothing else: no
 * `artifacts.put`, no `artifacts.remove`, because deleting a deliverable is a person's decision made in the thread.
 *
 * The two-instance scene is writing-plugins rule 7: each panel reads its own thread, so a second instance never shows
 * the first one's deliverables. Inspiration 14 (a reader's place kept across an update): a refreshed list keeps the open
 * preview and its scroll offset instead of jumping to the top.
 */

/** An artifact id from a short tag: the store's `sha256:<64 hex>` shape, so the rows are the ones the operation returns. */
const digest = (tag: string): string => `sha256:${tag.padEnd(64, '0')}`

const artifact = (tag: string, thread: string, over: Partial<Artifact> = {}): Artifact => {
  const id = digest(tag)
  return {
    id,
    uri: `artifact:${id}`,
    mediaType: 'text/html',
    size: 120,
    name: `${tag}.html`,
    createdAt: 1_700_000_000_000,
    createdBy: { id: 'alice', kind: 'human' },
    thread,
    pinned: false,
    expiresAt: null,
    ...over,
  }
}

/** A preview the panel's own `artifacts.get` read produced: its kind, its text and the read handle's path. */
const preview = (row: Artifact, kind: 'image' | 'text' | 'html' | 'file', text: string | null) => ({
  id: row.id,
  kind,
  name: row.name ?? row.id,
  href: `/artifacts/${encodeURIComponent(row.id)}?token=handle-${row.id.slice(-8)}`,
  src: kind === 'image' ? `data:${row.mediaType};base64,AAAA` : null,
  text,
  truncated: false,
})

const loaded = (thread: string, artifacts: ReadonlyArray<Artifact>, next: string | null, totalBytes = 900) =>
  DeliverablesMessage.Loaded({ thread, artifacts: [...artifacts], next, totalBytes })

describe('Deliverables on Effect UI', () => {
  it.effect('the entry it contributes is a PanelKind whose code is its own island module', () =>
    Effect.sync(() =>
      assert.deepStrictEqual(deliverablesPanel, {
        _tag: 'PanelKind',
        plugin: 'artifacts',
        id: 'deliverables',
        title: 'Deliverables',
        category: 'work',
        description: 'Files agents stored or a message attached, with a preview of each.',
        icon: 'package',
        multiple: true,
        source: { _tag: 'Island', module: '@notrecode/artifacts/ui/deliverables' },
      }),
    ),
  )

  it.effect('the module the layout loads is the component with its reads provided, and its events schema', () =>
    Effect.sync(() => {
      assert.strictEqual(deliverablesIsland.component, Deliverables)
      assert.strictEqual(deliverablesIsland.events, DeliverablesEvents)
      assert.strictEqual(DeliverablesEvents, IslandEvents)
    }),
  )

  it.effect('scene: three deliverables on one thread and one on another, and each panel lists its own, newest first', () =>
    Effect.gen(function* () {
      const older = artifact('a1', 'thread-a', { createdAt: 1_700_000_000_000 })
      const newer = artifact('a2', 'thread-a', { createdAt: 1_700_000_060_000, mediaType: 'image/png', name: 'shot.png' })
      const newest = artifact('a3', 'thread-a', { createdAt: 1_700_000_120_000, mediaType: 'text/plain', name: 'notes.txt' })
      const other = artifact('b1', 'thread-b', { createdAt: 1_700_000_180_000 })

      const one = yield* HtmlScene.make(DeliverablesNoDeps, {})
      const two = yield* HtmlScene.make(DeliverablesNoDeps, {})
      one
        .resolve(LoadDeliverables, loaded('thread-a', [newest, newer, older], 'cursor-2'))
        .expect(Locator.attr('data-deliverables-thread'))
        .toHaveAttribute('data-deliverables-thread', 'thread-a')
        .expect(Locator.attr('data-artifact'))
        .toHaveCount(3)
        // Newest first: the order `artifacts.list` returned, never re-sorted by the panel.
        .expect(Locator.attr('data-deliverables-list'))
        .toHaveText(/notes\.txt[\s\S]*shot\.png[\s\S]*a1\.html/)
        .expect(Locator.text('3 stored, 900 B'))
        .toExist()
      two
        .resolve(LoadDeliverables, loaded('thread-b', [other], null, 12))
        .expect(Locator.attr('data-deliverables-thread'))
        .toHaveAttribute('data-deliverables-thread', 'thread-b')
        .expect(Locator.attr('data-artifact'))
        .toHaveCount(1)
      // The second panel drew none of the first one's rows, and the first kept its own.
      one
        .expect(Locator.attr('data-artifact', digest('b1')))
        .toBeAbsent()
        .expect(Locator.attr('data-artifact', digest('a2')))
        .toExist()
      two.expect(Locator.attr('data-artifact', digest('a2'))).toBeAbsent()
    }),
  )

  it.effect('scene: opening a deliverable reads its bytes, a page asks for the cursor, and an update keeps the reader’s place', () =>
    Effect.gen(function* () {
      const older = artifact('a1', 'thread-a', { createdAt: 1_700_000_000_000 })
      const open = artifact('a2', 'thread-a', {
        createdAt: 1_700_000_060_000,
        mediaType: 'text/plain',
        name: 'notes.txt',
        size: 4_096,
      })
      const newest = artifact('a3', 'thread-a', { createdAt: 1_700_000_120_000 })
      const s = yield* HtmlScene.make(DeliverablesNoDeps, {})
      s.resolve(LoadDeliverables, loaded('thread-a', [newest, open, older], 'cursor-2'))
        .click(Locator.attr('data-deliverable-open', open.id))
        .expectExact(LoadPreview.make({ id: open.id }))
        .resolve(LoadPreview, DeliverablesMessage.LoadedPreview({ preview: preview(open, 'text', '# Notes\n\nFour paragraphs of notes.\n') }))
        .expect(Locator.attr('data-deliverables-preview', open.id))
        .toExist()
        .expect(Locator.attr('data-deliverables-preview-text'))
        .toHaveText(/# Notes\s+Four paragraphs of notes\./)
        // The raw artifact is the read handle `artifacts.get` minted, which `artifacts.open` redeems on the server.
        .expect(Locator.attr('data-deliverable-raw'))
        .toHaveAttribute('href', preview(open, 'text', null).href)
        // The reader scrolls inside the preview; the panel keeps where.
        .fire(Locator.attr('data-deliverables-scroller'), 'scroll', { top: 240, left: 0 })
        .expect(Locator.attr('data-deliverables-scroll'))
        .toHaveAttribute('data-deliverables-scroll', '240')
        // Paging appends the next page and leaves the place alone.
        .click(Locator.attr('data-deliverables-more'))
        .expectExact(LoadPage.make({ thread: 'thread-a', cursor: 'cursor-2' }))
        .resolve(LoadPage, DeliverablesMessage.PageLoaded({ thread: 'thread-a', artifacts: [artifact('a4', 'thread-a')], next: null }))
        .expect(Locator.attr('data-artifact'))
        .toHaveCount(4)
        .expect(Locator.attr('data-deliverables-more'))
        .toBeAbsent()
      // An update to the list (a new deliverable arrived) keeps the open preview, its text and the scroll offset.
      s.subscription(
        'deliverables:"thread-a"',
        DeliverablesMessage.Reloaded({
          thread: 'thread-a',
          artifacts: [artifact('a5', 'thread-a', { createdAt: 1_700_000_180_000 }), newest, open, older],
          next: null,
          totalBytes: 909,
        }),
      )
        .expect(Locator.attr('data-deliverables-preview', open.id))
        .toExist()
        .expect(Locator.attr('data-deliverables-preview-text'))
        .toHaveText(/# Notes\s+Four paragraphs of notes\./)
        .expect(Locator.attr('data-deliverables-scroll'))
        .toHaveAttribute('data-deliverables-scroll', '240')
    }),
  )

  it.effect('scene: an HTML deliverable previews in the sandboxed frame, never as markup in the page', () =>
    Effect.gen(function* () {
      const page = artifact('a1', 'thread-a', { mediaType: 'text/html', name: 'plan.html' })
      const image = artifact('a2', 'thread-a', { mediaType: 'image/png', name: 'shot.png' })
      const s = yield* HtmlScene.make(DeliverablesNoDeps, {})
      s.resolve(LoadDeliverables, loaded('thread-a', [image, page], null))
        .click(Locator.attr('data-deliverable-open', page.id))
        .resolve(LoadPreview, DeliverablesMessage.LoadedPreview({ preview: preview(page, 'html', '<h1>Release plan</h1><script>alert(1)</script>') }))
        .expect(Locator.attr('data-deliverables-frame'))
        .toHaveAttribute('sandbox', 'allow-scripts')
        .expect(Locator.text('<h1>Release plan</h1>'))
        .toBeAbsent()
        // The image is drawn from its authorized handle, which is an `img` and no script.
        .click(Locator.attr('data-deliverable-open', image.id))
        .resolve(LoadPreview, DeliverablesMessage.LoadedPreview({ preview: preview(image, 'image', null) }))
        .expect(Locator.attr('data-deliverables-image'))
        .toHaveAttribute('src', `data:image/png;base64,AAAA`)
    }),
  )

  it.effect('scene: the panel offers no write: no put, no delete, no prune', () =>
    Effect.gen(function* () {
      const row = artifact('a1', 'thread-a')
      const s = yield* HtmlScene.make(DeliverablesNoDeps, {})
      s.resolve(LoadDeliverables, loaded('thread-a', [row], null))
        .expect(Locator.attr('data-deliverable-remove'))
        .toBeAbsent()
        .expect(Locator.attr('data-deliverable-put'))
        .toBeAbsent()
        .expect(Locator.attr('data-deliverables-prune'))
        .toBeAbsent()
        .expect(HtmlLocator.role('button', { name: /delete|remove|prune/i }))
        .toBeAbsent()
      // The one action a row has opens it.
      s.expect(Locator.attr('data-deliverable-open', row.id)).toExist()
    }),
  )
})
