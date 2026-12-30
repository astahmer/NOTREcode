import { assert, describe, it } from '@effect/vitest'
import { fsReadImage } from '@notrecode/tools-core/contracts'
import { Effect } from 'effect'
import { SceneIndex } from '@notrecode/ui-scenes/discovery'
import { SceneKernel } from '@notrecode/ui-scenes/kernel'
import { messagesList } from '@notrecode/threads/contracts'
import { artifactsGet, artifactsMedia, artifactsPageErrorsGet } from '../src/contracts.ts'
import scenes from '../ui/scenes.ts'

/** The Media panel's scenes (`plugins/artifacts/ui/scenes.ts`) answer its reads through their Schemas. */
const kernelFor = (id: string) => {
  const found = scenes.scenes.find(each => each.id === id)
  assert.isDefined(found, `scene ${id} is declared`)
  return Effect.runSync(SceneKernel.make({ scene: id, fixtures: found.fixtures }))
}

describe('the Media panel scenes', () => {
  it('declares the entry states, a phone viewport and the all-threads panel', () => {
    assert.deepStrictEqual(SceneIndex.ids([{ file: 'plugins/artifacts/ui/scenes.ts', scenes }]), [
      'artifacts-block-phone',
      'artifacts-block-table',
      'artifacts-card-diagram',
      'artifacts-card-errors',
      'artifacts-card-errors-phone',
      'artifacts-card-page',
      'artifacts-card-phone',
      'artifacts-empty',
      'artifacts-error',
      'artifacts-files-many',
      'artifacts-files-one',
      'artifacts-files-phone',
      'artifacts-loading',
      'artifacts-phone',
      'artifacts-populated',
      'artifacts-populated-all',
      'artifacts-preview-error',
      'artifacts-preview-none',
      'artifacts-preview-phone',
      'artifacts-preview-readme',
      'artifacts-preview-table',
      'artifacts-preview-table-phone',
    ])
  })

  it.effect('the populated scene decodes as artifacts.media: a busy day, a before/after pair, a page, a file and a named image', () =>
    Effect.gen(function* () {
      const kernel = kernelFor('artifacts-populated')
      const page = yield* kernel.client.invoke(artifactsMedia, { thread: 't1', limit: 2000 })
      assert.isAbove(page.items.length, 24, 'enough on one day for hour dividers')
      assert.deepStrictEqual(
        page.items.filter(item => item.pair !== null).map(item => item.pair),
        ['after', 'before'],
      )
      assert.deepStrictEqual([...new Set(page.items.map(item => item.kind))].toSorted(), ['card', 'file', 'screenshot'])
      const named = yield* kernel.client.invoke(fsReadImage, { path: 'docs/shots/mobile-nav.png', thread: 't1' })
      assert.strictEqual(named.mediaType, 'image/png')
      assert.deepStrictEqual(kernel.refusedCalls(), [])
    }),
  )

  it.effect('the card scenes decode as messages.list and artifacts.get: the tool result names the stored page or diagram', () =>
    Effect.gen(function* () {
      for (const [scene, mediaType] of [
        ['artifacts-card-page', 'text/html'],
        ['artifacts-card-diagram', 'text/vnd.mermaid'],
        ['artifacts-card-phone', 'text/html'],
      ] as const) {
        const kernel = kernelFor(scene)
        const page = yield* kernel.client.invoke(messagesList, { thread: 't1', order: 'desc', limit: 200 })
        const result = page.messages.flatMap(message => message.parts).find(part => part._tag === 'ToolResult')
        assert.strictEqual(result?._tag, 'ToolResult')
        const read = yield* kernel.client.invoke(artifactsGet, { id: `sha256:${'c'.repeat(64)}`, include: 'text', maxChars: 200_000 })
        assert.strictEqual(read.artifact.mediaType, mediaType)
        assert.isNotNull(read.text)
        assert.deepStrictEqual(kernel.refusedCalls(), [])
      }
    }),
  )

  it.effect('the page errors scenes decode as artifacts.pageErrors.get: the card reads a count and the reports behind it', () =>
    Effect.gen(function* () {
      for (const scene of ['artifacts-card-errors', 'artifacts-card-errors-phone']) {
        const kernel = kernelFor(scene)
        const read = yield* kernel.client.invoke(artifactsPageErrorsGet, { thread: 't1', artifact: `sha256:${'c'.repeat(64)}` })
        assert.strictEqual(read.count, 2, 'two different faults, one of them twice')
        assert.deepStrictEqual(
          read.lines.map(line => line.kind),
          ['rejection', 'error'],
        )
        assert.deepStrictEqual(kernel.refusedCalls(), [])
      }
    }),
  )
})
