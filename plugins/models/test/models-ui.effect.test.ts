import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator, Story } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import type { ModelInfo, ModelRecommendation } from '../src/contracts.ts'
import { Effect } from 'effect'
import { LoadLimits, LoadModels, LoadRecommend, ModelsMessage, ModelsNoDeps, RefreshCatalog } from '../src/ui/models.ts'
import Island, { Models } from '../src/ui/models.ts'
import { modelsSettingsSection } from '../src/ui-metadata.ts'

/**
 * Models (`plans/work/ui-parity.md` §4.10, `plans/work/ui-parity.md` W4): `models.recommend` says which model a turn would
 * use and why, `models.list` names every model an installed provider offers with its price and whether an account pays
 * for it, and `models.limits` answers one model's context window from the catalog. `models.catalog.refresh` is the
 * section's one write: it re-reads the catalog and names what it carried, and it never picks a model. Fixed data here.
 */

const model = (id: string, over: Partial<ModelInfo> = {}): ModelInfo => ({
  id,
  provider: 'anthropic',
  available: true,
  price: { inputPerMillion: 3_000_000, outputPerMillion: 15_000_000 },
  ...over,
})

const recommendation = (over: Partial<ModelRecommendation> = {}): ModelRecommendation => ({
  recommended: 'anthropic/claude-haiku-4',
  choices: ['anthropic/claude-haiku-4', 'anthropic/claude-sonnet-4'],
  fallback: false,
  usable: true,
  reason: 'The cheapest model an account pays for.',
  ...over,
})

const button = (name: string) => HtmlLocator.role('button', { name })
const inRow = (id: string, locator: Locator.Locator) => Locator.inside(Locator.attr('data-model', id), locator)
const byId = (id: string) => Locator.attr('id', id)
const loaded = (models: ReadonlyArray<ModelInfo>) => ModelsMessage.Loaded({ models: [...models] })
const listFailure = 'ModelsPluginFailure: the provider list could not be read — check plugins.builtin.models'
const recommendFailure = 'ModelsPluginFailure: the recommendation could not be read — check plugins.builtin.models'

