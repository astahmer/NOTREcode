// @vitest-environment happy-dom
import { HtmlCommand } from '@effect/ui/html'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, it } from '@effect/vitest'
import { Popover, PopoverEvents } from '@effect/ui-kit'
import type { AgentInfo } from '@maocode/agent-loop/contracts'
import type { ModelInfo } from '@maocode/models/contracts'
import { Effect } from 'effect'
import { pageRegistry } from '../src/web/shell/page-registry.ts'
import { LoadDetails, OpenSettingsFix, PickerEvents, PickerMessage, PickerPanel, SaveChains, SaveDefault } from '../src/web/views/picker-component.ts'
import { type PickerFacts, pickerChannel } from '../src/web/views/picker-facts.ts'
import { pickerDefaultsInitial } from '../src/web/views/picker-default.ts'
import { pickerInitial } from '../src/web/views/picker.ts'

/**
 * The agent and model picker as an Effect UI component (`plans/30-effect-ui.md`, 3b.5): the shell's picker
 * state published on the page's channel, drawn, and the keys, the query and the pick reported back.
 */

const agent = (id: string, model: string | null = 'scripted/default', modelChoices: AgentInfo['modelChoices'] = []): AgentInfo => ({
  modelChoices,
  id,
  description: '',
  model,
  systemPrompt: '',
  tools: [],
  approvalMode: 'inherit',
  maxSteps: 10,
  isDefault: id === 'default',
})

const model = (id: string, available: boolean): ModelInfo => ({ id, provider: id.split('/')[0] ?? id, available, price: null })

const facts = (seed: Partial<PickerFacts['picker']> = {}): PickerFacts => ({
  picker: {
    ...pickerInitial,
    open: true,
    agents: [agent('default'), agent('reviewer', null)],
    models: [model('scripted/alt', true), model('anthropic/claude', false)],
    ...seed,
  },
  selectedAgent: 'default',
  selectedModel: 'scripted/default',
  selectedEffort: '',
})

