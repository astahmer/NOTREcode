// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import type { TransportClient } from '@notrecode/transport/client'
import { Effect } from 'effect'
import { SceneKernel } from '@notrecode/web-testing/scenes/kernel'
import { maxBytes } from '@notrecode/threads/web/attachments'
import { restoredFiles } from '@notrecode/threads/web/paste-restore'
import { providePageViews } from './fixtures/page-views.ts'

providePageViews()

/**
 * Owner 2026-12-12: copying a message carries its attachments and annotations, and pasting it into the composer gives them
 * back. The annotations' plugin restores the quoted passages; this is the files, read from the artifact store the message's
 * references name, so the next message carries the picture itself instead of the Markdown that describes it.
 */

const id = `sha256:${'a'.repeat(64)}`
const uri = `artifact:${id}`
const at = 1_700_000_000_000

const artifact = (over: { readonly name: string | null; readonly mediaType: string; readonly size: number }) => ({
  id,
  uri,
  mediaType: over.mediaType,
  size: over.size,
  name: over.name,
  createdAt: at,
  createdBy: { id: 'local', kind: 'human' },
  thread: 't1',
  pinned: true,
  expiresAt: null,
})

const answered = (over: { readonly name: string | null; readonly mediaType: string; readonly size: number; readonly base64: string }) => ({
  ok: true as const,
  output: {
    artifact: artifact(over),
    handle: { token: 'token', path: `/artifacts/${id}?token=token`, expiresAt: at + 300_000 },
    text: null,
    truncated: false,
    base64: over.base64,
    thumbnail: null,
  },
})

type Carried = { readonly uri: string; readonly name: string; readonly mediaType: string; readonly size: number; readonly imageRef?: string }

/** The restore as the composer's command calls it: the page's connection, and the files the copied message named. */
const read = (scene: { readonly client: TransportClient }, files: ReadonlyArray<Carried>) => restoredFiles(scene.client, { files })

describe('the files a copied message brings back', () => {
  it.effect('reads a picture from the artifact the message names, as the pending attachment a picked file becomes', () =>
    Effect.gen(function* () {
      const scene = yield* SceneKernel.make({
        scene: 'paste-restore-picture',
        fixtures: [{ operation: 'artifacts.get', reply: answered({ name: 'shot.png', mediaType: 'image/png', size: 12, base64: 'iVBORw0KGgo=' }) }],
      })
      const restored = yield* read(scene, [{ uri, name: 'shot.png', mediaType: 'image/png', size: 12 }])
      assert.deepStrictEqual(restored, {
        items: [{ name: 'shot.png', mediaType: 'image/png', size: 12, dataUrl: 'data:image/png;base64,iVBORw0KGgo=' }],
        unreadable: [],
      })
    }),
  )

  it.effect('keeps the picture’s @ImageN, so the words the message wrote still point at it', () =>
    Effect.gen(function* () {
      const scene = yield* SceneKernel.make({
        scene: 'paste-restore-named',
        fixtures: [{ operation: 'artifacts.get', reply: answered({ name: 'shot.png', mediaType: 'image/png', size: 12, base64: 'iVBORw0KGgo=' }) }],
      })
      const restored = yield* read(scene, [{ uri, name: 'shot.png', mediaType: 'image/png', size: 12, imageRef: '@Image1' }])
      assert.deepStrictEqual(restored.items, [
        { name: 'shot.png', mediaType: 'image/png', size: 12, dataUrl: 'data:image/png;base64,iVBORw0KGgo=', imageRef: '@Image1' },
      ])
    }),
  )

  it.effect('names a file it could not bring back instead of dropping it, and reads the one it could', () =>
    Effect.gen(function* () {
      const scene = yield* SceneKernel.make({
        scene: 'paste-restore-partial',
        fixtures: [{ operation: 'artifacts.get', reply: answered({ name: null, mediaType: 'text/plain', size: 5, base64: 'aGVsbG8=' }) }],
      })
      const restored = yield* read(scene, [
        { uri, name: '', mediaType: 'text/plain', size: 5 },
        // A message may name a workspace path instead of a stored artifact: only its Markdown reference comes back.
        { uri: 'src/retries.ts', name: 'retries.ts', mediaType: 'text/plain', size: 40 },
      ])
      // A message that named no file name gets the same stand-in a nameless paste does (`readFiles`'s `pasted`).
      assert.deepStrictEqual(restored.items, [{ name: 'pasted', mediaType: 'text/plain', size: 5, dataUrl: 'data:text/plain;base64,aGVsbG8=' }])
      assert.deepStrictEqual(restored.unreadable, ['retries.ts'])
    }),
  )

  it.effect('names every file when the store no longer holds them, as after a prune or from another installation', () =>
    Effect.gen(function* () {
      const scene = yield* SceneKernel.make({ scene: 'paste-restore-gone', fixtures: [] })
      const restored = yield* read(scene, [{ uri, name: 'shot.png', mediaType: 'image/png', size: 12 }])
      assert.deepStrictEqual(restored.items, [])
      assert.deepStrictEqual(restored.unreadable, ['shot.png'])
    }),
  )

  it.effect('leaves a file the store holds over the attachment limit out, naming it', () =>
    Effect.gen(function* () {
      const scene = yield* SceneKernel.make({
        scene: 'paste-restore-too-large',
        fixtures: [{ operation: 'artifacts.get', reply: answered({ name: 'huge.png', mediaType: 'image/png', size: maxBytes + 1, base64: 'AA==' }) }],
      })
      const restored = yield* read(scene, [{ uri, name: 'huge.png', mediaType: 'image/png', size: maxBytes + 1 }])
      assert.deepStrictEqual(restored.items, [])
      assert.deepStrictEqual(restored.unreadable, ['huge.png'])
    }),
  )
})
