import { assert, describe, it } from '@effect/vitest'
import { Effect, Stream } from 'effect'
import { recording } from '../src/web/page-recorder.ts'
import { frameOf, pageWatch } from '../src/web/page-stall.ts'

describe('page stall recorder', () => {
  it.effect('off never starts the worker or its heartbeat', () =>
    Effect.gen(function* () {
      let starts = 0
      yield* Stream.runDrain(
        recording(false, () => {
          starts++
          return () => undefined
        }),
      )
      assert.equal(starts, 0)
    }),
  )

  it('records once after five unanswered seconds, ignoring a gap in both clocks', () => {
    const watch = pageWatch()
    watch.answer(100)
    assert.isFalse(watch.tick(60000))
    watch.answer(60100)
    for (const second of [61, 62, 63, 64, 65]) assert.isFalse(watch.tick(second * 1000))
    assert.isTrue(watch.tick(66000))
    assert.isFalse(watch.tick(67000))
    watch.answer(67100)
    for (const second of [68, 69, 70, 71, 72]) assert.isFalse(watch.tick(second * 1000))
    assert.isTrue(watch.tick(73000))
  })

  it('keeps only a bundled script name and identifier from the longest script', () => {
    const origin = 'https://local.invalid'
    const script = { duration: 90, sourceURL: origin + '/assets/boot-A123.js?secret=hidden', sourceFunctionName: 'render' }
    assert.deepEqual(frameOf({ duration: 112, scripts: [script, { ...script, duration: 1, sourceFunctionName: 'other' }] }, origin), {
      ms: 112,
      script: 'boot-A123.js',
      fn: 'render',
    })
    for (const sourceURL of ['https://else.invalid/assets/private.js', origin + '/thread/private.js', origin + '/assets/user/private.js']) {
      assert.deepEqual(frameOf({ duration: 112, scripts: [{ ...script, sourceURL }] }, origin), { ms: 112, script: '', fn: '' })
    }
    assert.equal(frameOf({ duration: 112, scripts: [{ ...script, sourceFunctionName: 'message content' }] }, origin).fn, '')
  })
})
