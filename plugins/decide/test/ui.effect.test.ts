import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { SelectField, SelectFieldEvents } from '@notrecode/web-plugin/select-field'
import { Effect } from 'effect'
import * as decideUi from '../src/ui-metadata.ts'
import DecisionsIsland, { Decisions, DecisionsMessage, DecisionsNoDeps, decisionsUrl, LoadDecisions, SetJudgeModel } from '../src/ui/decisions.ts'

/**
 * Settings › Decisions (owner round 18, img2): the judge model is a picker over the models this installation calls, and
 * every place that asks the judge is listed, searchable, with its state and a jump to its setting.
 */
const loaded = DecisionsMessage.Loaded({
  callers: [
    {
      id: 'readiness',
      plugin: 'backlog',
      operation: 'backlog.start',
      question: 'Is this backlog item specified enough to start?',
      setting: 'backlog.readinessAdvice',
      active: false,
    },
    { id: 'judge-step', plugin: 'plans', operation: 'plans.start', question: 'Does a Judge step’s condition hold against its evidence?', active: true },
  ],
  models: ['deepseek/deepseek-chat', 'openai/gpt-5-mini'],
  recommended: 'deepseek/deepseek-chat',
  judge: null,
  jev: false,
})

const caller = (id: string) => Locator.attr('data-decision-caller', id)

const opened = Effect.gen(function* () {
  const s = yield* HtmlScene.make(DecisionsNoDeps, {})

  return s.resolve(decisionsUrl.reading, decisionsUrl.defaults).resolve(LoadDecisions, loaded)
})

describe('the Decisions panel', () => {
  it('is a rail panel of the decide plugin drawn by its own island, and is no Settings section any more', () => {
    assert.deepInclude(decideUi.decisionsPanel, {
      _tag: 'PanelKind',
      plugin: 'decide',
      title: 'Decisions',
      rail: true,
      opensIn: 'main',
      source: { _tag: 'Island', module: '@notrecode/decide/ui/decisions' },
    })
    assert.deepStrictEqual(Object.keys(decideUi), ['decisionsPanel'])
    assert.strictEqual(DecisionsIsland.component, Decisions)
  })

  it.effect('draws the shared panel page: the Decisions header above who asks the judge', () =>
    Effect.gen(function* () {
      const s = yield* opened
      s.expect(Locator.attr('data-panel-header', ''))
        .toExist()
        .expect(Locator.inside(Locator.attr('data-panel-header', ''), Locator.text('Decisions')))
        .toExist()
        .expect(caller('plans/judge-step'))
        .toExist()
    }),
  )

  it.effect('scene: names the judge and lists every caller with its state', () =>
    Effect.gen(function* () {
      const s = yield* opened
      s.expect(Locator.attr('data-decisions-answered-by', ''))
        .toHaveText('Answered by a model turn (decide/judge-turn) with deepseek/deepseek-chat.')
        .expect(Locator.attr('data-decisions-count', ''))
        .toHaveText('1 on · 2')
        .expect(Locator.inside(caller('backlog/readiness'), Locator.attr('data-on', 'false')))
        .toHaveText('Off')
        .expect(Locator.inside(caller('plans/judge-step'), Locator.attr('data-on', 'true')))
        .toHaveText('On')
    }),
  )

  it.effect('scene: the search narrows the callers by operation, and Setting opens that one setting', () =>
    Effect.gen(function* () {
      const s = yield* opened
      s.type(Locator.attr('id', 'decisions-callers-search'), 'backlog.start')
        .expectExact(decisionsUrl.save({ q: 'backlog.start' }))
        .resolve(decisionsUrl.writing, undefined)
        .expect(caller('plans/judge-step'))
        .toBeAbsent()
        .click(Locator.attr('data-decision-setting', 'backlog.readinessAdvice'))
        .emitted(IslandEvents.RunCommand({ command: 'settings.section', input: { section: 'general', query: 'backlog.readinessAdvice' } }))
    }),
  )

  it.effect('scene: picking a judge model writes it, and Default takes it back out', () =>
    Effect.gen(function* () {
      const s = yield* opened
      s.childEmit(SelectField, 'decisions-judge-model', SelectFieldEvents.Changed({ value: 'openai/gpt-5-mini' }))
        .expectExact(SetJudgeModel.make({ model: 'openai/gpt-5-mini' }))
        .resolve(SetJudgeModel, DecisionsMessage.Saved())
        .resolve(LoadDecisions, DecisionsMessage.Loaded({ ...loaded, judge: 'openai/gpt-5-mini' }))
        .expect(Locator.attr('data-decisions-answered-by', ''))
        .toHaveText('Answered by a model turn (decide/judge-turn) with openai/gpt-5-mini.')
        .childEmit(SelectField, 'decisions-judge-model', SelectFieldEvents.Changed({ value: '' }))
        .expectExact(SetJudgeModel.make({ model: '' }))
        .resolve(SetJudgeModel, DecisionsMessage.Saved())
        .resolve(LoadDecisions, loaded)
    }),
  )

  it.effect('scene: a link opens the page on its search', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(DecisionsNoDeps, {})
      s.resolve(decisionsUrl.reading, { q: 'backlog.start' })
        .resolve(LoadDecisions, loaded)
        .expect(Locator.attr('id', 'decisions-callers-search'))
        .toHaveValue('backlog.start')
        .expect(caller('plans/judge-step'))
        .toBeAbsent()
    }),
  )
})
