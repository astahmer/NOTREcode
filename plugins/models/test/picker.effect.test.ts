// @vitest-environment happy-dom
import { RevealActiveListRow } from '@notrecode/web-plugin/keyboard-list'
import { IslandEvents } from '@notrecode/web-plugin'
import { HtmlCommand } from '@effect/ui/html'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Popover, PopoverEvents } from '@effect/ui-kit'
import { Subscription } from '@effect/ui'
import { composerSeat } from '@notrecode/web-plugin/composer-route'
import { Effect, Fiber, Stream } from 'effect'
import type { ModelInfo } from '../src/contracts.ts'
import { loadCatalog } from '../src/ui/catalog-cache.ts'
import {
  announceOpen,
  LoadCatalog,
  LoadDetails,
  PickerMessage,
  PickerNoDeps,
  RanPick,
  ReadFacts,
  SaveChains,
  SaveStartRoute,
  SaveThreadRoute,
} from '../src/ui/picker.ts'
import { Picker, type PickerAccount, type PickerAgent, type PickerCatalog } from '../src/ui/picker-rows.ts'
import { modelPicker, modelsEffortCommand } from '../src/ui-metadata.ts'

/**
 * The models plugin's model seat (`thread.composer.end`, 4c-seams): the chip shows what the page says the composer runs
 * with and opens the picker above the card itself; the picker reads its catalog, draws the models by who pays with the
 * thread's route marked, and writes the thread's route, what new threads start on and the fallback chains through
 * `models.route.set` / `models.fallbacks.set`, telling the page what it kept.
 */

const agent = (id: string, modelChoices: PickerAgent['modelChoices'] = []): PickerAgent => ({ id, isDefault: id === 'default', modelChoices })

const model = (id: string, available: boolean, efforts: ModelInfo['efforts'] = ['low', 'medium', 'high']): ModelInfo => ({
  id,
  provider: id.split('/')[0] ?? id,
  available,
  price: null,
  efforts,
})

const baseCatalog: PickerCatalog = {
  agents: [agent('default'), agent('reviewer')],
  models: [model('scripted/default', true), model('scripted/alt', true), model('anthropic/claude', false)],
  accounts: [],
}

const thread = { threadId: 't1', anchor: 'composer-card', agent: 'default', model: 'scripted/default', effort: '', account: '', accountName: '' }

const claudeEfforts = ['low', 'medium', 'high', 'xhigh', 'max'] as const
const claude: PickerAgent = {
  ...agent('claude', [{ id: 'claude-opus-5-5', accounts: ['claude-work'], available: true, efforts: claudeEfforts }]),
  external: true,
}
const claudeWork: PickerAccount = { id: 'claude-work', name: 'Claude Work', kind: 'claude', provider: null, left: 73, unavailable: '', reset: null }
const reserveReset = Date.UTC(2026, 11, 12, 14)
const reserve: PickerAccount = { ...claudeWork, id: 'claude-reserve', name: 'Claude Reserve', left: 0, unavailable: 'Spent', reset: reserveReset }
/** The picker writes the day in the host's own language, so a Mac set to French reads `12 déc.`. */
const reserveDay = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }).format(reserveReset)
const both: PickerAgent = {
  ...claude,
  modelChoices: [{ id: 'claude-opus-5-5', accounts: ['claude-work', 'claude-reserve'], available: true, efforts: claudeEfforts }],
}
const accountsFix = { section: 'plugin:ai-accounts.accounts', title: 'Accounts' }

const chip = Locator.attr('id', 'model-chip')

/** The seat on its card, showing `facts`. */
const placed = (facts: typeof thread & { readonly running?: { readonly model: string; readonly provider: string; readonly effort: string | null } }) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(PickerNoDeps, {})
    s.resolve(ReadFacts, PickerMessage.GotFacts({ facts }))

    return s
  })

/** The row the list marks when the catalog lands: the thread's own when it can run, else the first that can. */
const revealOf = (catalog: PickerCatalog, facts: typeof thread): string => {
  const rows = Picker.groups(Picker.rows({ ...catalog, query: '' })).flatMap(group => group.rows)
  const active =
    rows.find(row => row.available && Picker.names(row, facts.model) && (row.agentId === '' || row.agentId === facts.agent)) ?? rows.find(row => row.available)
  return active === undefined ? '' : `model-option-${encodeURIComponent(active.key)}`
}

/** The picker the chip opened on `facts` with `catalog`: its reads answered in the order it asks them. */
const opened = (
  input: { readonly catalog?: PickerCatalog; readonly facts?: Partial<Parameters<typeof placed>[0]>; readonly fix?: typeof accountsFix | null } = {},
) =>
  Effect.gen(function* () {
    const catalog = input.catalog ?? baseCatalog
    const facts = { ...thread, ...input.facts }
    const s = yield* placed(facts)
    s.click(chip)
    s.resolve(HtmlCommand.Focus, { found: true })
      .resolve(LoadDetails, PickerMessage.LoadedDetails({ chains: [], startRoute: null }))
      .resolve(LoadCatalog, PickerMessage.LoadedCatalog({ catalog, read: false }))
      .expectMount(RevealActiveListRow({ id: revealOf(catalog, facts) }))
      .resolve(LoadCatalog, PickerMessage.LoadedCatalog({ catalog, read: true }))
    if (input.fix !== undefined && input.fix !== null) s.subscription('fix', PickerMessage.GotFix({ fix: input.fix }))

    return s
  })