describe('the picker draws the shell’s picker state', () => {
  it.effect('agents then models, the current agent marked, and an unavailable model unpickable', () =>
    Effect.gen(function* () {
      pickerChannel.publish(facts())
      const s = yield* HtmlScene.make(PickerPanel, { scope: '' })
      s.resolve(HtmlCommand.Focus, { found: true })
      s.resolve(LoadDetails, PickerMessage.LoadedDetails({ accounts: [], chains: [], defaults: pickerDefaultsInitial }))
      s.expect(Locator.attr('data-value', 'agent:default')).toHaveAttribute('data-selected', 'true')
      s.expect(Locator.attr('data-value', 'agent:default')).toHaveAttribute('data-active', 'true')
      // Owner round 4: a model no account runs, and an agent with no model of its own, are not offered.
      s.expect(Locator.attr('data-value', 'model:anthropic/claude')).toBeAbsent()
      s.expect(Locator.attr('data-value', 'agent:reviewer')).toBeAbsent()
      s.click(Locator.attr('data-value', 'model:scripted/alt')).emitted(PickerEvents.Ran({ key: 'model:scripted/alt' }))
    }),
  )

  it.effect('the arrows move through the available rows, Enter picks the highlighted one, Escape closes', () =>
    Effect.gen(function* () {
      pickerChannel.publish(facts())
      const s = yield* HtmlScene.make(PickerPanel, { scope: '' })
      s.resolve(HtmlCommand.Focus, { found: true })
      s.resolve(LoadDetails, PickerMessage.LoadedDetails({ accounts: [], chains: [], defaults: pickerDefaultsInitial }))
      s.keydown(Locator.attr('id', 'picker-search'), 'ArrowDown').emitted(PickerEvents.Moved({ key: 'model:scripted/alt' }))
      s.subscription('facts', PickerMessage.Received({ facts: facts({ active: 'model:scripted/alt' }) }))
      s.keydown(Locator.attr('id', 'picker-search'), 'Enter').emitted(PickerEvents.Ran({ key: 'model:scripted/alt' }))
      // Escape is the popover's to notice: it asks to close with that reason, which closes the picker.
      s.childEmit(Popover, 'model-picker-popover', PopoverEvents.RequestedClose({ reason: 'escape-key' })).emitted(PickerEvents.Closed())
    }),
  )

  it.effect('a query filters the rows and reports itself; nothing matching says so', () =>
    Effect.gen(function* () {
      pickerChannel.publish(facts())
      const s = yield* HtmlScene.make(PickerPanel, { scope: '' })
      s.resolve(HtmlCommand.Focus, { found: true })
      s.resolve(LoadDetails, PickerMessage.LoadedDetails({ accounts: [], chains: [], defaults: pickerDefaultsInitial }))
      s.type(Locator.attr('id', 'picker-search'), 'zzz').emitted(PickerEvents.Typed({ value: 'zzz' }))
      s.expect(Locator.attr('id', 'picker-empty')).toHaveText('No models or accounts match.')
    }),
  )

  // Dogfood 2026-12-05 web #2: with no model to run, the empty list named a CLI command and a status bar control that is
  // not there. The plugin whose Settings section fixes it says so as data (`SettingsSection.fixes`), and the list offers it.
  it.effect('nothing can run: the section a plugin declares fixes it opens from the empty list', () =>
    Effect.gen(function* () {
      const remove = pageRegistry.registerSettingsSection({
        plugin: 'ai-accounts',
        id: 'ai-accounts.accounts',
        title: 'Accounts',
        group: 'harness',
        fixes: ['AgentModelMissing'],
      })
      yield* Effect.addFinalizer(() => Effect.sync(remove))
      pickerChannel.publish(facts({ agents: [agent('reviewer', null)], models: [] }))
      const s = yield* HtmlScene.make(PickerPanel, { scope: '' })
      s.resolve(HtmlCommand.Focus, { found: true })
      s.resolve(LoadDetails, PickerMessage.LoadedDetails({ accounts: [], chains: [], defaults: pickerDefaultsInitial }))
      s.expect(Locator.attr('id', 'picker-empty')).toHaveText('No model can run yet.')
      s.click(Locator.attr('id', 'picker-fix'))
      s.expectExact(OpenSettingsFix.make({ section: 'plugin:ai-accounts.accounts' })).resolve(OpenSettingsFix, PickerMessage.Focused())
    }),
  )

  it.effect('nothing can run and no plugin fixes it: the empty list names the host command, with no button', () =>
    Effect.gen(function* () {
      pickerChannel.publish(facts({ agents: [agent('reviewer', null)], models: [] }))
      const s = yield* HtmlScene.make(PickerPanel, { scope: '' })
      s.resolve(HtmlCommand.Focus, { found: true })
      s.resolve(LoadDetails, PickerMessage.LoadedDetails({ accounts: [], chains: [], defaults: pickerDefaultsInitial }))
      s.expect(Locator.attr('id', 'picker-empty')).toHaveText('No model can run yet: add an AI account with mao accounts add on the host.')
      s.expect(Locator.attr('id', 'picker-fix')).toBeAbsent()
      // The plugins' sections arrive after a picker opened at boot: the fix appears once one declares it.
      s.subscription('fix', PickerMessage.FixChanged({ fix: { section: 'plugin:ai-accounts.accounts', title: 'Accounts' } }))
      s.expect(Locator.attr('id', 'picker-fix')).toHaveText('Open Accounts')
    }),
  )

  it.effect("DSH's panes: a CLI model wears its account and what is left, the details name it, and Add fallback saves a chain", () =>
    Effect.gen(function* () {
      const claude = agent('claude', null, [{ id: 'claude-opus-5-5', source: 'discovered', accounts: ['claude-work'], available: true }])
      pickerChannel.publish({ ...facts({ agents: [agent('default'), claude] }), selectedAgent: 'claude', selectedModel: 'claude-opus-5-5' })
      const s = yield* HtmlScene.make(PickerPanel, { scope: '' })
      s.resolve(HtmlCommand.Focus, { found: true })
      s.resolve(
        LoadDetails,
        PickerMessage.LoadedDetails({
          accounts: [{ id: 'claude-work', name: 'Claude Work', kind: 'claude', provider: null, left: 73, window: 'Weekly' }],
          chains: [],
          defaults: pickerDefaultsInitial,
        }),
      )
      const row = Locator.attr('data-value', 'choice:claude:claude-opus-5-5')
      s.expect(Locator.inside(row, Locator.attr('data-part', 'row-account'))).toHaveText('CW')
      s.expect(Locator.inside(row, Locator.attr('data-part', 'row-left'))).toHaveText('73%')
      s.expect(row).toHaveAttribute('data-selected', 'true')
      // The details follow the row under the pointer: the account and its weekly quota, and In use for the thread's model.
      s.fire(row, 'mouseenter', {}).emitted(PickerEvents.Moved({ key: 'choice:claude:claude-opus-5-5' }))
      s.subscription(
        'facts',
        PickerMessage.Received({
          facts: {
            ...facts({ agents: [agent('default'), claude], active: 'choice:claude:claude-opus-5-5' }),
            selectedAgent: 'claude',
            selectedModel: 'claude-opus-5-5',
          },
        }),
      )
      s.expect(Locator.attr('id', 'picker-details-head')).toHaveText('claude-opus-5-5Claude WorkIn useSet as default')
      s.expect(Locator.attr('data-part', 'picker-accounts')).toHaveText('AccountWeekly quota leftClaude Work73%')
      // A CLI's model has no models.fallbacks chain to edit; a native model does.
      s.expect(Locator.attr('data-part', 'picker-fallbacks')).toBeAbsent()
      s.subscription(
        'facts',
        PickerMessage.Received({
          facts: { ...facts({ agents: [agent('default'), claude], active: 'model:scripted/alt' }), selectedAgent: 'claude', selectedModel: 'claude-opus-5-5' },
        }),
      )
      s.click(Locator.attr('id', 'picker-add-fallback'))
      s.expect(Locator.attr('id', 'picker-fallback-banner')).toHaveText('Pick a fallback for scripted/altCancel')
      s.click(Locator.attr('data-value', 'agent:default'))
      s.expectExact(SaveChains.make({ chains: [['scripted/alt', 'scripted/default']] })).resolve(SaveChains, PickerMessage.SavedChains({ error: '' }))
      s.expect(Locator.attr('data-fallback', 'scripted/default')).toExist()
      s.click(Locator.attr('data-effort', 'high')).emitted(PickerEvents.Effort({ effort: 'high' }))
    }),
  )

  it.effect('Set as default makes the row in the details what new threads start on, in one press', () =>
    Effect.gen(function* () {
      const codex = agent('codex', null, [{ id: 'gpt-6-sol', source: 'configured', accounts: [], available: true }])
      pickerChannel.publish(facts({ agents: [agent('default'), codex], active: 'choice:codex:gpt-6-sol' }))
      const s = yield* HtmlScene.make(PickerPanel, { scope: '' })
      s.resolve(HtmlCommand.Focus, { found: true })
      s.resolve(LoadDetails, PickerMessage.LoadedDetails({ accounts: [], chains: [], defaults: pickerDefaultsInitial }))
      s.expect(Locator.attr('id', 'picker-default')).toHaveText('Set as default')
      s.click(Locator.attr('id', 'picker-default'))
      const defaults = { ...pickerDefaultsInitial, agent: 'codex', cliModels: { codex: 'gpt-6-sol' } }
      s.expectExact(
        SaveDefault.make({
          writes: [
            { _tag: 'Set', key: 'agent-runtimes.models', value: { codex: 'gpt-6-sol' } },
            { _tag: 'Set', key: 'agent-loop.defaultAgent', value: 'codex' },
          ],
        }),
      ).resolve(SaveDefault, PickerMessage.SavedDefault({ defaults, error: '' }))
      s.expect(Locator.attr('id', 'picker-default')).toHaveText('Default for new threads')
    }),
  )
})
