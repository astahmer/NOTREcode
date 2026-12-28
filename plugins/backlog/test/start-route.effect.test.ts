// @vitest-environment happy-dom
import { Component } from '@effect/ui'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, it } from '@effect/vitest'
import { ModelPicker } from '@notrecode/models/ui/picker'
import { ProjectPicker, ProjectPickerEvents } from '@notrecode/threads/project-picker'
import { IslandEvents } from '@notrecode/web-plugin'
import { Effect } from 'effect'
import { LoadStartChoices, RememberStartRoute, StartRouteEvents, StartRouteMessage, StartRouteNoDeps } from '../src/ui/start-route.ts'

const noPick = { agent: '', model: '', effort: '', account: '', accountName: '' }
const confirm = Locator.attr('id', 'backlog-start-confirm-x2ct')
const runs = Locator.attr('id', 'backlog-start-runs-x2ct')

const prefill = { agent: 'default', model: 'openai/gpt-6', effort: 'high', account: 'openai-key', accountName: 'OpenAI key' }

/** What the composer's picker reports for a pick. */
const applied = (pick: typeof noPick) => IslandEvents.RunCommand({ command: 'picker.applied', input: { ...pick } })

describe('what a backlog item’s Start agent runs on', () => {
  it.effect('with nothing picked before, Start waits for a pick in the composer’s picker, and starts on exactly that', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(StartRouteNoDeps, { item: 'x2ct' })
      s.resolve(LoadStartChoices, StartRouteMessage.Loaded({ prefill: noPick, unpicked: '', chains: [] }))
        .expect(confirm)
        .toBeDisabled()
        .expect(runs)
        .toHaveText('Pick a model to start.')
      const pick = { agent: 'codex', model: 'codex/gpt-6-sol', effort: '', account: 'codex-work', accountName: 'Codex Work' }
      s.childEmit(ModelPicker, 'picker-x2ct', applied(pick)).expect(runs).toHaveText('Runs codex/gpt-6-sol on Codex Work.')
      const route = { model: 'codex/gpt-6-sol', account: 'codex-work', effort: null, pickedBy: 'person' as const }
      s.click(confirm)
        .expectExact(RememberStartRoute.make({ pick, unpicked: '' }))
        .emitted(StartRouteEvents.Chose({ route }))
        .resolve(RememberStartRoute, Component.noop)
    }),
  )

  it.effect('starts from the prefill with its account and effort, and names the models a failure moves to', () =>
    Effect.gen(function* () {
      const prefill = { agent: 'default', model: 'openai/gpt-6', effort: 'high', account: 'openai-key', accountName: 'OpenAI key' }
      const s = yield* HtmlScene.make(StartRouteNoDeps, { item: 'x2ct' })
      s.resolve(LoadStartChoices, StartRouteMessage.Loaded({ prefill, unpicked: '', chains: [['openai/gpt-6', 'anthropic/claude-opus-5-5']] }))
        .expect(runs)
        .toHaveText('Runs openai/gpt-6 on OpenAI key at high effort, then anthropic/claude-opus-5-5.')
        .click(confirm)
        .expectExact(RememberStartRoute.make({ pick: prefill, unpicked: '' }))
        .emitted(StartRouteEvents.Chose({ route: { model: 'openai/gpt-6', account: 'openai-key', effort: 'high', pickedBy: 'person' } }))
        .resolve(RememberStartRoute, Component.noop)
    }),
  )

  it.effect('an account the default names that nobody picked stays unpicked until the person picks another one', () =>
    Effect.gen(function* () {
      const loaded = StartRouteMessage.Loaded({ prefill, unpicked: 'openai-key', chains: [] })
      const untouched = yield* HtmlScene.make(StartRouteNoDeps, { item: 'x2ct' })
      untouched
        .resolve(LoadStartChoices, loaded)
        .click(confirm)
        .expectExact(RememberStartRoute.make({ pick: prefill, unpicked: 'openai-key' }))
        .emitted(StartRouteEvents.Chose({ route: { model: 'openai/gpt-6', account: 'openai-key', effort: 'high' } }))
        .resolve(RememberStartRoute, Component.noop)

      const other = { ...prefill, account: 'openai-work', accountName: 'OpenAI work' }
      const changed = yield* HtmlScene.make(StartRouteNoDeps, { item: 'x2ct' })
      changed
        .resolve(LoadStartChoices, loaded)
        .childEmit(ModelPicker, 'picker-x2ct', applied(other))
        .click(confirm)
        .emitted(StartRouteEvents.Chose({ route: { model: 'openai/gpt-6', account: 'openai-work', effort: 'high', pickedBy: 'person' } }))
        .resolve(RememberStartRoute, Component.noop)

      const back = yield* HtmlScene.make(StartRouteNoDeps, { item: 'x2ct' })
      back
        .resolve(LoadStartChoices, loaded)
        .childEmit(ModelPicker, 'picker-x2ct', applied(other))
        .childEmit(ModelPicker, 'picker-x2ct', applied(prefill))
        .click(confirm)
        .expectExact(RememberStartRoute.make({ pick: prefill, unpicked: '' }))
        .emitted(StartRouteEvents.Chose({ route: { model: 'openai/gpt-6', account: 'openai-key', effort: 'high', pickedBy: 'person' } }))
        .resolve(RememberStartRoute, Component.noop)
    }),
  )

  // Owner ask ask00055: the picks bar's sheet says how many threads start, before anything runs.
  it.effect('a sheet for a pick says how many threads it makes, in the words the person reads before Start', () =>
    Effect.gen(function* () {
      const each = yield* HtmlScene.make(StartRouteNoDeps, { item: 'picked', picked: 2, mode: 'each' })
      each
        .resolve(LoadStartChoices, StartRouteMessage.Loaded({ prefill, unpicked: '', chains: [] }))
        .expect(Locator.attr('id', 'backlog-start-threads-picked'))
        .toHaveText('Starts 2 threads, one for each item.')
        .expect(Locator.attr('id', 'backlog-start-project-picked'))
        .toBeAbsent()
        .expect(Locator.attr('id', 'backlog-start-confirm-picked'))
        .toBeDisabled(false)
      const one = yield* HtmlScene.make(StartRouteNoDeps, { item: 'picked', picked: 2, mode: 'one' })
      one
        .resolve(LoadStartChoices, StartRouteMessage.Loaded({ prefill, unpicked: '', chains: [] }))
        .expect(Locator.attr('id', 'backlog-start-threads-picked'))
        .toHaveText('Starts one thread for 2 items.')
        .expect(Locator.attr('id', 'backlog-start-confirm-picked'))
        .toBeDisabled(false)
    }),
  )

  // Owner ask ask00055: picked items in different projects get a thread in the project the person names, never one guessed.
  it.effect('the one thread for items of different projects waits for the project, and passes the pick on', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(StartRouteNoDeps, { item: 'picked', picked: 2, mode: 'one', disagree: true, project: '' })
      s.resolve(LoadStartChoices, StartRouteMessage.Loaded({ prefill, unpicked: '', chains: [] }))
        .expect(Locator.attr('id', 'backlog-start-project-picked'))
        .toHaveText('These items are in different projects: pick the project the one thread runs in.')
        // No thread starts in a project nobody named: Start waits for the pick.
        .expect(Locator.attr('id', 'backlog-start-confirm-picked'))
        .toBeDisabled()
        .childEmit(ProjectPicker, 'start-project', ProjectPickerEvents.Chose({ project: '/work/app' }))
        .emitted(StartRouteEvents.ProjectChose({ project: '/work/app' }))
    }),
  )

  // The reviewer's find: the picker went away as soon as it was answered, so the person neither saw nor could change the
  // project the one thread runs in.
  it.effect('the one thread keeps its project picker once answered, showing the project and taking another', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(StartRouteNoDeps, { item: 'picked', picked: 2, mode: 'one', disagree: true, project: '/work/app' })
      s.resolve(LoadStartChoices, StartRouteMessage.Loaded({ prefill, unpicked: '', chains: [] }))
        .expect(Locator.attr('id', 'backlog-start-confirm-picked'))
        .toBeDisabled(false)
        // The picker is still there with the answer, so the choice reads back and another one replaces it; it names the
        // project itself, so the sheet draws no line above it that would say the same thing twice.
        .expect(Locator.attr('id', 'backlog-start-project-picked'))
        .toBeAbsent()
        .childEmit(ProjectPicker, 'start-project', ProjectPickerEvents.Chose({ project: '/work/lib' }))
        .emitted(StartRouteEvents.ProjectChose({ project: '/work/lib' }))
    }),
  )

  // The one-thread sheet names the project its thread runs in, whether the person named it or the items already agree.
  it.effect('the one thread for items in one project names that project', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(StartRouteNoDeps, { item: 'picked', picked: 2, mode: 'one', disagree: false, project: '/work/app' })
      s.resolve(LoadStartChoices, StartRouteMessage.Loaded({ prefill, unpicked: '', chains: [] }))
        // The picker's own words: the folder's name, its whole path as the line's tip.
        .expect(Locator.attr('id', 'backlog-start-project-picked'))
        .toHaveText('Runs in app.')
      s.expect(Locator.attr('id', 'backlog-start-project-picked')).toHaveAttribute('data-tip', '/work/app')
      s.expect(Locator.attr('id', 'backlog-start-confirm-picked')).toBeDisabled(false)
      // Items in no project start in the folder the page is in, as one item's own start does.
      const loose = yield* HtmlScene.make(StartRouteNoDeps, { item: 'picked', picked: 1, mode: 'one', disagree: false, project: '' })
      loose
        .resolve(LoadStartChoices, StartRouteMessage.Loaded({ prefill, unpicked: '', chains: [] }))
        .expect(Locator.attr('id', 'backlog-start-project-picked'))
        .toHaveText('Runs in the folder this page is in.')
    }),
  )

  it.effect('what else the picker asks of the page is passed on, never taken as a pick', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(StartRouteNoDeps, { item: 'x2ct' })
      s.resolve(LoadStartChoices, StartRouteMessage.Loaded({ prefill: noPick, unpicked: '', chains: [] }))
      const asked = IslandEvents.RunCommand({ command: 'settings.section', input: { section: 'plugin:ai-accounts.accounts' } })
      s.childEmit(ModelPicker, 'picker-x2ct', asked)
        .emitted(StartRouteEvents.PageAsked({ event: asked }))
        .expect(confirm)
        .toBeDisabled()
    }),
  )
})