/** The seat's report of a pick; `modelPicked` is false for another effort of the model it shows. */
const applied = (
  input: {
    readonly agent: string
    readonly model: string
    readonly account?: string
    readonly accountName?: string
    readonly effort?: string
    readonly pickedBy?: 'person'
  },
  modelPicked = true,
) =>
  IslandEvents.RunCommand({
    command: 'picker.applied',
    input: {
      agent: input.agent,
      model: input.model,
      account: input.account ?? '',
      accountName: input.accountName ?? '',
      effort: input.effort ?? '',
      ...(input.pickedBy === undefined ? {} : { pickedBy: input.pickedBy }),
      ...(modelPicked ? { modelPicked } : {}),
    },
  })

describe('the models picker', () => {
  it('is declared as the seat in the composer row, after more and before the running tool', () => {
    assert.deepStrictEqual([modelPicker.slot, modelPicker.id, modelPicker.rank], ['thread.composer.end', 'models.picker', 200])
  })

  it('declares the effort as a page command over models.route.set, on the focused thread', () => {
    assert.deepStrictEqual(
      [modelsEffortCommand.id, modelsEffortCommand.needsThread, modelsEffortCommand.run],
      [
        'page.models.effort',
        true,
        { _tag: 'Operation', operation: 'models.route.set', input: { target: { _tag: 'Thread', thread: '{threadId}' }, effort: '{input.effort}' } },
      ],
    )
  })

  it.effect('a routed turn changes only the chip, leaving the next turn on the saved pick', () =>
    Effect.gen(function* () {
      const facts = { ...thread, agent: 'scripted', running: { model: 'codex/astra', provider: 'codex', effort: 'high' } }
      const s = yield* opened({ facts })
      s.expect(chip).toHaveAttribute('data-tip', 'astra · High')
      s.expect(Locator.attr('data-next-model', '')).toHaveText('Next turn · default')
      s.subscription(Subscription.keyOf('requests', 't1'), PickerMessage.Asked({ open: false }))
      s.resolve(HtmlCommand.Focus, { found: true })
      s.subscription(Subscription.keyOf('shown', ['t1', 'composer-card']), PickerMessage.GotFacts({ facts: thread }))
      s.expect(chip).toHaveAttribute('data-tip', 'scripted/default')
    }),
  )

  it.effect('another effort picked for the next turn leaves the running one on the chip until the run ends', () =>
    Effect.gen(function* () {
      const saved = { ...thread, agent: 'codex', model: 'codex/astra', account: 'codex-1', accountName: 'Codex 1' }
      const running = { model: 'astra', provider: 'codex', effort: 'high' }
      const s = yield* placed({ ...saved, effort: 'high', running })
      const shows = (facts: typeof saved & { readonly running?: Omit<typeof running, 'effort'> & { readonly effort: string | null } }) =>
        s.subscription(Subscription.keyOf('shown', ['t1', 'composer-card']), PickerMessage.GotFacts({ facts }))
      s.expect(chip).toHaveAttribute('data-tip', 'Codex 1 · astra · High')
      shows({ ...saved, effort: 'low', running })
      s.expect(chip).toHaveAttribute('data-tip', 'Codex 1 · astra · High')
      shows({ ...saved, effort: '', running })
      s.expect(chip).toHaveAttribute('data-tip', 'Codex 1 · astra · High')
      // A run that recorded no effort shows none, never the next turn's.
      shows({ ...saved, effort: 'low', running: { ...running, effort: null } })
      s.expect(chip).toHaveAttribute('data-tip', 'Codex 1 · astra')
      shows({ ...saved, effort: 'low' })
      s.expect(chip).toHaveAttribute('data-tip', 'Codex 1 · astra · Low')
    }),
  )

  it.effect('the open picker names the effort the next turn uses when only that differs', () =>
    Effect.gen(function* () {
      const running = { model: 'scripted/default', provider: 'scripted', effort: 'high' }
      const next = Locator.attr('data-next-model', '')
      const low = yield* opened({ facts: { ...thread, effort: 'low', running } })
      low.expect(next).toHaveText('Next turn · scripted/default · Low')
      const auto = yield* opened({ facts: { ...thread, running } })
      auto.expect(next).toHaveText('Next turn · scripted/default · Auto')
      const same = yield* opened({ facts: { ...thread, effort: 'high', running } })
      same.expect(next).toBeAbsent()
    }),
  )

  it.effect('the chip names what the page shows, and follows it without mounting again', () =>
    Effect.gen(function* () {
      const s = yield* placed({ ...thread, agent: 'claude', model: 'claude/claude-opus-5-5', accountName: 'Claude Work', effort: 'high' })
      s.expect(Locator.attr('data-part', 'chip-label')).toHaveText('claude-opus-5-5')
      s.expect(chip).toHaveAttribute('data-tip', 'Claude Work · claude-opus-5-5 · High')
      s.expect(chip).toHaveAttribute('aria-expanded', 'false')
      s.expect(Locator.attr('id', 'model-picker')).toBeAbsent()
      s.subscription(Subscription.keyOf('shown', ['t1', 'composer-card']), PickerMessage.GotFacts({ facts: { ...thread, effort: 'low' } }))
      s.expect(chip).toHaveAttribute('data-tip', 'scripted/default · Low')
    }),
  )

  it.effect('the page opens and closes the picker of this thread’s seat (page.picker.open, page.overlays.dismiss)', () =>
    Effect.gen(function* () {
      const s = yield* placed(thread)
      s.subscription(Subscription.keyOf('requests', 't1'), PickerMessage.Asked({ open: true }))
      s.resolve(HtmlCommand.Focus, { found: true })
        .resolve(LoadDetails, PickerMessage.LoadedDetails({ chains: [], startRoute: null }))
        .resolve(LoadCatalog, PickerMessage.LoadedCatalog({ catalog: baseCatalog, read: false }))
        .expectMount(RevealActiveListRow({ id: revealOf(baseCatalog, thread) }))
        .resolve(LoadCatalog, PickerMessage.LoadedCatalog({ catalog: baseCatalog, read: true }))
      s.expect(chip).toHaveAttribute('aria-expanded', 'true')
      s.subscription(Subscription.keyOf('requests', 't1'), PickerMessage.Asked({ open: false }))
      s.resolve(HtmlCommand.Focus, { found: true })
      s.expect(chip).toHaveAttribute('aria-expanded', 'false')
    }),
  )

  it.effect('a seat that leaves the page with its picker open no longer counts as an open overlay', () =>
    Effect.gen(function* () {
      const heard = composerSeat.open.changes.pipe(
        Stream.filter(anchor => anchor === 'composer-1'),
        Stream.runHead,
      )
      const seat = yield* Effect.forkChild(Stream.runDrain(announceOpen('composer-1')))
      yield* heard
      yield* Fiber.interrupt(seat)
      assert.strictEqual(composerSeat.open.current(), '')

      // A card whose picker opened after it keeps its own word.
      const first = yield* Effect.forkChild(Stream.runDrain(announceOpen('composer-1')))
      yield* heard
      composerSeat.open.publish('composer-2')
      yield* Fiber.interrupt(first)
      assert.strictEqual(composerSeat.open.current(), 'composer-2')
      composerSeat.open.publish('')
    }),
  )

  it.effect('models by who pays, the thread’s route marked, no agent rows, and an unserved model left out', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.expect(Locator.attr('data-value', 'model:scripted/default')).toHaveAttribute('data-selected', 'true')
      s.expect(Locator.attr('data-value', 'model:scripted/default')).toHaveAttribute('data-active', 'true')
      s.expect(Locator.attr('data-value', 'model:anthropic/claude')).toBeAbsent()
      // Every row says how it pays: a model no account pays for is local.
      s.expect(Locator.inside(Locator.attr('data-value', 'model:scripted/alt'), Locator.attr('data-part', 'row-left'))).toHaveText('local')
      s.expect(Locator.attr('data-value', 'agent:default')).toBeAbsent()
      // A pick writes the thread's route first, then the page shows it.
      s.click(Locator.attr('data-value', 'model:scripted/alt')).resolve(RanPick, PickerMessage.Ran({ key: 'model:scripted/alt', effort: null, account: null }))
      const route = { model: 'scripted/alt', account: null, effort: null }
      const kept = { agent: 'default', model: 'scripted/alt', account: '', accountName: '', effort: '' }
      s.expectExact(SaveThreadRoute.make({ thread: 't1', route, applied: kept, close: true }))
        .resolve(SaveThreadRoute, PickerMessage.SavedThreadRoute({ applied: kept, close: true, error: '' }))
        .emitted(applied({ agent: 'default', model: 'scripted/alt' }))
        .resolve(HtmlCommand.Focus, { found: true })
    }),
  )

  it.effect('a new thread’s pick writes nothing: the page keeps it for the thread its first message makes', () =>
    Effect.gen(function* () {
      const s = yield* opened({ facts: { threadId: '' } })
      s.click(Locator.attr('data-value', 'model:scripted/alt'))
        .resolve(RanPick, PickerMessage.Ran({ key: 'model:scripted/alt', effort: null, account: null }))
        .emitted(applied({ agent: 'default', model: 'scripted/alt' }))
        .resolve(HtmlCommand.Focus, { found: true })
    }),
  )

  // Owner 2026-12-15: a backlog item's Start agent asks with this same picker, for no thread.
  it.effect('a target picker starts on the route it is given, reads no thread, and its pick reaches the host, writing nothing', () =>
    Effect.gen(function* () {
      const target = { anchor: 'backlog-start-route-x2ct', agent: 'default', model: 'scripted/default', effort: 'high', account: '', accountName: '' }
      const s = yield* HtmlScene.make(PickerNoDeps, { target })
      const targetChip = Locator.attr('id', 'model-chip-backlog-start-route-x2ct')
      s.expectNone().expect(targetChip).toHaveAttribute('data-tip', 'scripted/default · High')
      s.click(targetChip)
        .resolve(HtmlCommand.Focus, { found: true })
        .resolve(LoadDetails, PickerMessage.LoadedDetails({ chains: [], startRoute: null }))
        .resolve(LoadCatalog, PickerMessage.LoadedCatalog({ catalog: baseCatalog, read: false }))
        .expectMount(RevealActiveListRow({ id: revealOf(baseCatalog, { ...thread, threadId: '' }) }))
        .resolve(LoadCatalog, PickerMessage.LoadedCatalog({ catalog: baseCatalog, read: true }))
      s.expect(Locator.attr('data-value', 'model:scripted/default')).toHaveAttribute('data-selected', 'true')
      s.expect(Locator.attr('id', 'picker-start')).toExist()
      s.expect(Locator.attr('data-part', 'picker-fallbacks')).toExist()
      s.click(Locator.attr('data-value', 'model:scripted/alt'))
        .resolve(RanPick, PickerMessage.Ran({ key: 'model:scripted/alt', effort: null, account: null }))
        .emitted(applied({ agent: 'default', model: 'scripted/alt', effort: 'high' }))
        .resolve(HtmlCommand.Focus, { found: true })
    }),
  )

  it.effect('a target picker choosing a setting value hides Use for new threads and fallbacks', () =>
    Effect.gen(function* () {
      const target = { anchor: 'title-model-setting', agent: '', model: 'scripted/default', effort: '', account: '', accountName: '' }
      const s = yield* HtmlScene.make(PickerNoDeps, { target, fullRoute: true, setting: true })
      const chip = Locator.attr('id', 'model-chip-title-model-setting')
      s.click(chip)
        .resolve(HtmlCommand.Focus, { found: true })
        .resolve(LoadDetails, PickerMessage.LoadedDetails({ chains: [['scripted/default', 'scripted/alt']], startRoute: null }))
        .resolve(LoadCatalog, PickerMessage.LoadedCatalog({ catalog: baseCatalog, read: false }))
        .expectMount(RevealActiveListRow({ id: revealOf(baseCatalog, { ...thread, threadId: '' }) }))
        .resolve(LoadCatalog, PickerMessage.LoadedCatalog({ catalog: baseCatalog, read: true }))
      s.expect(Locator.attr('data-value', 'model:scripted/default')).toHaveAttribute('data-selected', 'true')
      s.expect(Locator.attr('id', 'picker-start')).toBeAbsent()
      s.expect(Locator.attr('data-part', 'picker-fallbacks')).toBeAbsent()
    }),
  )

  it.effect('a target picker with nothing chosen can name that empty state, and a chosen target shows its account and effort', () =>
    Effect.gen(function* () {
      const empty = yield* HtmlScene.make(PickerNoDeps, { emptyLabel: 'New threads keep their first message as title' })
      empty.resolve(
        ReadFacts,
        PickerMessage.GotFacts({
          facts: { threadId: '', anchor: 'title-model-setting', agent: '', model: '', effort: '', account: '', accountName: '' },
        }),
      )
      empty.expect(Locator.attr('data-part', 'chip-label')).toHaveText('New threads keep their first message as title')
      const chosen = yield* HtmlScene.make(PickerNoDeps, {})
      chosen.resolve(
        ReadFacts,
        PickerMessage.GotFacts({
          facts: {
            threadId: '',
            anchor: 'title-model-setting',
            agent: '',
            model: 'codex/gpt-6-sol',
            effort: 'high',
            account: 'codex-work',
            accountName: 'Codex Work',
          },
        }),
      )
      chosen.expect(Locator.attr('data-part', 'chip-label')).toHaveText('gpt-6-sol')
      chosen.expect(Locator.attr('id', 'model-chip-title-model-setting')).toHaveAttribute('data-tip', 'Codex Work · gpt-6-sol · High')
    }),
  )

  it.effect('a full-route target chip keeps the whole model, account and effort in view, with no shortened seat label', () =>
    Effect.gen(function* () {
      const chosen = yield* HtmlScene.make(PickerNoDeps, {
        target: {
          anchor: 'title-model-setting',
          agent: 'default',
          model: 'codex/gpt-6-sol',
          effort: 'high',
          account: 'codex-work',
          accountName: 'Codex Work',
        },
        fullRoute: true,
      })
      chosen.expect(Locator.attr('data-part', 'chip-account')).toHaveText('Codex Work')
      chosen.expect(Locator.attr('data-part', 'chip-label')).toHaveText('gpt-6-sol')
      chosen.expect(Locator.attr('data-part', 'chip-effort')).toHaveText('· High')
      chosen.expect(Locator.attr('data-part', 'chip-short')).toBeAbsent()
      const target = yield* HtmlScene.make(PickerNoDeps, {
        target: {
          anchor: 'backlog-start-route-x2ct',
          agent: 'default',
          model: 'scripted/default',
          effort: '',
          account: '',
          accountName: '',
        },
      })
      target.expect(Locator.attr('data-part', 'chip-short')).toExist()
    }),
  )

  it.effect('a refused write keeps the picker open and says how to do it on the host', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.click(Locator.attr('data-value', 'model:scripted/alt')).resolve(RanPick, PickerMessage.Ran({ key: 'model:scripted/alt', effort: null, account: null }))
      const kept = { agent: 'default', model: 'scripted/alt', account: '', accountName: '', effort: '' }
      s.resolve(
        SaveThreadRoute,
        PickerMessage.SavedThreadRoute({
          applied: kept,
          close: true,
          error: 'Model selection could not be saved: denied. Pick it again to keep it for this thread.',
        }),
      )
      s.expectNone()
      s.expect(Locator.attr('role', 'alert')).toHaveText('Model selection could not be saved: denied. Pick it again to keep it for this thread.')
    }),
  )

  it.effect('the arrows move through the available rows, Enter picks the highlighted one, Escape closes', () =>
    Effect.gen(function* () {
      const s = yield* opened({ facts: { threadId: '' } })
      s.keydown(Locator.attr('id', 'picker-search'), 'ArrowDown')
      s.expect(Locator.attr('data-value', 'model:scripted/alt')).toHaveAttribute('data-active', 'true')
      s.keydown(Locator.attr('id', 'picker-search'), 'Enter')
        .resolve(RanPick, PickerMessage.Ran({ key: 'model:scripted/alt', effort: null, account: null }))
        .emitted(applied({ agent: 'default', model: 'scripted/alt' }))
        .resolve(HtmlCommand.Focus, { found: true })
      s.expect(Locator.attr('id', 'model-picker')).toBeAbsent()
      s.expect(chip).toHaveAttribute('aria-expanded', 'false')
      // Escape is the popover's to notice on a fresh open: it asks to close with that reason, and the caret goes back to the chip.
      s.click(chip)
      s.resolve(HtmlCommand.Focus, { found: true })
        .resolve(LoadDetails, PickerMessage.LoadedDetails({ chains: [], startRoute: null }))
        .resolve(LoadCatalog, PickerMessage.LoadedCatalog({ catalog: baseCatalog, read: false }))
        .expectMount(RevealActiveListRow({ id: revealOf(baseCatalog, { ...thread, model: 'scripted/alt' }) }))
        .resolve(LoadCatalog, PickerMessage.LoadedCatalog({ catalog: baseCatalog, read: true }))
      s.childEmit(Popover, 'model-picker-popover', PopoverEvents.RequestedClose({ reason: 'escape-key' }))
      s.resolve(HtmlCommand.Focus, { found: true })
      s.expect(Locator.attr('id', 'model-picker')).toBeAbsent()
      s.expect(chip).toHaveAttribute('aria-expanded', 'false')
    }),
  )

  it.effect('a query filters the rows; nothing matching says so', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.type(Locator.attr('id', 'picker-search'), 'zzz')
      s.expect(Locator.attr('id', 'picker-empty')).toHaveText('No models or accounts match.')
    }),
  )

  // Dogfood 2026-12-05 web #2: the plugin whose Settings section fixes an empty picker says so as data
  // (`SettingsSection.fixes`), and the list offers it.
  it.effect('nothing can run: the section a plugin declares fixes it opens from the empty list', () =>
    Effect.gen(function* () {
      const s = yield* opened({ catalog: { ...baseCatalog, agents: [agent('reviewer')], models: [] }, fix: accountsFix })
      s.expect(Locator.attr('id', 'picker-empty')).toHaveText('No model can run yet.')
      s.click(Locator.attr('id', 'picker-fix')).emitted(IslandEvents.RunCommand({ command: 'settings.section', input: { section: accountsFix.section } }))
    }),
  )

  it.effect('nothing can run and no plugin fixes it: the empty list names the host command, with no button', () =>
    Effect.gen(function* () {
      const s = yield* opened({ catalog: { ...baseCatalog, agents: [agent('reviewer')], models: [] } })
      s.expect(Locator.attr('id', 'picker-empty')).toHaveText('No model can run yet: add an AI account with notre accounts add on the host.')
      s.expect(Locator.attr('id', 'picker-fix')).toBeAbsent()
    }),
  )

  it.effect('a CLI model lists its accounts as chips with what is left; a spent one asks first', () =>
    Effect.gen(function* () {
      const s = yield* opened({
        catalog: { ...baseCatalog, agents: [agent('default'), both], accounts: [claudeWork, reserve] },
        facts: { threadId: '', agent: 'claude', model: 'claude/claude-opus-5-5', account: 'claude-work' },
      })
      const row = Locator.attr('data-value', 'choice:claude:claude-opus-5-5')
      s.expect(row).toHaveAttribute('data-selected', 'true')
      s.expect(Locator.inside(row, Locator.attr('data-part', 'row-account'))).toHaveText('Claude Work')
      s.expect(Locator.inside(row, Locator.attr('data-part', 'row-left'))).toHaveText('73%')
      s.expect(Locator.attr('data-account', 'claude-work')).toHaveAttribute('aria-checked', 'true')
      s.expect(Locator.attr('data-account', 'claude-work')).toHaveText('Claude Work73% left')
      // A spent account stays pickable, behind one more press.
      s.click(Locator.attr('data-account', 'claude-reserve'))
      s.expect(Locator.attr('data-account', 'claude-reserve')).toHaveText(`Claude ReserveUse anyway? · resets ${reserveDay}`)
      s.click(Locator.attr('data-account', 'claude-reserve'))
        .resolve(RanPick, PickerMessage.Ran({ key: 'choice:claude:claude-opus-5-5', effort: null, account: 'claude-reserve' }))
        .emitted(applied({ agent: 'claude', model: 'claude/claude-opus-5-5', account: 'claude-reserve', accountName: 'Claude Reserve', pickedBy: 'person' }))
        .resolve(HtmlCommand.Focus, { found: true })
      // A CLI's model has no models.fallbacks chain to edit.
      s.expect(Locator.attr('data-part', 'picker-fallbacks')).toBeAbsent()
    }),
  )

  // A pick that named no account used to save the one with the most left, which then held the thread to that account and
  // past the accounts its agent may use.
  it.effect('picking a model saves only the model, not the account its row shows', () =>
    Effect.gen(function* () {
      const s = yield* opened({ catalog: { ...baseCatalog, agents: [agent('default'), both], accounts: [claudeWork, reserve] } })
      const row = 'choice:claude:claude-opus-5-5'
      const inRow = (part: string) => Locator.inside(Locator.attr('data-value', row), Locator.attr('data-part', part))
      s.expect(inRow('row-account')).toHaveText('Claude Work')
      s.click(Locator.attr('data-value', row)).resolve(RanPick, PickerMessage.Ran({ key: row, effort: null, account: null }))
      const kept = { agent: 'claude', model: 'claude/claude-opus-5-5', account: '', accountName: '', effort: '' }
      s.expectExact(SaveThreadRoute.make({ thread: 't1', route: { model: 'claude/claude-opus-5-5', account: null, effort: null }, applied: kept, close: true }))
        .resolve(SaveThreadRoute, PickerMessage.SavedThreadRoute({ applied: kept, close: true, error: '' }))
        .emitted(applied(kept))
        .resolve(HtmlCommand.Focus, { found: true })
    }),
  )

  it.effect('an account pressed in the picker is the person’s pick; one kept beside a new effort is not', () =>
    Effect.gen(function* () {
      const facts = { agent: 'claude', model: 'claude/claude-opus-5-5', account: 'claude-work', accountName: 'Claude Work' }
      const catalog = { ...baseCatalog, agents: [agent('default'), both], accounts: [claudeWork, reserve] }
      const row = 'choice:claude:claude-opus-5-5'
      const route = { model: 'claude/claude-opus-5-5', account: 'claude-work', effort: null }

      const effort = yield* opened({ catalog, facts })
      effort.click(Locator.attr('data-effort', 'high')).resolve(RanPick, PickerMessage.Ran({ key: row, effort: 'high', account: 'claude-work' }))
      const higher = { ...facts, effort: 'high' }
      effort
        .expectExact(SaveThreadRoute.make({ thread: 't1', route: { ...route, effort: 'high' }, applied: higher, close: false }))
        .resolve(SaveThreadRoute, PickerMessage.SavedThreadRoute({ applied: higher, close: false, error: '' }))
        .emitted(applied(higher, false))
      const pressed = yield* opened({ catalog, facts })
      pressed.click(Locator.attr('data-account', 'claude-work')).resolve(RanPick, PickerMessage.Ran({ key: row, effort: null, account: 'claude-work' }))
      const same = { ...facts, effort: '', pickedBy: 'person' as const }
      pressed
        .expectExact(SaveThreadRoute.make({ thread: 't1', route: { ...route, pickedBy: 'person' }, applied: same, close: true }))
        .resolve(SaveThreadRoute, PickerMessage.SavedThreadRoute({ applied: same, close: true, error: '' }))
        .emitted(applied(same))
        .resolve(HtmlCommand.Focus, { found: true })
    }),
  )

  it.effect('the account chips mark Any account until a person picks one, and picking Any account saves no account', () =>
    Effect.gen(function* () {
      const catalog = { ...baseCatalog, agents: [agent('default'), both], accounts: [claudeWork, reserve] }
      const facts = { threadId: '', agent: 'claude', model: 'claude/claude-opus-5-5' }
      const none = yield* opened({ catalog, facts })
      none.expect(Locator.attr('data-account', '')).toHaveText('Any account')
      none.expect(Locator.attr('data-account', '')).toHaveAttribute('aria-checked', 'true')
      none.expect(Locator.attr('data-account', 'claude-work')).toHaveAttribute('aria-checked', 'false')
      const picked = yield* opened({ catalog, facts: { ...facts, account: 'claude-work', accountName: 'Claude Work' } })
      picked.expect(Locator.attr('data-account', '')).toHaveAttribute('aria-checked', 'false')
      picked
        .click(Locator.attr('data-account', ''))
        .resolve(RanPick, PickerMessage.Ran({ key: 'choice:claude:claude-opus-5-5', effort: null, account: '' }))
        .emitted(applied({ agent: 'claude', model: 'claude/claude-opus-5-5' }))
        .resolve(HtmlCommand.Focus, { found: true })
    }),
  )

  it.effect('a native model’s fallback chain is written through models.fallbacks.set; an effort keeps the picker open', () =>
    Effect.gen(function* () {
      const s = yield* opened({ facts: { threadId: '' } })
      s.click(Locator.attr('id', 'picker-add-fallback'))
      s.expectMount(RevealActiveListRow({ id: 'model-option-model%3Ascripted%2Fdefault' }))
      s.expect(Locator.attr('id', 'picker-fallback-banner')).toHaveText('Pick a fallback for scripted/defaultCancel')
      s.click(Locator.attr('data-value', 'model:scripted/alt'))
      s.expectMount(RevealActiveListRow({ id: 'model-option-model%3Ascripted%2Fdefault' }))
      const chains = [['scripted/default', 'scripted/alt']]
      s.expectExact(SaveChains.make({ chains })).resolve(SaveChains, PickerMessage.SavedChains({ chains, error: '' }))
      s.expect(Locator.attr('data-fallback', 'scripted/alt')).toExist()
      s.click(Locator.attr('data-effort', 'high'))
        .resolve(RanPick, PickerMessage.Ran({ key: 'model:scripted/default', effort: 'high', account: null }))
        .emitted(applied({ agent: 'default', model: 'scripted/default', effort: 'high' }, false))
      s.expect(Locator.attr('id', 'model-picker')).toExist()
    }),
  )

  const effortsShown = ['default', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'].map(effort => ({
    effort,
    button: Locator.attr('data-effort', effort),
  }))

  it.effect('offers the efforts the shown model takes, and no effort section for a model that takes none', () =>
    Effect.gen(function* () {
      const catalog = { ...baseCatalog, agents: [agent('default'), claude], accounts: [claudeWork] }
      const onClaude = yield* opened({ catalog, facts: { agent: 'claude', model: 'claude/claude-opus-5-5' } })
      for (const { effort, button } of effortsShown) {
        if (effort === 'ultra' || effort === 'persistent') onClaude.expect(button).toBeAbsent()
        else onClaude.expect(button).toExist()
      }
      const without = yield* opened({ catalog: { ...baseCatalog, models: [model('scripted/default', true, [])] } })
      without.expect(Locator.attr('id', 'picker-efforts')).toBeAbsent()
    }),
  )

  it.effect('picking a model that does not take the thread’s effort runs it at the highest one it takes', () =>
    Effect.gen(function* () {
      const s = yield* opened({ facts: { threadId: '', effort: 'max' } })
      s.click(Locator.attr('data-value', 'model:scripted/alt'))
        .resolve(RanPick, PickerMessage.Ran({ key: 'model:scripted/alt', effort: null, account: null }))
        .emitted(applied({ agent: 'default', model: 'scripted/alt', effort: 'high' }))
        .resolve(HtmlCommand.Focus, { found: true })
    }),
  )

  it.effect('Use for new threads makes the shown model and effort what threads with no pick start on, in one press', () =>
    Effect.gen(function* () {
      const opus: PickerAgent = { ...claude, modelChoices: [{ id: 'claude-opus-5-5', accounts: ['claude-work'], available: true, efforts: claudeEfforts }] }
      const s = yield* opened({ catalog: { ...baseCatalog, agents: [agent('default'), opus], accounts: [claudeWork] } })
      s.keydown(Locator.attr('id', 'picker-search'), 'ArrowUp')
      s.expect(Locator.attr('id', 'picker-start')).toHaveText('Use for new threads')
      s.click(Locator.attr('id', 'picker-start'))
      const route = { model: 'claude/claude-opus-5-5', account: null, effort: null }
      // No page command carries it: the setting's own change tells the page what new threads start on (`config.changes`),
      // and the model this browser kept for its new threads gives way to it (`NewThreadRouteForgotten`, the card's own).
      s.expectExact(SaveStartRoute.make({ route }))
        .resolve(SaveStartRoute, PickerMessage.SavedStartRoute({ startRoute: route, error: '' }))
        .emitted(IslandEvents.NewThreadRouteForgotten())
      s.expect(Locator.attr('id', 'picker-start')).toHaveText('Used for new threads')
    }),
  )

  // Council r3 (Opus): searching a provider whose accounts are all signed out left the details pane empty, a dead end.
  it.effect('a provider whose every account is signed out shows the sign-in step instead of an empty pane', () =>
    Effect.gen(function* () {
      const openaiKey: PickerAccount = {
        id: 'openai-key',
        name: 'OpenAI key',
        kind: 'api',
        provider: 'openai',
        left: null,
        unavailable: 'Signed out',
        reset: null,
      }
      const s = yield* opened({
        catalog: { ...baseCatalog, models: [model('openai/gpt-5', false), model('scripted/default', true)], accounts: [openaiKey] },
        fix: accountsFix,
      })
      s.type(Locator.attr('id', 'picker-search'), 'openai')
      s.expect(Locator.attr('data-value', 'model:openai/gpt-5')).toHaveAttribute('data-active', 'false')
      s.expect(Locator.attr('id', 'picker-signin')).toHaveText(/^openai\s*Signed out\s*Sign in…$/u)
      s.click(Locator.attr('id', 'picker-signin-button')).emitted(
        IslandEvents.RunCommand({ command: 'settings.section', input: { section: accountsFix.section } }),
      )
    }),
  )

  it.effect('a search naming a spent account shows it on the rows, and Enter asks before running on it', () =>
    Effect.gen(function* () {
      const s = yield* opened({ catalog: { ...baseCatalog, agents: [agent('default'), both], accounts: [claudeWork, reserve] }, facts: { threadId: '' } })
      s.type(Locator.attr('id', 'picker-search'), 'reserve')
      const row = Locator.attr('data-value', 'choice:claude:claude-opus-5-5')
      s.expect(Locator.inside(row, Locator.attr('data-part', 'row-account'))).toHaveText('Claude Reserve')
      s.expect(Locator.inside(row, Locator.attr('data-part', 'row-left'))).toHaveText('Spent')
      // The first Enter asks, as the spent chip's first press does; the second runs on that account.
      s.keydown(Locator.attr('id', 'picker-search'), 'Enter')
      s.expectNone()
      s.expect(Locator.attr('data-account', 'claude-reserve')).toHaveText(`Claude ReserveUse anyway? · resets ${reserveDay}`)
      s.keydown(Locator.attr('id', 'picker-search'), 'Enter')
        .resolve(RanPick, PickerMessage.Ran({ key: 'choice:claude:claude-opus-5-5', effort: null, account: 'claude-reserve' }))
        .emitted(applied({ agent: 'claude', model: 'claude/claude-opus-5-5', account: 'claude-reserve', accountName: 'Claude Reserve', pickedBy: 'person' }))
        .resolve(HtmlCommand.Focus, { found: true })
    }),
  )

  // Owner 2026-12-16 img13: a busy host opened the picker on a blank Loading… list even though the same list had just
  // been fetched. The kept catalog draws at once, the background read updates it in place.
  it.effect('a cached catalog draws at once, refreshes in the background and updates in place', () =>
    Effect.gen(function* () {
      const cached: PickerCatalog = { agents: [agent('default')], models: [model('scripted/cached', true)], accounts: [] }
      const refreshed: PickerCatalog = { ...cached, models: [...cached.models, model('scripted/fresh', true)] }
      yield* loadCatalog({
        host: 'busy',
        read: false,
        readModels: false,
        load: Effect.succeed({ ok: true as const, catalog: cached }),
      })
      const facts = { ...thread, threadId: 'server:busy/t1', model: 'scripted/cached' }
      const s = yield* placed(facts)
      s.click(chip)
      s.expect(Locator.attr('data-value', 'model:scripted/cached')).toExist()
      s.expect(Locator.attr('data-value', 'model:scripted/fresh')).toBeAbsent()
      s.expect(Locator.attr('id', 'picker-empty')).toBeAbsent()
      s.expectMount(RevealActiveListRow({ id: revealOf(cached, facts) }))
      s.resolve(HtmlCommand.Focus, { found: true })
        .resolve(LoadDetails, PickerMessage.LoadedDetails({ chains: [], startRoute: null }))
        .resolve(LoadCatalog, PickerMessage.LoadedCatalog({ catalog: refreshed, read: false }))
      s.expect(Locator.attr('data-value', 'model:scripted/fresh')).toExist()
      s.expect(Locator.attr('data-value', 'model:scripted/cached')).toExist()
      s.resolve(LoadCatalog, PickerMessage.LoadedCatalog({ catalog: refreshed, read: true }))
    }),
  )

  it.effect('the list scrolls the thread’s route into view once the catalog lands', () =>
    Effect.gen(function* () {
      const s = yield* placed(thread)
      s.click(chip)
      s.resolve(HtmlCommand.Focus, { found: true })
        .resolve(LoadDetails, PickerMessage.LoadedDetails({ chains: [], startRoute: null }))
        .resolve(LoadCatalog, PickerMessage.LoadedCatalog({ catalog: baseCatalog, read: false }))
        .expectMount(RevealActiveListRow({ id: 'model-option-model%3Ascripted%2Fdefault' }))
        .resolve(LoadCatalog, PickerMessage.LoadedCatalog({ catalog: baseCatalog, read: true }))
    }),
  )
})

it('explains each shared default in the picker with its own source', async () => {
  const { DefaultLabels } = await import('../src/ui/default-labels.ts')
  assert.deepStrictEqual(DefaultLabels.sourceLines({ effort: 'medium', effortSource: 'Writing', contextCap: 32000, contextSource: 'openai' }, 'openai'), [
    'Medium effort, from Writing',
    '32k context, from OpenAI',
  ])
})