describe('Models on Effect UI', () => {
  // Owner 2026-12-11: a change saved in one place shows everywhere at once. Enabling an account elsewhere left this list
  // on the models it paid for at mount.
  it.effect('scene: an account or a model setting written anywhere reads the list and the recommendation again', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ModelsNoDeps, {})
      s.resolve(LoadModels, loaded([])).resolve(LoadRecommend, ModelsMessage.LoadedRecommend({ recommendation: recommendation() }))
      assert.include(s.subscriptions, 'changes')
      s.subscription('changes', ModelsMessage.Changed())
        .resolve(LoadModels, loaded([model('anthropic/claude-sonnet-4')]))
        .resolve(LoadRecommend, ModelsMessage.LoadedRecommend({ recommendation: recommendation() }))
        .expect(Locator.attr('data-model', 'anthropic/claude-sonnet-4'))
        .toExist()
    }),
  )

  it.effect('scene: a failed read shows why as an alert, and no empty state claims there is nothing', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ModelsNoDeps, {})
      s.resolve(LoadModels, ModelsMessage.FailedList({ message: listFailure }))
        .resolve(LoadRecommend, ModelsMessage.FailedRecommend({ message: recommendFailure }))
        .expect(byId('models-error'))
        .toHaveText(listFailure)
        .expect(byId('models-recommend-error'))
        .toHaveText(recommendFailure)
        .expect(Locator.text('No model offered yet: add an account in Settings › Accounts.'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: with no model it says so and names the next step, and the recommendation says which model and why', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ModelsNoDeps, {})
      s.resolve(LoadModels, loaded([]))
        .expect(Locator.text('No model offered yet: add an account in Settings › Accounts.'))
        .toExist()
        .resolve(LoadRecommend, ModelsMessage.LoadedRecommend({ recommendation: recommendation({ fallback: true, usable: false, recommended: 'scripted' }) }))
        .expect(Locator.attr('data-models-recommend', 'scripted'))
        .toExist()
        .expect(Locator.text('Recommended: scripted — a fallback: it answers without a provider.'))
        .toExist()
        .expect(Locator.text('Nothing can answer a turn yet.'))
        .toExist()
    }),
  )

  it.effect('story: with no account the section is a guided empty state whose Add account opens the AI accounts panel', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ModelsNoDeps, {})
      s.resolve(LoadModels, loaded([]))
        .resolve(
          LoadRecommend,
          ModelsMessage.LoadedRecommend({
            recommendation: recommendation({ recommended: null, choices: [], fallback: true, usable: false, reason: 'no model account is configured' }),
          }),
        )
        .expect(Locator.attr('data-models-no-account', ''))
        .toExist()
        .expect(Locator.text('No AI account added'))
        .toExist()
        .expect(Locator.attr('data-models-recommend'))
        .toBeAbsent()
        .expect(Locator.attr('data-models-empty', ''))
        .toBeAbsent()
        .click(button('Add account'))
        .emitted(Island.events.OpenPanel({ kind: 'ai-accounts', params: {} }))
    }),
  )

  it.effect('scene: a row names its provider, whether an account pays for it and its price, and Check limits asks the catalog', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ModelsNoDeps, {})
      s.resolve(
        LoadModels,
        loaded([model('anthropic/claude-sonnet-4'), model('openai/gpt-5', { provider: 'openai', available: false, price: null, vision: true })]),
      )
        .resolve(LoadRecommend, ModelsMessage.LoadedRecommend({ recommendation: recommendation() }))
        .expect(inRow('anthropic/claude-sonnet-4', Locator.text('anthropic · ready')))
        .toExist()
        .expect(inRow('anthropic/claude-sonnet-4', Locator.text('$3.00/M in · $15.00/M out')))
        .toExist()
        .expect(inRow('openai/gpt-5', Locator.text('openai · no account')))
        .toExist()
        .expect(inRow('openai/gpt-5', Locator.text('price unknown')))
        .toExist()
        .expect(inRow('openai/gpt-5', Locator.text('vision')))
        .toExist()
        .click(inRow('openai/gpt-5', button('Check limits')))
        .expectExact(LoadLimits.make({ model: 'openai/gpt-5' }))
        .resolve(LoadLimits, ModelsMessage.LoadedLimits({ model: 'openai/gpt-5', limits: { contextWindow: 400_000, maxOutputTokens: 128_000 } }))
        .expect(Locator.attr('data-model-limits', 'openai/gpt-5'))
        .toHaveText('400000 tokens in · 128000 tokens out')
        .click(inRow('anthropic/claude-sonnet-4', button('Check limits')))
        .expectExact(LoadLimits.make({ model: 'anthropic/claude-sonnet-4' }))
        .resolve(LoadLimits, ModelsMessage.LoadedLimits({ model: 'anthropic/claude-sonnet-4', limits: null }))
        .expect(Locator.attr('data-model-limits', 'anthropic/claude-sonnet-4'))
        .toHaveText('The model catalog does not know this model.')
    }),
  )

  it.effect('scene: a failed recommendation leaves the model list reading, and says why in its own place', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ModelsNoDeps, {})
      // The recommendation is a second read: its refusal says nothing about the list, which has not answered yet.
      s.resolve(LoadRecommend, ModelsMessage.FailedRecommend({ message: recommendFailure }))
        .expect(Locator.attr('data-models-loading', ''))
        .toExist()
        .expect(byId('models-recommend-error'))
        .toHaveText(recommendFailure)
        .expect(Locator.inside(byId('models-error'), HtmlLocator.role('alert')))
        .toBeAbsent()
        .resolve(LoadModels, loaded([]))
        .expect(Locator.attr('data-models-empty', ''))
        .toExist()
        .expect(byId('models-recommend-error'))
        .toHaveText(recommendFailure)
    }),
  )

  it.effect('scene: a recommendation success cannot erase a failed model list', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ModelsNoDeps, {})
      s.resolve(LoadModels, ModelsMessage.FailedList({ message: listFailure }))
        .resolve(LoadRecommend, ModelsMessage.LoadedRecommend({ recommendation: recommendation() }))
        .expect(byId('models-error'))
        .toHaveText(listFailure)
        .expect(Locator.attr('data-models-empty', ''))
        .toBeAbsent()
    }),
  )

  it.effect('scene: each read keeps its own busy state, and the panel is busy while any read runs', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ModelsNoDeps, {})
      s.expect(byId('models-panel'))
        .toHaveAttribute('aria-busy', 'true')
        .resolve(LoadRecommend, ModelsMessage.LoadedRecommend({ recommendation: recommendation() }))
        .expect(button('Recommend again'))
        .toBeDisabled(false)
        .expect(button('Read again'))
        .toBeDisabled(true)
        .expect(byId('models-panel'))
        .toHaveAttribute('aria-busy', 'true')
        .resolve(LoadModels, loaded([]))
        .expect(byId('models-panel'))
        .toHaveAttribute('aria-busy', 'false')
        .expect(button('Read again'))
        .toBeDisabled(false)
    }),
  )

  it.effect('story: Recommend again re-reads the recommendation, never writing a model choice', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ModelsNoDeps, {})
      s.resolve(LoadModels, loaded([model('anthropic/claude-sonnet-4')]))
      s.resolve(LoadRecommend, ModelsMessage.LoadedRecommend({ recommendation: recommendation() }))
      assert.isEmpty(s.pending)
      assert.strictEqual(s.model.recommendation?.recommended, 'anthropic/claude-haiku-4')
      s.send(ModelsMessage.ClickedRecommend()).expectExact(LoadRecommend)
      s.resolve(LoadRecommend, ModelsMessage.LoadedRecommend({ recommendation: recommendation({ recommended: 'anthropic/claude-sonnet-4' }) }))
      assert.strictEqual(s.model.recommendation?.recommended, 'anthropic/claude-sonnet-4')
      // The panel writes nothing: the only Commands it can run are reads.
      s.send(ModelsMessage.ClickedReload()).expectExact(LoadModels)
      s.resolve(LoadModels, loaded([model('anthropic/claude-haiku-4'), model('anthropic/claude-sonnet-4')]))
      assert.strictEqual(s.model.models.length, 2)
    }),
  )

  it.effect('story: Refresh catalog runs models.catalog.refresh, names the counts, then reads the list again', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ModelsNoDeps, {})
      s.resolve(LoadModels, loaded([model('anthropic/claude-sonnet-4')]))
        .resolve(LoadRecommend, ModelsMessage.LoadedRecommend({ recommendation: recommendation() }))
        .click(button('Refresh catalog'))
        .expectExact(RefreshCatalog)
        // The catalog answered: the notice names what it carried, and the list reads again so the rows show its limits.
        .resolve(RefreshCatalog, ModelsMessage.RefreshedCatalog({ refresh: { models: 412, skipped: 3, fetchedAt: 1, source: 'sqlite' } }))
        .expect(byId('models-catalog-notice'))
        .toHaveText('Catalog read: 412 models, 3 skipped.')
        .expectExact(LoadModels)
        .resolve(LoadModels, loaded([model('anthropic/claude-sonnet-4', { price: { inputPerMillion: 1_000_000, outputPerMillion: 5_000_000 } })]))
        .expect(inRow('anthropic/claude-sonnet-4', Locator.text('$1.00/M in · $5.00/M out')))
        .toExist()
        .expect(byId('models-panel'))
        .toHaveAttribute('aria-busy', 'false')
    }),
  )

  it.effect('scene: a refused refresh says why in its own place and leaves the list', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ModelsNoDeps, {})
      s.resolve(LoadModels, loaded([model('anthropic/claude-sonnet-4')]))
        .resolve(LoadRecommend, ModelsMessage.LoadedRecommend({ recommendation: recommendation() }))
        .click(button('Refresh catalog'))
        .expectExact(RefreshCatalog)
        .resolve(RefreshCatalog, ModelsMessage.FailedRefreshCatalog({ message: 'CatalogRefreshFailed: models.dev did not answer' }))
        .expect(byId('models-catalog-error'))
        .toHaveText('CatalogRefreshFailed: models.dev did not answer')
        .expect(inRow('anthropic/claude-sonnet-4', Locator.text('anthropic · ready')))
        .toExist()
        .expect(byId('models-catalog-notice'))
        .toBeAbsent()
    }),
  )
})

