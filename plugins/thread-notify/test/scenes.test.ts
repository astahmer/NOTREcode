import { assert, describe, it } from '@effect/vitest'
import { SceneIndex } from '@notrecode/ui-scenes/discovery'
import { SceneKernel } from '@notrecode/ui-scenes/kernel'
import { Effect, Option, Schema } from 'effect'
import { ThreadNotice } from '../src/notice-data.ts'
import scenes, { noticeSceneParams, noticeSceneProps } from '../ui/scenes.ts'

const StoredPart = Schema.Struct({
  messageId: Schema.String,
  at: Schema.Number,
  data: Schema.String,
  text: Schema.optionalKey(Schema.String),
})
const decodeParts = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(StoredPart)))
const decodeNotice = Schema.decodeUnknownSync(Schema.fromJsonString(ThreadNotice))
const maybeNotice = Schema.decodeUnknownOption(Schema.fromJsonString(ThreadNotice))

const partsOf = (scene: string) => decodeParts(noticeSceneProps(scene)['parts'])

/** The notice row's scenes (`plugins/thread-notify/ui/scenes.ts`) carry realistic notices and answer no live read. */
describe('the thread notice scenes', () => {
  it('declares all five entry states of the row, and the two cards, through defineScenes', () => {
    assert.deepStrictEqual(SceneIndex.ids([{ file: 'plugins/thread-notify/ui/scenes.ts', scenes }]), [
      'thread-notify-cards',
      'thread-notify-cards-phone',
      'thread-notify-empty',
      'thread-notify-error',
      'thread-notify-loading',
      'thread-notify-phone',
      'thread-notify-populated',
    ])
    assert.deepStrictEqual(
      scenes.scenes.map(each => `${each.id} ${each.state} ${each.viewport}`),
      [
        'thread-notify-populated populated desktop',
        'thread-notify-phone phone phone',
        'thread-notify-empty empty desktop',
        'thread-notify-error error desktop',
        'thread-notify-loading loading desktop',
        'thread-notify-cards populated desktop',
        'thread-notify-cards-phone phone phone',
      ],
    )
    assert.include(scenes.scenes.find(each => each.id === 'thread-notify-loading')?.drawsNothing ?? '', 'row draws nothing')
    assert.throws(() => noticeSceneProps('thread-notify-unknown'), /unknown thread-notify scene/u)
    assert.deepStrictEqual(noticeSceneParams('thread-notify-loading'), { messageId: '', at: '0', data: '', text: '' })
  })

  it.effect('each scene carries the notices, the undecodable part or the empty list its row draws', () =>
    Effect.gen(function* () {
      const populated = partsOf('thread-notify-populated')
      assert.strictEqual(populated.length, 4)
      assert.deepStrictEqual(partsOf('thread-notify-phone'), populated)
      const notices = populated.map(part => decodeNotice(part.data))
      const turns = notices.flatMap(notice => (notice._tag === 'Turn' ? [notice] : []))
      assert.strictEqual(turns.filter(turn => turn.title === 'Fix the parser' && turn.status === 'completed').length, 3)
      const failed = turns.find(turn => turn.title === 'Move the release notes and the changelog generator to the new documentation site')
      assert.strictEqual(failed?.status, 'failed')
      assert.include(failed?.reason ?? '', 'maximum context length')

      const empty = partsOf('thread-notify-empty')
      assert.strictEqual(empty.length, 1)
      const unanswered = decodeNotice(empty[0]?.data ?? '')
      assert.strictEqual(unanswered._tag, 'Turn')
      assert.strictEqual(unanswered._tag === 'Turn' ? unanswered.status : '', 'completed')
      assert.strictEqual(unanswered._tag === 'Turn' ? unanswered.answer : undefined, null)
      assert.strictEqual(unanswered._tag === 'Turn' ? unanswered.reason : undefined, null)

      const error = partsOf('thread-notify-error')
      assert.strictEqual(error.length, 2)
      const errorFailed = decodeNotice(error[0]?.data ?? '')
      assert.strictEqual(errorFailed._tag === 'Turn' ? errorFailed.status : '', 'failed')
      assert.include(errorFailed._tag === 'Turn' ? (errorFailed.reason ?? '') : '', 'maximum context length')
      const raw = error[1]
      assert.isDefined(raw)
      assert.isTrue(Option.isNone(maybeNotice(raw?.data ?? '')))
      assert.include(raw?.text ?? '', '[thread notice]')

      assert.deepStrictEqual(partsOf('thread-notify-loading'), [])
      const populatedScene = scenes.scenes.find(each => each.id === 'thread-notify-populated')
      assert.isDefined(populatedScene)
      const kernel = yield* SceneKernel.make({ scene: populatedScene.id, fixtures: populatedScene.fixtures })
      assert.deepStrictEqual(kernel.refusedCalls(), [])
    }),
  )
})
