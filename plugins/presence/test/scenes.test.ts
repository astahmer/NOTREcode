import { assert, describe, it } from '@effect/vitest'
import { Schema } from 'effect'
import { SceneIndex } from '@notrecode/ui-scenes/discovery'
import { WatchAnswer } from '../src/contracts/heartbeat.ts'
import scenes from '../ui/scenes.ts'

/** The watching chip's scenes (`plugins/presence/ui/scenes.ts`) answer `presence.watch` through its Schema. */
describe('the watching chip scenes', () => {
  it('declares the entry states plus a phone viewport, each named for the plugin', () => {
    assert.deepStrictEqual(SceneIndex.ids([{ file: 'plugins/presence/ui/scenes.ts', scenes }]), [
      'presence-empty',
      'presence-error',
      'presence-loading',
      'presence-phone',
      'presence-populated',
    ])
  })

  it('every heartbeat answer decodes as presence.watch, and the populated one has an agent waiting for approval', () => {
    const answers = scenes.scenes.flatMap(scene =>
      scene.fixtures.flatMap(fixture => (fixture.operation === 'presence.watch' && fixture.reply.ok ? [fixture.reply.output] : [])),
    )
    const decoded = answers.map(answer => Schema.decodeUnknownSync(WatchAnswer)(answer))
    assert.isTrue(decoded.some(answer => answer.watchers.some(watcher => watcher.activity === 'waiting-approval')))
  })
})