describe('Settings › Models is the models plugin’s own Settings section', () => {
  it('is listed by the plugin and drawn by its island', () => {
    assert.deepInclude(modelsSettingsSection, { plugin: 'models', id: 'models', group: 'harness' })
    assert.deepStrictEqual(modelsSettingsSection.source, { _tag: 'Island', module: '@notrecode/models/ui/models' })
    assert.strictEqual(Island.component, Models)
  })

  // Writing-plugins rule 7: the Settings dialog and a Settings tab are two instances; each keeps its own read.
  it.effect('two instances keep their own state: a failed read in one leaves the other’s answer alone', () =>
    Effect.gen(function* () {
      const first = yield* HtmlScene.make(ModelsNoDeps, {})
      const second = yield* HtmlScene.make(ModelsNoDeps, {})
      const answer = ModelsMessage.LoadedRecommend({ recommendation: recommendation({ fallback: true, usable: false, recommended: 'scripted' }) })
      first.resolve(LoadModels, ModelsMessage.FailedList({ message: 'boom' })).resolve(LoadRecommend, answer)
      second.resolve(LoadModels, ModelsMessage.Loaded({ models: [] })).resolve(LoadRecommend, answer)
      first.expect(HtmlLocator.role('alert')).toExist().expect(Locator.attr('data-models-empty', '')).toBeAbsent()
      second.expect(Locator.attr('data-models-empty', '')).toExist().expect(HtmlLocator.role('alert')).toBeAbsent()
    }),
  )
})
