// @vitest-environment happy-dom
import { assert, it } from '@effect/vitest'
import { openThread, ThreadViewMessage, ThreadViewPart } from '../src/ui/thread-view-part.ts'

it('a second tab does not offer Send again while the first is still uploading files', () => {
  const threadId = 'ry4cn8vb'
  const open = () => openThread(ThreadViewPart.init().model, threadId, 'Login', undefined)
  const first = open()
  const second = open()
  const picture = { name: 'shot.png', mediaType: 'image/png', size: 70, dataUrl: 'data:image/png;base64,AAAA', imageRef: '@Image1' }
  const { model } = ThreadViewPart.update({ ...first, draft: 'look at these', pending: [picture, picture] }, ThreadViewMessage.Submitted({}))
  const id = model.ownSend?.key ?? ''
  assert.isNotEmpty(id)
  const progress = ThreadViewPart.update(model, ThreadViewMessage.Uploading({ key: id, done: 1, total: 2 }))
  assert.deepStrictEqual(progress.model.queuing[0]?.uploading, { done: 1, total: 2 })

  const other = ThreadViewPart.update(second, ThreadViewMessage.QueueOutboxChanged({ threadId }))
  assert.deepStrictEqual(other.model.queuing[0]?.uploading, { done: 1, total: 2 })
  // Unconfirmed.look releases a missing result once ten seconds have elapsed since the press.
  const result = ThreadViewPart.update(other.model, ThreadViewMessage.QueueLooked({ threadId, id, state: 'missing' }))
  assert.deepStrictEqual(
    result.model.queuing.map(entry => entry.id),
    [id],
  )
  assert.strictEqual(result.model.queuing[0]?.state, 'checking')

  ThreadViewPart.update(progress.model, ThreadViewMessage.Uploading({ key: id, done: 2, total: 2 }))
  const finished = ThreadViewPart.update(result.model, ThreadViewMessage.QueueOutboxChanged({ threadId }))
  assert.isNull(finished.model.queuing[0]?.uploading)
  const missing = ThreadViewPart.update(finished.model, ThreadViewMessage.QueueLooked({ threadId, id, state: 'missing' }))
  assert.strictEqual(missing.model.queuing[0]?.state, 'unconfirmed')
  ThreadViewPart.update(missing.model, ThreadViewMessage.QueueLooked({ threadId, id, state: 'posted' }))
})
