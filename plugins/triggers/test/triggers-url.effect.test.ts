import { assert, describe, it } from '@effect/vitest'
import { Story } from '@effect/ui/testing'
import { Effect } from 'effect'
import { LoadHistory, LoadTriggers, TriggersMessage, TriggersNoDeps, triggersUrl } from '../src/ui/triggers.ts'

/**
 * The Triggers panel owns the open history in the address bar as `p.triggers.trigger` (`PanelUrl`): a link, a reload
 * and Back open that trigger's history again.
 */

describe('the Triggers panel keeps the open history in the URL', () => {
  it.effect('the trigger whose history is open, and Back closing it', () =>
    Effect.gen(function* () {
      const panel = yield* Story.make(TriggersNoDeps, {})
      panel.resolve(triggersUrl.reading, triggersUrl.defaults).resolve(LoadTriggers, TriggersMessage.Loaded({ triggers: [], now: 0 }))
      panel
        .send(TriggersMessage.ClickedHistory({ id: 't-wait' }))
        .expectExact(triggersUrl.save({ trigger: 't-wait' }), LoadHistory.make({ id: 't-wait' }))
        .resolve(triggersUrl.writing, undefined)
      panel.resolve(LoadHistory, TriggersMessage.LoadedHistory({ id: 't-wait', fires: [] }))
      // The same row again closes it, and the address bar names no trigger.
      panel
        .send(TriggersMessage.ClickedHistory({ id: 't-wait' }))
        .expectExact(triggersUrl.save({ trigger: '' }))
        .resolve(triggersUrl.writing, undefined)

      // Back: the address bar names the trigger it named before, and that history is read again.
      panel.send(TriggersMessage.ReadUrl({ trigger: 't-nightly', view: 'live', q: '' })).expectExact(LoadHistory.make({ id: 't-nightly' }))
      panel.resolve(LoadHistory, TriggersMessage.LoadedHistory({ id: 't-nightly', fires: [] }))
      panel.send(TriggersMessage.ReadUrl({ trigger: '', view: 'live', q: '' }))
      assert.strictEqual(panel.model.open, '')

      // A reload boots on the trigger the URL names, and reads its history with the list.
      const reloaded = yield* Story.make(TriggersNoDeps, {})
      reloaded
        .resolve(triggersUrl.reading, { ...triggersUrl.defaults, trigger: 't-wait' })
        .resolve(LoadTriggers, TriggersMessage.Loaded({ triggers: [], now: 0 }))
        .expectExact(LoadHistory.make({ id: 't-wait' }))
      reloaded.resolve(LoadHistory, TriggersMessage.LoadedHistory({ id: 't-wait', fires: [] }))
      assert.strictEqual(reloaded.model.open, 't-wait')

      // The tab and the search are the link's too: Spent and a query come back on a reload.
      const spent = yield* Story.make(TriggersNoDeps, {})
      spent.resolve(triggersUrl.reading, { trigger: '', view: 'spent', q: 'deploy' }).resolve(LoadTriggers, TriggersMessage.Loaded({ triggers: [], now: 0 }))
      assert.strictEqual(spent.model.view, 'spent')
      assert.strictEqual(spent.model.query, 'deploy')
      spent
        .send(TriggersMessage.ClickedView({ view: 'live' }))
        .expectExact(triggersUrl.save({ view: 'live', trigger: '' }, 'push'))
        .resolve(triggersUrl.writing, undefined)
    }),
  )
})
