import { assert, describe, it } from '@effect/vitest'
import { Combobox, ComboboxEvents, Popover, PopoverEvents } from '@effect/ui-kit'
import { HtmlCommand } from '@effect/ui/html'
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import type { AgentInfo } from '@notrecode/agent-loop/contracts'
import { IslandEvents } from '@notrecode/web-plugin'
import { DragRows } from '@notrecode/web-plugin/row-drag'
import { SelectField, SelectFieldEvents } from '@notrecode/web-plugin/select-field'
import { Effect } from 'effect'
import {
  AgentsForm,
  AgentsMessage,
  AgentsNoDeps,
  LoadDirectory,
  LoadEvents,
  LoadUsage,
  PlanRoutes,
  ResetPreset,
  SaveAgent,
  SavePreset,
  SetPresetActive,
} from '../src/ui/agents.ts'

const { accountLabel, distinctNames, draftOf, editedChoice, fallbackGroups } = AgentsForm

/** The CLI model catalog a Claude Code account offers, as `agents.list { includeModels: true }` publishes it. */
const claudeChoices = [
  {
    id: 'opus',
    source: 'discovered' as const,
    accounts: ['claude-work', 'claude-off', 'claude-out', 'claude-remote'],
    available: true,
    efforts: ['high'] as const,
    resolves: 'claude-opus-5-6',
  },
  {
    id: 'claude-opus-5-6',
    source: 'discovered' as const,
    accounts: ['claude-work', 'claude-off', 'claude-out', 'claude-remote'],
    available: true,
    efforts: ['high'] as const,
  },
  {
    id: 'haiku',
    source: 'discovered' as const,
    accounts: ['claude-work', 'claude-off', 'claude-out', 'claude-remote'],
    available: true,
    efforts: ['high'] as const,
    resolves: 'claude-haiku-5-5',
  },
  {
    id: 'claude-haiku-5-5',
    source: 'discovered' as const,
    accounts: ['claude-work', 'claude-off', 'claude-out', 'claude-remote'],
    available: true,
    efforts: ['high'] as const,
  },
]
const agent = (id: string, fields: Partial<AgentInfo>): AgentInfo => ({
  id,
  description: '',
  model: 'scripted/default',
  systemPrompt: '',
  tools: [],
  approvalMode: 'inherit',
  maxSteps: 20,
  isDefault: false,
  ...fields,
})

const agents = [
  agent('default', { name: 'notrecode', description: 'The default coding agent.', isDefault: true }),
  agent('reviewer', {
    name: 'Code reviewer',
    glyph: 'search',
    tone: 2,
    description: 'Names what breaks.',
    reasoningEffort: 'high',
    instructions: 'Rank it.',
    fallbacks: [{ model: 'scripted/fast', enabled: false }],
  }),
  agent('codex', { external: true, available: true, description: 'Codex through `codex exec --json`.' }),
  agent('vibe', { external: true, available: false, description: 'Mistral Vibe through `vibe -p`.' }),
]
const loaded = AgentsMessage.Loaded({
  agents,
  models: [
    { id: 'scripted/default', provider: 'scripted' },
    { id: 'scripted/fast', provider: 'scripted' },
    { id: 'deepseek/flash', provider: 'deepseek' },
  ],
  accounts: [
    { id: 'ds-work', name: 'DeepSeek work', provider: 'deepseek' },
    { id: 'ds-home', name: 'DeepSeek home', provider: 'deepseek' },
  ],
  presets: [
    { id: 'careful', name: 'Careful' },
    { id: 'reviewer', name: 'Reviewer' },
  ],
  presetRows: [
    {
      id: 'careful',
      name: 'Careful',
      description: 'Reads first.',
      instructions: 'Read before you write.',
      source: 'builtin' as const,
      shadows: [],
      active: 'active' as const,
      tools: { allow: ['fs.read'], deny: ['shell.*'] },
      rulesOutsideCli: false,
    },
    {
      id: 'reviewer',
      name: 'Reviewer',
      description: 'Reads.',
      instructions: 'Review.',
      source: 'builtin' as const,
      shadows: [],
      active: 'active' as const,
      tools: 'inherit' as const,
      rulesOutsideCli: false,
    },
    {
      id: 'mine',
      name: 'Mine',
      description: 'A copy.',
      instructions: 'Read before you write.',
      source: 'home' as const,
      shadows: ['builtin'] as const,
      active: 'disabled' as const,
      tools: 'inherit' as const,
      rulesOutsideCli: false,
    },
  ],
  now: 1_000_000,
})
const usage = AgentsMessage.UsageLoaded({ handle: 'reviewer', usage: { total: 0, lastUsedAt: null, threads: [] } })
const claudeRuntime = agent('claude-code', { external: true, available: true, modelChoices: claudeChoices })
const claudeAccount = { id: 'claude-work', name: 'Claude Work', provider: 'claude-code', enabled: true, local: true, signedOut: false }
const claudeLoaded = AgentsMessage.Loaded({ ...loaded, agents: [...agents, claudeRuntime], accounts: [...loaded.accounts, claudeAccount] })
/** The reviewer's switched-on routes, as the editor asks `models.routes` what they would try. */
const reviewerPlan = PlanRoutes.make({ routes: [{ model: 'scripted/default' }] })
const unplanned = AgentsMessage.RoutesPlanned({ plan: null })
/** The button that is a model's whole row: it opens the row on its controls. */
const modelRow = (index: number) => Locator.attr('data-route-toggle', String(index))
const field = (name: string) => Locator.attr('data-agent-field', name)
const rowButton = (handle: string) => Locator.inside(Locator.attr('data-agent-row', handle), Locator.attr('aria-current'))

/** Three models in one list, all switched on: the order the keys and a drag change. */
const three = agent('three', {
  name: 'Three models',
  model: 'scripted/default',
  fallbacks: [{ model: 'scripted/fast' }, { model: 'deepseek/flash', account: 'ds-work' }],
})
/** The same list where the second model runs in Codex: a route only a fallback may run cannot lead. */
const leased = agent('leased', {
  name: 'Fallbacks in a CLI',
  model: 'scripted/default',
  fallbacks: [
    { model: 'scripted/fast', harness: 'codex' },
    { model: 'deepseek/flash', account: 'ds-work' },
  ],
})
/** The same list with its middle model switched off: the plan numbers only the routes it is given. */
const resting = agent('resting', {
  name: 'One switched off',
  model: 'scripted/default',
  fallbacks: [
    { model: 'scripted/fast', enabled: false },
    { model: 'deepseek/flash', account: 'ds-work' },
  ],
})
const withModels = AgentsMessage.Loaded({ ...loaded, agents: [...agents, three, leased, resting] })
/** What opening one of those agents asks: its switched-on routes, as `models.routes` reads them. */
const threePlan = PlanRoutes.make({
  routes: [{ model: 'scripted/default' }, { model: 'scripted/fast' }, { model: 'deepseek/flash', account: 'ds-work' }],
})
/** The list's drag, as the view mounts it: a row is `data-agent-route`, its grip `data-route-grip`. */
const listDrag = DragRows({ row: 'data-agent-route', grip: 'data-route-grip' })
const route = (index: number) => Locator.attr('data-agent-route', String(index))
const routeState = (index: number) => Locator.attr('data-route-state', String(index))
const idleUsage = (handle: string) => AgentsMessage.UsageLoaded({ handle, usage: { total: 0, lastUsedAt: null, threads: [] } })

describe('the Agents panel', () => {
  it('tries only occupied suffixes before accepting a free id for a reserved name', () => {
    for (const name of ['None', 'Inherit']) {
      const base = name.toLowerCase()
      const taken = [base + '-2']
      let reads = 0
      // Fail a nonterminating suffix search on the next read, without a timer.
      Object.defineProperty(taken, 0, {
        get: () => {
          assert.isAtMost(++reads, 2)
          return base + '-2'
        },
      })
      assert.equal(AgentsForm.presetIdOf(name, taken), base + '-3')
      assert.equal(AgentsForm.presetIdOf(name, []), base + '-2')
    }
    assert.equal(AgentsForm.presetIdOf('Docs Writer', []), 'docs-writer')
  })

  // Owner 2026-12-11: a change saved in one place shows everywhere at once. An account turned off or a preset hidden
  // elsewhere left this directory on what it read when it opened.
  it.effect('reads the directory again when an account, a model or an agent setting is written anywhere', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AgentsNoDeps, {})
      s.expectExact(LoadDirectory.make({})).resolve(LoadDirectory, loaded)
      assert.include(s.subscriptions, 'changes')
      s.subscription('changes', AgentsMessage.StoreChanged()).expectExact(LoadDirectory.make({})).resolve(LoadDirectory, loaded)
    }),
  )

  it.effect('lists the loop’s own agents with their count, and an edit to a saved one saves the whole draft', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AgentsNoDeps, {})
      s.expectExact(LoadDirectory.make({})).resolve(LoadDirectory, loaded)
      // Owner round 51: a CLI runtime is a harness, not an agent. The list holds the profiles; the installed harnesses
      // are one row that opens Settings › Harnesses, and one whose CLI is not installed shows nowhere.
      s.expect(Locator.attr('data-agents-count')).toHaveText('2')
      s.expect(Locator.attr('data-agent-row', 'codex')).toBeAbsent()
      s.expect(Locator.attr('data-agent-harnesses', '1')).toHaveText('codex')
      s.click(Locator.attr('data-agent-action', 'harnesses')).emitted(
        IslandEvents.RunCommand({ command: 'settings.section', input: { section: 'plugin:ai-accounts.harnesses' } }),
      )
      s.expect(Locator.attr('data-agent-line', 'reviewer')).toHaveText('scripted/default · high · Names what breaks.')
      s.click(rowButton('reviewer')).expectMount(listDrag)
      s.expectExact(LoadUsage.make({ handle: 'reviewer' }), reviewerPlan)
        .resolve(LoadUsage, usage)
        .resolve(PlanRoutes, unplanned)
      s.expect(Locator.attr('data-agent-facts')).toHaveText('@reviewer · 0 threads')
      // The handle is the identity mentions point at: shown, never editable.
      s.expect(field('handle')).toHaveAttribute('readonly', '')
      s.expect(Locator.attr('data-agent-locked')).toExist()
      s.expect(Locator.attr('data-agent-counter', 'agent-name')).toHaveText('13/60')
      s.expect(Locator.attr('data-agent-save-bar')).toBeAbsent()
      s.type(field('name'), 'Reviewer')
      s.expect(Locator.attr('data-agent-counter', 'agent-name')).toHaveText('8/60')
      s.type(field('instructions'), 'Rank what breaks.')
      s.expect(Locator.attr('data-agent-counter', 'agent-instructions')).toHaveText('17/8,000')
      s.click(Locator.attr('data-agent-glyph-choice', 'bolt'))
      s.expect(Locator.attr('data-agent-save-bar')).toExist()
      const draft = { ...draftOf(agents[1] ?? agent('x', {})), name: 'Reviewer', instructions: 'Rank what breaks.', glyph: 'bolt' as const }
      s.click(Locator.attr('data-agent-action', 'save'))
      s.expectExact(SaveAgent.make({ draft, creating: false })).resolve(SaveAgent, AgentsMessage.Saved({ handle: 'reviewer', created: false }))
      s.expectExact(LoadDirectory.make({}), LoadUsage.make({ handle: 'reviewer' }))
        .resolve(LoadDirectory, loaded)
        .resolve(LoadUsage, usage)
      s.expectMount(listDrag)
      s.expect(Locator.attr('data-agents-notice')).toHaveText('Saved. Threads started from now on run with it.')
    }),
  )

  it.effect('a new agent takes its handle from its name and saves with create, refusing an empty name first', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AgentsNoDeps, {})
      s.expectExact(LoadDirectory.make({})).resolve(LoadDirectory, loaded)
      s.click(Locator.attr('data-agent-action', 'new'))
      s.expectExact(reviewerPlan).resolve(PlanRoutes, unplanned)
      s.expect(field('handle')).toHaveAttribute('readonly', false)
      s.click(Locator.attr('data-agent-action', 'save'))
      s.expect(Locator.attr('data-agent-problem', 'name')).toExist()
      s.type(field('name'), 'Docs Writer')
      s.expect(Locator.attr('data-agent-facts')).toHaveText('@docs-writer · not saved yet')
      s.click(Locator.attr('data-agent-action', 'save'))
      s.expectExact(
        SaveAgent.make({
          draft: {
            handle: '',
            name: 'Docs Writer',
            glyph: '',
            tone: null,
            description: '',
            instructions: '',
            // A new agent starts on the default agent's model: no agent runs on an invisible default.
            routes: [{ model: 'scripted/default', account: null, enabled: true, harness: '' }],
            reasoningEffort: '',
            preset: '',
            harness: '',
            enabled: true,
          },
          creating: true,
        }),
      ).resolve(SaveAgent, AgentsMessage.Failed({ message: '@docs-writer is already an agent' }))
      s.expect(Locator.attr('data-agents-error')).toHaveText('@docs-writer is already an agent')
    }),
  )

  it.effect('its models are an ordered list of routes: add one, pick who pays, move it up, switch one off, save them all', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AgentsNoDeps, {})
      s.expectExact(LoadDirectory.make({})).resolve(LoadDirectory, loaded)
      s.click(rowButton('reviewer')).expectMount(listDrag)
      s.expectExact(LoadUsage.make({ handle: 'reviewer' }), reviewerPlan)
        .resolve(LoadUsage, usage)
        .resolve(PlanRoutes, unplanned)
      const route = (index: number) => Locator.attr('data-agent-route', String(index))
      s.expect(route(0)).toHaveAttribute('data-route-model', 'scripted/default')
      s.expect(route(1)).toHaveAttribute('data-route-enabled', 'false')
      // Add: a model under the account that pays for it; DeepSeek has two accounts, so the row still lets it change.
      s.childEmit(Combobox, 'agent-add-model', ComboboxEvents.Picked({ value: 'ds-work|deepseek/flash', reason: 'item-press' }))
      s.resolve(PlanRoutes, unplanned)
      s.expect(route(2)).toHaveAttribute('data-route-model', 'deepseek/flash')
      // A closed row is only read: the model, who pays, what holds it back. Its controls come with opening it.
      s.expect(Locator.attr('data-route-name', '2')).toHaveText('flash')
      s.expect(Locator.attr('data-route-payer', '2')).toHaveText('DeepSeek work')
      s.expect(Locator.attr('data-route-state', '1')).toHaveText('Off')
      s.expect(Locator.attr('data-route-panel')).toBeAbsent()
      s.click(modelRow(0))
      s.expect(modelRow(0)).toHaveAttribute('aria-expanded', 'true')
      s.expect(Locator.attr('data-route-account', '0')).toBeAbsent()
      s.expect(Locator.attr('data-route-switch', '0')).toBeAbsent()
      s.expect(Locator.attr('data-route-up', '0')).toHaveAttribute('disabled', '')
      s.click(modelRow(2))
      s.expect(Locator.attr('data-route-panel', '0')).toBeAbsent()
      s.expect(Locator.attr('data-route-account-chip', '2')).toHaveText('DeepSeek work')
      s.expect(Locator.attr('data-route-down', '2')).toHaveAttribute('disabled', '')
      s.click(Locator.attr('data-route-up', '2'))
      s.expectHas(HtmlCommand.Focus).resolve(HtmlCommand.Focus, { found: true })
      s.resolve(PlanRoutes, unplanned)
      // The open row is the one that moved, so a second move is one more press.
      s.expect(Locator.attr('data-route-panel', '1')).toExist()
      s.click(modelRow(2))
      s.expect(Locator.attr('data-route-switch', '2')).toHaveText('Switch on')
      s.click(Locator.attr('data-route-switch', '2'))
      s.resolve(PlanRoutes, unplanned)
      s.expect(route(2)).toHaveAttribute('data-route-enabled', 'true')
      s.click(modelRow(1))
      s.click(Locator.attr('data-route-up', '1'))
      s.expectHas(HtmlCommand.Focus).resolve(HtmlCommand.Focus, { found: true })
      s.resolve(PlanRoutes, unplanned)
      s.expect(route(0)).toHaveAttribute('data-route-model', 'deepseek/flash')
      s.click(Locator.attr('data-agent-action', 'save'))
      const draft = {
        ...draftOf(agents[1] ?? agent('x', {})),
        routes: [
          { model: 'deepseek/flash', account: 'ds-work', enabled: true, harness: '' },
          { model: 'scripted/default', account: null, enabled: true, harness: '' },
          { model: 'scripted/fast', account: null, enabled: true, harness: '' },
        ],
      }
      s.expectExact(SaveAgent.make({ draft, creating: false })).resolve(SaveAgent, AgentsMessage.Saved({ handle: 'reviewer', created: false }))
      s.expectExact(LoadDirectory.make({}), LoadUsage.make({ handle: 'reviewer' }))
        .resolve(LoadDirectory, loaded)
        .resolve(LoadUsage, usage)
      // The save reads the directory back, and the editor draws the models again: acknowledge the drag it runs.
      s.expectMount(listDrag)
    }),
  )

  // Owner 2026-12-27: the models read "Tried in order, top to bottom", so a person puts them in that order by dragging a
  // row. A mouse, a pen and a finger drag the same handle; the rows say where the carried one lands, and the plan they
  // show follows at once, before the new one is read.
  it.effect('a model is dragged to another place: the row carried fades, the line shows the place it lands on, and the drop moves it once', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AgentsNoDeps, {})
      s.expectExact(LoadDirectory.make({})).resolve(LoadDirectory, withModels)
      s.click(rowButton('three')).expectMount(listDrag)
      s.expectExact(LoadUsage.make({ handle: 'three' }), threePlan)
        .resolve(LoadUsage, idleUsage('three'))
        .resolve(PlanRoutes, unplanned)
      // Carried over the first place: the row fades, the line shows above row 0, nothing is asked and nothing moved.
      s.mounted(DragRows, { _tag: 'Over', id: '2', index: 0 })
      s.expect(route(2)).toHaveAttribute('data-dragging', '')
      s.expect(route(0)).toHaveAttribute('data-drop-edge', 'before')
      s.expect(route(0)).toHaveAttribute('data-route-model', 'scripted/default')
      s.expectNone()
      // The drop draws the new order at once and asks the plan once for it.
      s.mounted(DragRows, { _tag: 'Drop', id: '2', index: 0 })
        .expectExact(
          PlanRoutes.make({
            routes: [{ model: 'deepseek/flash', account: 'ds-work' }, { model: 'scripted/default' }, { model: 'scripted/fast' }],
          }),
        )
        .resolve(PlanRoutes, unplanned)
      s.expect(route(0)).toHaveAttribute('data-route-model', 'deepseek/flash')
      s.expect(route(0)).toHaveAttribute('data-route-enabled', 'true')
      s.expect(route(1)).toHaveAttribute('data-route-model', 'scripted/default')
      s.expect(route(2)).toHaveAttribute('data-dragging', false)
      s.expect(route(0)).toHaveAttribute('data-drop-edge', false)
    }),
  )

  it.effect('the rows say where they land at once: the plan a drop makes shows before it is read again', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AgentsNoDeps, {})
      s.expectExact(LoadDirectory.make({})).resolve(LoadDirectory, withModels)
      s.click(rowButton('three')).expectMount(listDrag)
      // The first model is out of credit until a time; the two after it are the calls it would make.
      s.expectExact(LoadUsage.make({ handle: 'three' }), threePlan)
        .resolve(LoadUsage, idleUsage('three'))
        .resolve(
          PlanRoutes,
          AgentsMessage.RoutesPlanned({
            plan: {
              attempts: [
                { model: 'scripted/fast', account: null, route: 1, left: 64, until: null },
                { model: 'deepseek/flash', account: 'ds-work', route: 2, left: null, until: null },
              ],
              skipped: [{ model: 'scripted/default', account: 'ds-work', route: 0, reason: 'spent', until: 1_000_000 + 3_600_000 }],
            },
          }),
        )
      s.expect(routeState(0)).toHaveText(/^Limit reached until/u)
      s.expect(routeState(1)).toHaveText('Runs next')
      // Dropped at the top, the models that follow take the plan with them, before any answer.
      s.mounted(DragRows, { _tag: 'Drop', id: '2', index: 0 }).expectExact(
        PlanRoutes.make({
          routes: [{ model: 'deepseek/flash', account: 'ds-work' }, { model: 'scripted/default' }, { model: 'scripted/fast' }],
        }),
      )
      s.expect(routeState(0)).toHaveText('Runs next')
      s.expect(routeState(1)).toHaveText(/^Limit reached until/u)
      s.expect(routeState(2)).toHaveText('Ready')
      s.resolve(PlanRoutes, unplanned)

      // The same with a switched-off model in the list: the plan numbers only the routes it is given, and the rows follow.
      const off = yield* HtmlScene.make(AgentsNoDeps, {})
      off.expectExact(LoadDirectory.make({})).resolve(LoadDirectory, withModels)
      off.click(rowButton('resting')).expectMount(listDrag)
      off
        .expectExact(
          LoadUsage.make({ handle: 'resting' }),
          PlanRoutes.make({ routes: [{ model: 'scripted/default' }, { model: 'deepseek/flash', account: 'ds-work' }] }),
        )
        .resolve(LoadUsage, idleUsage('resting'))
        .resolve(
          PlanRoutes,
          AgentsMessage.RoutesPlanned({
            plan: {
              attempts: [{ model: 'deepseek/flash', account: 'ds-work', route: 1, left: null, until: null }],
              skipped: [{ model: 'scripted/default', account: 'ds-work', route: 0, reason: 'spent', until: 1_000_000 + 3_600_000 }],
            },
          }),
        )
      // Its third model runs at once now: the rows follow the new order and the new plan, before the read answers.
      off
        .mounted(DragRows, { _tag: 'Drop', id: '2', index: 0 })
        .expectExact(PlanRoutes.make({ routes: [{ model: 'deepseek/flash', account: 'ds-work' }, { model: 'scripted/default' }] }))
      off.expect(routeState(0)).toHaveText('Runs next')
      off.expect(routeState(1)).toHaveText(/^Limit reached until/u)
      off.expect(routeState(2)).toHaveText('Off')
      off.resolve(PlanRoutes, unplanned)
    }),
  )

  it.effect('Escape, or a drop where the row already is, keeps the order and asks nothing', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AgentsNoDeps, {})
      s.expectExact(LoadDirectory.make({})).resolve(LoadDirectory, withModels)
      s.click(rowButton('three')).expectMount(listDrag)
      s.expectExact(LoadUsage.make({ handle: 'three' }), threePlan)
        .resolve(LoadUsage, idleUsage('three'))
        .resolve(PlanRoutes, unplanned)
      s.mounted(DragRows, { _tag: 'Over', id: '2', index: 0 })
      s.expect(route(2)).toHaveAttribute('data-dragging', '')
      s.mounted(DragRows, { _tag: 'Cancel' })
      s.expect(route(2)).toHaveAttribute('data-dragging', false)
      s.expect(route(0)).toHaveAttribute('data-drop-edge', false)
      s.expect(route(0)).toHaveAttribute('data-route-model', 'scripted/default')
      // Nothing was edited, so the form still has nothing to save and no Command waits.
      s.expect(Locator.attr('data-agent-save-bar')).toBeAbsent()
      s.expectNone()
      // A drop where the row already is changes nothing either.
      s.mounted(DragRows, { _tag: 'Over', id: '1', index: 1 })
      s.expect(route(0)).toHaveAttribute('data-drop-edge', false)
      s.expect(route(1)).toHaveAttribute('data-drop-edge', false)
      s.expect(route(2)).toHaveAttribute('data-drop-edge', false)
      s.mounted(DragRows, { _tag: 'Drop', id: '1', index: 1 })
      s.expect(route(1)).toHaveAttribute('data-route-model', 'scripted/fast')
      s.expect(Locator.attr('data-agent-save-bar')).toBeAbsent()
      s.expectNone()
    }),
  )

  it.effect('a model that runs in a CLI of its own cannot lead: no line goes on the place, the list names that CLI, and the drop changes nothing', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AgentsNoDeps, {})
      s.expectExact(LoadDirectory.make({})).resolve(LoadDirectory, withModels)
      s.click(rowButton('leased')).expectMount(listDrag)
      s.expectExact(LoadUsage.make({ handle: 'leased' }), threePlan)
        .resolve(LoadUsage, idleUsage('leased'))
        .resolve(PlanRoutes, unplanned)
      // Row 1 runs in Codex: at the top it would lead, which only a fallback may not do.
      s.mounted(DragRows, { _tag: 'Over', id: '1', index: 0 })
      s.expect(route(0)).toHaveAttribute('data-drop-edge', false)
      s.expect(Locator.attr('data-agent-plan', 'refused')).toHaveText('Only a fallback can run in Codex.')
      s.mounted(DragRows, { _tag: 'Drop', id: '1', index: 0 })
      s.expect(route(0)).toHaveAttribute('data-route-model', 'scripted/default')
      s.expect(route(1)).toHaveAttribute('data-route-model', 'scripted/fast')
      s.expectNone()
      // The first row dropped below that one puts it first: refused the same way.
      s.mounted(DragRows, { _tag: 'Over', id: '0', index: 1 })
      s.expect(route(1)).toHaveAttribute('data-drop-edge', false)
      s.expect(Locator.attr('data-agent-plan', 'refused')).toHaveText('Only a fallback can run in Codex.')
      s.mounted(DragRows, { _tag: 'Drop', id: '0', index: 1 })
      s.expect(route(0)).toHaveAttribute('data-route-model', 'scripted/default')
      s.expect(route(1)).toHaveAttribute('data-route-model', 'scripted/fast')
      s.expectNone()
    }),
  )

  it.effect('an open row stays open on its own model when another row is dropped above it', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AgentsNoDeps, {})
      s.expectExact(LoadDirectory.make({})).resolve(LoadDirectory, withModels)
      s.click(rowButton('three')).expectMount(listDrag)
      s.expectExact(LoadUsage.make({ handle: 'three' }), threePlan)
        .resolve(LoadUsage, idleUsage('three'))
        .resolve(PlanRoutes, unplanned)
      s.click(modelRow(2))
      s.expect(Locator.attr('data-route-panel', '2')).toExist()
      s.mounted(DragRows, { _tag: 'Over', id: '0', index: 2 })
      s.mounted(DragRows, { _tag: 'Drop', id: '0', index: 2 })
        .expectExact(
          PlanRoutes.make({
            routes: [{ model: 'scripted/fast' }, { model: 'deepseek/flash', account: 'ds-work' }, { model: 'scripted/default' }],
          }),
        )
        .resolve(PlanRoutes, unplanned)
      // The row that was third is second now, and its controls came with it.
      s.expect(route(1)).toHaveAttribute('data-route-model', 'deepseek/flash')
      s.expect(route(1)).toHaveAttribute('data-open', 'true')
      s.expect(Locator.attr('data-route-panel', '1')).toExist()
      s.expect(Locator.attr('data-route-panel', '2')).toBeAbsent()
    }),
  )

  it.effect('Alt+↓ on a row’s button moves it and focuses it where it landed; Alt+↑ on the first row does nothing', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AgentsNoDeps, {})
      s.expectExact(LoadDirectory.make({})).resolve(LoadDirectory, withModels)
      s.click(rowButton('three')).expectMount(listDrag)
      s.expectExact(LoadUsage.make({ handle: 'three' }), threePlan)
        .resolve(LoadUsage, idleUsage('three'))
        .resolve(PlanRoutes, unplanned)
      s.expect(modelRow(0)).toHaveAttribute('aria-keyshortcuts', 'Alt+ArrowUp Alt+ArrowDown')
      s.keydown(modelRow(0), 'ArrowUp', { alt: true }).expectIgnored()
      s.keydown(modelRow(0), 'ArrowDown', { alt: true })
        .expectDefaultPrevented()
        .expectExact(
          HtmlCommand.Focus,
          PlanRoutes.make({ routes: [{ model: 'scripted/fast' }, { model: 'scripted/default' }, { model: 'deepseek/flash', account: 'ds-work' }] }),
        )
        .resolve(HtmlCommand.Focus, { found: true })
      s.expect(route(0)).toHaveAttribute('data-route-model', 'scripted/fast')
      s.expect(route(1)).toHaveAttribute('data-route-model', 'scripted/default')
      s.resolve(PlanRoutes, unplanned)
    }),
  )

  it.effect('a drag in one panel leaves the other one alone', () =>
    Effect.gen(function* () {
      const one = yield* HtmlScene.make(AgentsNoDeps, {})
      const two = yield* HtmlScene.make(AgentsNoDeps, {})
      one.expectExact(LoadDirectory.make({})).resolve(LoadDirectory, withModels)
      two.expectExact(LoadDirectory.make({})).resolve(LoadDirectory, withModels)
      one.click(rowButton('three')).expectMount(listDrag)
      one
        .expectExact(LoadUsage.make({ handle: 'three' }), threePlan)
        .resolve(LoadUsage, idleUsage('three'))
        .resolve(PlanRoutes, unplanned)
      two.click(rowButton('three')).expectMount(listDrag)
      two
        .expectExact(LoadUsage.make({ handle: 'three' }), threePlan)
        .resolve(LoadUsage, idleUsage('three'))
        .resolve(PlanRoutes, unplanned)
      one.mounted(DragRows, { _tag: 'Over', id: '2', index: 0 })
      one.expect(route(2)).toHaveAttribute('data-dragging', '')
      two.expect(route(2)).toHaveAttribute('data-dragging', false)
      two.expect(route(0)).toHaveAttribute('data-route-model', 'scripted/default')
      two.expect(route(2)).toHaveAttribute('data-route-model', 'deepseek/flash')
    }),
  )

  it.effect('an agent with one model has no grip: there is nothing to reorder', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AgentsNoDeps, {})
      s.expectExact(LoadDirectory.make({})).resolve(LoadDirectory, loaded)
      s.click(rowButton('default'))
      s.expectExact(LoadUsage.make({ handle: 'default' }), reviewerPlan)
        .resolve(LoadUsage, idleUsage('default'))
        .resolve(PlanRoutes, unplanned)
      s.expect(route(0)).toHaveAttribute('data-route-model', 'scripted/default')
      s.expect(Locator.attr('data-route-grip')).toBeAbsent()
    }),
  )

  it.effect('an open row changes its model in place: the account comes with it, a model already in the list is refused', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AgentsNoDeps, {})
      s.expectExact(LoadDirectory.make({})).resolve(LoadDirectory, loaded)
      s.click(rowButton('reviewer')).expectMount(listDrag)
      s.expectExact(LoadUsage.make({ handle: 'reviewer' }), reviewerPlan)
        .resolve(LoadUsage, usage)
        .resolve(PlanRoutes, unplanned)
      s.click(modelRow(0))
      s.expect(Locator.attr('data-agent-action', 'route-model-0')).toHaveText('default')
      s.childEmit(Combobox, 'agent-route-model-0', ComboboxEvents.Picked({ value: 'ds-work|deepseek/flash', reason: 'item-press' }))
      s.resolve(PlanRoutes, unplanned)
      s.expect(Locator.attr('data-agent-route', '0')).toHaveAttribute('data-route-model', 'deepseek/flash')
      s.expect(Locator.attr('data-route-panel', '0')).toExist()
      // Open, its fields name who pays; closed, its own line does.
      s.expect(Locator.attr('data-route-payer', '0')).toBeAbsent()
      s.click(modelRow(0))
      s.expect(Locator.attr('data-route-payer', '0')).toHaveText('DeepSeek work')
      s.expect(Locator.attr('data-agent-route', '1')).toHaveAttribute('data-route-model', 'scripted/fast')
      s.expect(Locator.attr('data-agent-route', '2')).toBeAbsent()
    }),
  )

  // Owner 2026-12-07: "any account for this model, or this model with these accounts, in any order, in this order, or
  // this one account first then the rest". One route, its account chip and popover; the plan line says what runs now.
  it.effect('a route picks who pays: any, several best first, then any other, with the plan naming the next call and a spent account', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AgentsNoDeps, {})
      s.expectExact(LoadDirectory.make({})).resolve(LoadDirectory, loaded)
      s.click(rowButton('reviewer')).expectMount(listDrag)
      s.expectExact(LoadUsage.make({ handle: 'reviewer' }), reviewerPlan)
        .resolve(LoadUsage, usage)
        .resolve(PlanRoutes, unplanned)
      s.childEmit(Combobox, 'agent-add-model', ComboboxEvents.Picked({ value: 'ds-work|deepseek/flash', reason: 'item-press' }))
      s.resolve(PlanRoutes, unplanned)
      const chip = Locator.attr('data-route-account-chip', '2')
      s.click(modelRow(2))
      s.childEmit(Popover, 'route-account-2', PopoverEvents.RequestedOpen({ triggerId: 'route-account-2-chip', reason: 'trigger-press' }))
      s.click(Locator.attr('data-route-account-any', '2'))
      s.resolve(PlanRoutes, unplanned)
      s.expect(chip).toHaveText('Any account')
      s.click(Locator.attr('data-route-account-option', 'ds-work'))
      s.resolve(PlanRoutes, unplanned)
      s.expect(chip).toHaveText('DeepSeek work')
      s.click(Locator.attr('data-route-account-option', 'ds-home'))
      s.resolve(PlanRoutes, unplanned)
      s.expect(chip).toHaveText('DeepSeek work → home')
      s.click(Locator.attr('data-route-account-up', 'ds-home'))
      s.resolve(PlanRoutes, unplanned)
      s.expect(chip).toHaveText('DeepSeek home → work')
      s.click(Locator.attr('data-route-account-toggle', 'order'))
      s.resolve(PlanRoutes, unplanned)
      s.click(Locator.attr('data-route-account-toggle', 'rest'))
      s.expectExact(
        PlanRoutes.make({
          routes: [{ model: 'scripted/default' }, { model: 'deepseek/flash', account: { ids: ['ds-home', 'ds-work'], order: 'best', rest: 'any' } }],
        }),
      ).resolve(
        PlanRoutes,
        AgentsMessage.RoutesPlanned({
          plan: {
            attempts: [
              { model: 'scripted/default', account: null, route: 0, left: null, until: null },
              { model: 'deepseek/flash', account: 'ds-home', route: 1, left: 64, until: null },
            ],
            skipped: [{ model: 'deepseek/flash', account: 'ds-work', route: 1, reason: 'signed out', until: null }],
          },
        }),
      )
      s.expect(chip).toHaveText('DeepSeek home or work, then any')
      s.expect(chip).toHaveAttribute('data-route-warning', 'true')
      s.click(modelRow(2))
      s.expect(Locator.attr('data-route-payer', '2')).toHaveText('DeepSeek home or work, then any')
      // The first row starts the turn; the third still has an account with room, so it is ready to take over.
      s.expect(Locator.attr('data-route-state', '0')).toHaveText('Runs next')
      s.expect(Locator.attr('data-route-state', '2')).toHaveText('Ready')
      s.expect(Locator.attr('data-agent-plan', 'order')).toHaveText('Tried in order, top to bottom.')
    }),
  )

  it('labels and edits an account choice: one id is a pin, nothing checked is any, the defaults stay out of the file', () => {
    const nameOf = (id: string) => ({ a: 'Mathias', b: 'Mine' })[id] ?? id
    assert.strictEqual(accountLabel(null, nameOf), 'Any account')
    assert.strictEqual(accountLabel('a', nameOf), 'Mathias')
    assert.strictEqual(accountLabel({ ids: ['a'], rest: 'any' }, nameOf), 'Mathias, then any')
    assert.strictEqual(accountLabel({ ids: ['a', 'b'] }, nameOf), 'Mathias → Mine')
    assert.strictEqual(accountLabel({ ids: ['a', 'b'], order: 'best' }, nameOf), 'Mathias or Mine')
    assert.deepStrictEqual(editedChoice(null, 'toggle', 'a'), 'a')
    assert.deepStrictEqual(editedChoice('a', 'rest', ''), { ids: ['a'], rest: 'any' })
    assert.deepStrictEqual(editedChoice({ ids: ['a'], rest: 'any' }, 'toggle', 'a'), null)
    assert.deepStrictEqual(editedChoice({ ids: ['a', 'b'] }, 'down', 'a'), { ids: ['b', 'a'] })
    assert.deepStrictEqual(editedChoice({ ids: ['a', 'b'], order: 'best' }, 'toggle', 'b'), 'a')
    assert.deepStrictEqual(editedChoice({ ids: ['a', 'b'] }, 'any', ''), null)
    const short = distinctNames([
      { id: 'm', name: 'OpenCode Go Mathias' },
      { id: 'a', name: 'OpenCode Go Mine' },
    ])
    assert.deepStrictEqual([short.get('m'), short.get('a')], ['Mathias', 'Mine'])
    assert.strictEqual(distinctNames([{ id: 'm', name: 'OpenCode Go Mathias' }]).get('m'), 'OpenCode Go Mathias')
  })

  // Owner round 51: "+ Add a fallback" offered six Mistral ids in one flat list. Every model of every enabled account,
  // grouped by the account that pays (in the main picker's provider order), searchable, and the same model under two
  // accounts is two routes: OpenCode Go Mathias first, Mine second.
  it('the fallback menu groups every model by the account that pays for it, searchable, one route per account', () => {
    const models = [
      { id: 'opencode-go/kimi-k3', provider: 'opencode-go' },
      { id: 'opencode-go/glm-5.3', provider: 'opencode-go' },
      { id: 'mistral/mistral-large-latest', provider: 'mistral' },
      { id: 'scripted/default', provider: 'scripted' },
    ]
    const accounts = [
      { id: 'mistral-1', name: 'Mistral 1', provider: 'mistral' },
      { id: 'go-mathias', name: 'OpenCode Go Mathias', provider: 'opencode-go' },
      { id: 'go-mine', name: 'OpenCode Go Mine', provider: 'opencode-go' },
    ]
    const shape = (groups: ReturnType<typeof fallbackGroups>) => groups.map(group => [group.title, group.rows.map(row => row.value)])
    const runtimes = [{ id: 'claude-code', choices: claudeChoices }]
    const native = fallbackGroups({ models, accounts, runtimes: [], routes: [], query: '' })
    assert.deepStrictEqual(shape(native), [
      ['OpenCode Go Mathias', ['go-mathias|opencode-go/kimi-k3', 'go-mathias|opencode-go/glm-5.3']],
      ['OpenCode Go Mine', ['go-mine|opencode-go/kimi-k3', 'go-mine|opencode-go/glm-5.3']],
      ['Mistral 1', ['mistral-1|mistral/mistral-large-latest']],
      ['scripted', ['|scripted/default']],
    ])
    const cliAccounts = [
      { id: 'claude-work', name: 'Claude Work', provider: null, enabled: true, local: true, signedOut: false },
      { id: 'claude-off', name: 'Claude Off', provider: null, enabled: false, local: true, signedOut: false },
      { id: 'claude-out', name: 'Claude Signed Out', provider: null, enabled: true, local: true, signedOut: true },
      { id: 'claude-remote', name: 'Claude Remote', provider: null, enabled: true, local: false, signedOut: false },
    ]
    // One runtime offers its models under "Any Claude Code account" and each account that is on here and signed in;
    // an off, signed-out or remote account is left out, and a runtime with none of them has no groups at all.
    const withCli = fallbackGroups({ models, accounts: [...accounts, ...cliAccounts], runtimes, routes: [], query: '' })
    assert.deepStrictEqual(shape(withCli), [
      ...shape(native),
      ['Any Claude Code account', ['|claude-code/opus', '|claude-code/haiku']],
      ['Claude Work', ['claude-work|claude-code/opus', 'claude-work|claude-code/haiku']],
    ])
    const cliRows = withCli.at(-2)?.rows ?? []
    assert.deepStrictEqual(cliRows[0], {
      value: '|claude-code/opus',
      model: 'claude-code/opus',
      account: '',
      harness: 'claude-code',
      resolves: 'claude-opus-5-6',
      runner: 'Claude Code',
    })
    const aliasRows = fallbackGroups({
      models,
      accounts: [...accounts, ...cliAccounts],
      runtimes,
      routes: [],
      query: 'haiku-5-5',
    })
    assert.deepStrictEqual(shape(aliasRows), [
      ['Any Claude Code account', ['|claude-code/haiku']],
      ['Claude Work', ['claude-work|claude-code/haiku']],
    ])
    assert.deepStrictEqual(shape(fallbackGroups({ models, accounts: [...accounts, ...cliAccounts], runtimes, routes: [], query: 'haiku 5' })), shape(aliasRows))
    assert.deepStrictEqual(
      shape(
        fallbackGroups({
          models,
          accounts: [...accounts, ...cliAccounts],
          runtimes: [{ id: 'codex', choices: [{ id: 'gpt', accounts: ['claude-off'] }] }],
          routes: [],
          query: '',
        }),
      ),
      shape(native),
      'a runtime whose only account is off lists nothing',
    )
    // Search finds the runtime's name and the account's, and a routed row is left out by its `account|model` value.
    const cliSearch = fallbackGroups({ models, accounts: [...accounts, ...cliAccounts], runtimes, routes: [], query: 'claude code haiku' })
    assert.deepStrictEqual(shape(cliSearch), [
      ['Any Claude Code account', ['|claude-code/haiku']],
      ['Claude Work', ['claude-work|claude-code/haiku']],
    ])
    const cliRouted = fallbackGroups({
      models,
      accounts: [...accounts, ...cliAccounts],
      runtimes,
      routes: [{ model: 'claude-code/haiku', account: null, enabled: true, harness: 'claude-code' }],
      query: '',
    })
    assert.deepStrictEqual(shape(cliRouted), [
      ...shape(native),
      ['Any Claude Code account', ['|claude-code/opus']],
      ['Claude Work', ['claude-work|claude-code/opus', 'claude-work|claude-code/haiku']],
    ])
    const routes = [{ model: 'opencode-go/kimi-k3', account: 'go-mathias', enabled: true, harness: '' }]
    assert.deepStrictEqual(shape(fallbackGroups({ models, accounts, runtimes: [], routes, query: 'KIMI' })), [
      ['OpenCode Go Mine', ['go-mine|opencode-go/kimi-k3']],
    ])
    assert.deepStrictEqual(shape(fallbackGroups({ models, accounts, runtimes: [], routes, query: 'mine glm' })), [
      ['OpenCode Go Mine', ['go-mine|opencode-go/glm-5.3']],
    ])
  })

  it.effect('a CLI fallback saves its harness, "Any Claude Code account" saves no account, and the first row is not offered another CLI', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AgentsNoDeps, {})
      s.expectExact(LoadDirectory.make({})).resolve(LoadDirectory, claudeLoaded)
      s.click(rowButton('reviewer')).expectMount(listDrag)
      s.expectExact(LoadUsage.make({ handle: 'reviewer' }), reviewerPlan)
        .resolve(LoadUsage, usage)
        .resolve(PlanRoutes, unplanned)
      s.expect(Locator.attr('data-agent-add-option', 'claude-work|claude-code/haiku')).toHaveText(/^haiku · claude-haiku-5-5/u)
      s.expect(Locator.attr('data-agent-add-option', 'claude-work|claude-code/haiku')).toHaveAttribute(
        'aria-label',
        'claude-code/haiku · claude-haiku-5-5, Claude Work, runs in Claude Code',
      )
      // A native agent's first row offers no CLI's models: picking one changes nothing.
      s.click(modelRow(0))
      s.childEmit(Combobox, 'agent-route-model-0', ComboboxEvents.Picked({ value: 'claude-work|claude-code/opus', reason: 'item-press' }))
      s.expect(route(0)).toHaveAttribute('data-route-model', 'scripted/default')
      // A fallback may run in another CLI, under one account or any account of it.
      s.childEmit(Combobox, 'agent-add-model', ComboboxEvents.Picked({ value: 'claude-work|claude-code/opus', reason: 'item-press' }))
      s.resolve(PlanRoutes, unplanned)
      s.expect(route(2)).toHaveAttribute('data-route-model', 'claude-code/opus')
      s.expect(route(2)).toHaveAttribute('data-route-enabled', 'true')
      s.expect(Locator.attr('data-route-payer', '2')).toHaveText('Claude Work, runs in Claude Code')
      s.childEmit(Combobox, 'agent-add-model', ComboboxEvents.Picked({ value: '|claude-code/haiku', reason: 'item-press' }))
      s.resolve(PlanRoutes, unplanned)
      s.expect(route(3)).toHaveAttribute('data-route-model', 'claude-code/haiku')
      s.expect(Locator.attr('data-route-payer', '3')).toHaveText('Any Claude Code account')
      s.click(Locator.attr('data-agent-action', 'save'))
      const base = draftOf(agents[1] ?? agent('x', {}))
      const draft = {
        ...base,
        routes: [
          ...base.routes,
          { model: 'claude-code/opus', account: 'claude-work', enabled: true, harness: 'claude-code' },
          { model: 'claude-code/haiku', account: null, enabled: true, harness: 'claude-code' },
        ],
      }
      s.expectExact(SaveAgent.make({ draft, creating: false })).resolve(SaveAgent, AgentsMessage.Saved({ handle: 'reviewer', created: false }))
      assert.deepStrictEqual((AgentsForm.saveInputOf(draft, false).fallbacks ?? []).slice(1), [
        { model: 'claude-code/opus', account: 'claude-work', harness: 'claude-code' },
        { model: 'claude-code/haiku', harness: 'claude-code' },
      ])
      s.expectExact(LoadDirectory.make({}), LoadUsage.make({ handle: 'reviewer' }))
        .resolve(LoadDirectory, claudeLoaded)
        .resolve(LoadUsage, usage)
      s.expectMount(listDrag)
    }),
  )

  // Owner: "ideally its not specific to claude like if i wanna just add ds.41 flash it should work too or astra 6.3". A
  // fallback menu offers any provider's model: a model under the account that pays for it (OpenCode Go), and a CLI's model
  // under any account of that CLI or under one of them. Each pick saves with the harness that runs it, and only then.
  const goAccount = { id: 'go-work', name: 'OpenCode Go Work', provider: 'opencode-go' }
  const codexAccounts = [
    { id: 'codex-work', name: 'Codex Work', provider: 'codex', enabled: true, local: true, signedOut: false },
    { id: 'codex-home', name: 'Codex Home', provider: 'codex', enabled: true, local: true, signedOut: false },
  ]
  const codexRuntime = agent('codex', {
    external: true,
    available: true,
    description: 'Codex through `codex exec --json`.',
    modelChoices: [{ id: 'gpt-6.3-astra', source: 'discovered', accounts: ['codex-work', 'codex-home'], available: true, efforts: ['high'] }],
  })
  const claudeHelper = agent('claude-helper', { name: 'Claude helper', model: 'claude-code/haiku', harness: 'claude-code' })
  const anyProviderLoaded = AgentsMessage.Loaded({
    ...loaded,
    agents: [...agents.filter(entry => entry.id !== 'codex'), codexRuntime, claudeRuntime, claudeHelper],
    models: [...loaded.models, { id: 'opencode-go/deepseek-v4.1-flash', provider: 'opencode-go' }],
    accounts: [...loaded.accounts, goAccount, ...codexAccounts, claudeAccount],
  })
  /** Picks Flash, then Astra under any Codex account, then Astra under one Codex account, and saves the three routes. */
  const anyProviderFallbacks = (handle: string, primary: string) =>
    Effect.gen(function* () {
      const base = draftOf(anyProviderLoaded.agents.find(entry => entry.id === handle) ?? agent(handle, {}))
      const s = yield* HtmlScene.make(AgentsNoDeps, {})
      s.expectExact(LoadDirectory.make({})).resolve(LoadDirectory, anyProviderLoaded)
      s.click(rowButton(handle))
      // The route list drags only from two rows: a one-route agent gets its drag handle with the second row, the first pick.
      if (base.routes.length >= 2) s.expectMount(listDrag)
      // A CLI harness plans no routes (`replan` in the panel): a Claude Code agent loads its usage and no plan.
      const planned = base.harness === ''
      const usage = s
        .expectExact(LoadUsage.make({ handle }), ...(planned ? [PlanRoutes.make({ routes: [{ model: primary }] })] : []))
        .resolve(LoadUsage, idleUsage(handle))
      if (planned) usage.resolve(PlanRoutes, unplanned)
      const flash = 'go-work|opencode-go/deepseek-v4.1-flash'
      const astraAny = '|codex/gpt-6.3-astra'
      const astraNamed = 'codex-work|codex/gpt-6.3-astra'
      const option = (value: string) => Locator.attr('data-agent-add-option', value)
      s.childEmit(Combobox, 'agent-add-model', ComboboxEvents.RequestedInputValue({ inputValue: 'flash', reason: 'input-change' }))
      s.expect(option(flash)).toExist()
      s.expect(option(astraAny)).toBeAbsent()
      s.childEmit(Combobox, 'agent-add-model', ComboboxEvents.Picked({ value: flash, reason: 'item-press' }))
      if (planned) s.resolve(PlanRoutes, unplanned)
      if (base.routes.length < 2) s.expectMount(listDrag)
      s.childEmit(Combobox, 'agent-add-model', ComboboxEvents.RequestedInputValue({ inputValue: 'astra', reason: 'input-change' }))
      s.expect(option(astraAny)).toExist()
      s.expect(option(astraNamed)).toExist()
      s.expect(option(flash)).toBeAbsent()
      s.childEmit(Combobox, 'agent-add-model', ComboboxEvents.Picked({ value: astraAny, reason: 'item-press' }))
      if (planned) s.resolve(PlanRoutes, unplanned)
      s.childEmit(Combobox, 'agent-add-model', ComboboxEvents.RequestedInputValue({ inputValue: 'astra', reason: 'input-change' }))
      s.expect(option(astraNamed)).toExist()
      s.childEmit(Combobox, 'agent-add-model', ComboboxEvents.Picked({ value: astraNamed, reason: 'item-press' }))
      if (planned) s.resolve(PlanRoutes, unplanned)
      s.click(Locator.attr('data-agent-action', 'save'))
      const draft = {
        ...base,
        routes: [
          ...base.routes,
          { model: 'opencode-go/deepseek-v4.1-flash', account: 'go-work', enabled: true, harness: '' },
          { model: 'codex/gpt-6.3-astra', account: null, enabled: true, harness: 'codex' },
          { model: 'codex/gpt-6.3-astra', account: 'codex-work', enabled: true, harness: 'codex' },
        ],
      }
      s.expectExact(SaveAgent.make({ draft, creating: false })).resolve(SaveAgent, AgentsMessage.Saved({ handle, created: false }))
      const saved = AgentsForm.saveInputOf(draft, false).fallbacks ?? []
      assert.deepStrictEqual(saved.slice(-3), [
        { model: 'opencode-go/deepseek-v4.1-flash', account: 'go-work' },
        { model: 'codex/gpt-6.3-astra', harness: 'codex' },
        { model: 'codex/gpt-6.3-astra', account: 'codex-work', harness: 'codex' },
      ])
      // A real server answers with what was just saved: the reload carries the saved fallbacks, not the state before.
      const savedLoaded = AgentsMessage.Loaded({
        ...anyProviderLoaded,
        agents: anyProviderLoaded.agents.map(entry => (entry.id === handle ? { ...entry, fallbacks: saved } : entry)),
      })
      assert.deepStrictEqual(draftOf(savedLoaded.agents.find(entry => entry.id === handle) ?? agent(handle, {})).routes, draft.routes)
      s.expectExact(LoadDirectory.make({}), LoadUsage.make({ handle })).resolve(LoadDirectory, savedLoaded).resolve(LoadUsage, idleUsage(handle))
      // The three picks survive the reload: model and order for each, and who pays where an account is named.
      const picked = base.routes.length
      s.expect(route(picked)).toHaveAttribute('data-route-model', 'opencode-go/deepseek-v4.1-flash')
      // The row names the account that pays; which program runs it is not claimed here.
      s.expect(Locator.attr('data-route-payer', String(picked))).toHaveText(/OpenCode Go Work/u)
      s.expect(route(picked + 1)).toHaveAttribute('data-route-model', 'codex/gpt-6.3-astra')
      s.expect(route(picked + 2)).toHaveAttribute('data-route-model', 'codex/gpt-6.3-astra')
      s.expect(Locator.attr('data-route-payer', String(picked + 2))).toHaveText('Codex Work')
      s.expectMount(listDrag)
    })

  it.effect("a native agent offers any provider's model as a fallback: Flash under its account, Astra under Codex, each saved as its own route", () =>
    anyProviderFallbacks('reviewer', 'scripted/default'),
  )

  it.effect('a Claude Code agent offers the same fallbacks: Flash and Astra are not Claude models, so neither is saved under Claude Code', () =>
    anyProviderFallbacks('claude-helper', 'claude-code/haiku'),
  )

  it.effect('a row whose every attempt rounds to 0% left waits for the earliest reset, and Runs next goes to the first row with room', () =>
    Effect.gen(function* () {
      const limited = agent('limited', { name: 'Limited', model: 'deepseek/flash', fallbacks: [{ model: 'scripted/fast' }] })
      const s = yield* HtmlScene.make(AgentsNoDeps, {})
      s.expectExact(LoadDirectory.make({})).resolve(LoadDirectory, AgentsMessage.Loaded({ ...loaded, agents: [...agents, limited] }))
      s.click(rowButton('limited')).expectMount(listDrag)
      const later = 1_000_000 + 2 * 3_600_000
      const earlier = 1_000_000 + 3_600_000
      const plan = {
        attempts: [
          { model: 'deepseek/flash', account: 'ds-work', route: 0, left: 0.2, until: later },
          { model: 'deepseek/flash', account: 'ds-home', route: 0, left: 0.1, until: earlier },
          { model: 'scripted/fast', account: null, route: 1, left: null, until: null },
        ],
        skipped: [],
      }
      s.expectExact(LoadUsage.make({ handle: 'limited' }), PlanRoutes.make({ routes: [{ model: 'deepseek/flash' }, { model: 'scripted/fast' }] }))
        .resolve(LoadUsage, idleUsage('limited'))
        .resolve(PlanRoutes, AgentsMessage.RoutesPlanned({ plan }))
      const time = new Date(earlier).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      s.expect(routeState(0)).toHaveText(`Limit reached until ${time}`)
      s.expect(routeState(1)).toHaveText('Runs next')
    }),
  )

  // Owner round 51: "Why do we have a default model at all, and why can't I even see it?" The default agent read "The
  // harness default model" while it ran on the installation's model. It shows that model as its own; with none, the
  // editor offers only the picker.
  it.effect('the default agent shows the model it runs on, and an agent with none offers Pick a model', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AgentsNoDeps, {})
      const unset = agent('bare', { name: 'Bare', model: null })
      s.expectExact(LoadDirectory.make({})).resolve(LoadDirectory, AgentsMessage.Loaded({ ...loaded, agents: [...agents, unset] }))
      s.click(rowButton('default'))
      s.expectExact(LoadUsage.make({ handle: 'default' }), reviewerPlan)
        .resolve(PlanRoutes, unplanned)
        .resolve(LoadUsage, AgentsMessage.UsageLoaded({ handle: 'default', usage: { total: 0, lastUsedAt: null, threads: [] } }))
      s.expect(Locator.attr('data-agent-route', '0')).toHaveAttribute('data-route-model', 'scripted/default')
      s.expect(Locator.text('The harness default model')).toBeAbsent()
      s.expect(Locator.attr('data-agent-plan')).toBeAbsent()
      s.click(rowButton('bare'))
      s.expectExact(LoadUsage.make({ handle: 'bare' })).resolve(
        LoadUsage,
        AgentsMessage.UsageLoaded({ handle: 'bare', usage: { total: 0, lastUsedAt: null, threads: [] } }),
      )
      s.expect(Locator.attr('data-agent-route', '0')).toBeAbsent()
      s.expect(Locator.attr('data-agent-action', 'add-model')).toHaveText('Pick a model')
      s.expect(Locator.attr('data-agent-plan')).toHaveText('Default model: default')
      s.expect(Locator.text('Harness', { exact: true })).toExist()
      s.expect(Locator.attr('data-agent-line', 'bare')).toHaveText('Pick a model')
    }),
  )

  it.effect('a profile picks the harness that runs it: notrecode, or an installed CLI', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AgentsNoDeps, {})
      s.expectExact(LoadDirectory.make({})).resolve(LoadDirectory, loaded)
      s.click(rowButton('reviewer')).expectMount(listDrag)
      s.expectExact(LoadUsage.make({ handle: 'reviewer' }), reviewerPlan)
        .resolve(LoadUsage, usage)
        .resolve(PlanRoutes, unplanned)
      // The primary model's row holds the agent's harness, so the form has no second control for it.
      s.expect(Locator.text('Harness', { exact: true })).toBeAbsent()
      s.click(modelRow(0))
      s.childEmit(SelectField, 'agent-harness', SelectFieldEvents.Changed({ value: 'codex' }))
      s.click(modelRow(0))
      s.expect(Locator.attr('data-route-payer', '0')).toHaveText('Scripted, runs in Codex')
      s.click(Locator.attr('data-agent-action', 'save'))
      s.expectExact(SaveAgent.make({ draft: { ...draftOf(agents[1] ?? agent('x', {})), harness: 'codex' }, creating: false })).resolve(
        SaveAgent,
        AgentsMessage.Saved({ handle: 'reviewer', created: false }),
      )
      s.expectExact(LoadDirectory.make({}), LoadUsage.make({ handle: 'reviewer' }))
        .resolve(LoadDirectory, loaded)
        .resolve(LoadUsage, usage)
      // The save reads the directory back, and the editor draws the models again: acknowledge the drag it runs.
      s.expectMount(listDrag)
    }),
  )

  it.effect('with nothing to start on, each row says why and the sentence above leads to the sign-in when one would help', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AgentsNoDeps, {})
      s.expectExact(LoadDirectory.make({})).resolve(LoadDirectory, loaded)
      s.click(rowButton('reviewer')).expectMount(listDrag)
      const skip = (account: string, reason: string, until: number | null = null) => ({ model: 'deepseek/flash', account, route: 0, reason, until })
      const planned = (skipped: ReadonlyArray<ReturnType<typeof skip>>) => AgentsMessage.RoutesPlanned({ plan: { attempts: [], skipped } })
      s.expectExact(LoadUsage.make({ handle: 'reviewer' }), reviewerPlan)
        .resolve(LoadUsage, usage)
        .resolve(PlanRoutes, planned([skip('ds-home', 'spent'), skip('ds-work', 'signed out')]))
      s.expect(Locator.attr('data-agent-plan')).toHaveText('Nothing can run now.Sign in to DeepSeek work')
      s.expect(Locator.attr('data-route-state', '0')).toHaveText('Limit reached')
      s.expect(Locator.attr('data-agent-plan-sign-in')).toHaveText('Sign in to DeepSeek work')
      s.click(Locator.attr('data-agent-plan-sign-in')).emitted(
        IslandEvents.RunCommand({ command: 'settings.section', input: { section: 'plugin:ai-accounts.accounts' } }),
      )
      // Signing in would not help a spent account: the row's own reason is all there is to say.
      s.click(modelRow(1))
      s.click(Locator.attr('data-route-switch', '1'))
      // Tomorrow but within a day (the page reads the clock at 1_000_000): the hour alone, so a phone row keeps one line.
      const back = 1_000_000 + 24 * 3_600_000 - 60_000
      s.resolve(PlanRoutes, planned([skip('ds-home', 'spent', back)]))
      s.expect(Locator.attr('data-route-state', '0')).toHaveText(
        `Limit reached until ${new Date(back).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`,
      )
      s.expect(Locator.attr('data-agent-plan')).toHaveText('Nothing can run now.')
      s.expect(Locator.attr('data-agent-plan-sign-in')).toBeAbsent()
    }),
  )

  // Asks h9f7052q and sfp94rvk: a fallback names the harness that runs it, and the plan counts it like any other route.
  it.effect('a fallback picks its own harness: the model moves into that CLI’s namespace and the plan reads it with the others', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AgentsNoDeps, {})
      s.expectExact(LoadDirectory.make({})).resolve(LoadDirectory, loaded)
      s.click(rowButton('reviewer')).expectMount(listDrag)
      s.expectExact(LoadUsage.make({ handle: 'reviewer' }), reviewerPlan)
        .resolve(LoadUsage, usage)
        .resolve(PlanRoutes, AgentsMessage.RoutesPlanned({ plan: { attempts: [], skipped: [] } }))
      s.click(modelRow(1))
      s.click(Locator.attr('data-route-switch', '1'))
      s.expectExact(PlanRoutes.make({ routes: [{ model: 'scripted/default' }, { model: 'scripted/fast' }] })).resolve(
        PlanRoutes,
        AgentsMessage.RoutesPlanned({ plan: { attempts: [], skipped: [] } }),
      )
      s.childEmit(SelectField, 'route-harness-1', SelectFieldEvents.Changed({ value: 'codex' }))
      s.expectExact(PlanRoutes.make({ routes: [{ model: 'scripted/default' }, { model: 'codex/fast' }] })).resolve(
        PlanRoutes,
        AgentsMessage.RoutesPlanned({ plan: { attempts: [{ model: 'codex/fast', account: null, route: 1, left: null, until: null }], skipped: [] } }),
      )
      s.expect(Locator.attr('data-route-state', '1')).toHaveText('Runs next')
      // The agent's own harness runs the first model, so a model with another one cannot take that place.
      s.expect(Locator.attr('data-route-up', '1')).toHaveAttribute('disabled', '')
      s.expect(Locator.attr('data-route-pinned', '1')).toHaveText('Only a fallback can run in Codex.')
      s.click(modelRow(0))
      s.expect(Locator.attr('data-route-payer', '1')).toHaveText('Codex')
      s.expect(Locator.attr('data-route-down', '0')).toHaveAttribute('disabled', '')
      s.click(Locator.attr('data-agent-action', 'save'))
      const base = draftOf(agents[1] ?? agent('x', {}))
      const routes = [
        base.routes[0] ?? { model: '', account: null, enabled: true, harness: '' },
        { model: 'codex/fast', account: null, enabled: true, harness: 'codex' },
      ]
      s.expectExact(SaveAgent.make({ draft: { ...base, routes }, creating: false })).resolve(
        SaveAgent,
        AgentsMessage.Saved({ handle: 'reviewer', created: false }),
      )
      s.expectExact(LoadDirectory.make({}), LoadUsage.make({ handle: 'reviewer' }))
        .resolve(LoadDirectory, loaded)
        .resolve(LoadUsage, usage)
      // The save reads the directory back, and the editor draws the models again: acknowledge the drag it runs.
      s.expectMount(listDrag)
      assert.deepStrictEqual(AgentsForm.saveInputOf({ ...base, routes }, false).fallbacks, [{ model: 'codex/fast', harness: 'codex' }])
    }),
  )

  it.effect('a fallback that leaves its CLI is the model a key pays for again, and removing the first model lets the next one lead', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AgentsNoDeps, {})
      s.expectExact(LoadDirectory.make({})).resolve(LoadDirectory, loaded)
      s.click(rowButton('reviewer')).expectMount(listDrag)
      s.expectExact(LoadUsage.make({ handle: 'reviewer' }), reviewerPlan)
        .resolve(LoadUsage, usage)
        .resolve(PlanRoutes, unplanned)
      const route = (index: number) => Locator.attr('data-agent-route', String(index))
      s.click(modelRow(1))
      s.childEmit(SelectField, 'route-harness-1', SelectFieldEvents.Changed({ value: 'codex' }))
      s.expect(route(1)).toHaveAttribute('data-route-model', 'codex/fast')
      s.childEmit(SelectField, 'route-harness-1', SelectFieldEvents.Changed({ value: '' }))
      s.expect(route(1)).toHaveAttribute('data-route-model', 'scripted/fast')
      // Only the CLI's own model is left: the agent itself runs in that CLI from then on.
      s.childEmit(SelectField, 'route-harness-1', SelectFieldEvents.Changed({ value: 'codex' }))
      s.click(modelRow(0))
      s.click(Locator.attr('data-route-remove', '0'))
      s.expectHas(HtmlCommand.Focus).resolve(HtmlCommand.Focus, { found: true })
      s.resolve(PlanRoutes, unplanned)
      s.expect(route(0)).toHaveAttribute('data-route-model', 'codex/fast')
      s.expect(route(0)).toHaveAttribute('data-route-enabled', 'true')
      s.expect(Locator.attr('data-route-panel')).toBeAbsent()
      s.click(Locator.attr('data-agent-action', 'save'))
      const base = draftOf(agents[1] ?? agent('x', {}))
      const routes = [{ model: 'codex/fast', account: null, enabled: true, harness: '' }]
      s.expectExact(SaveAgent.make({ draft: { ...base, routes, harness: 'codex' }, creating: false })).resolve(
        SaveAgent,
        AgentsMessage.Saved({ handle: 'reviewer', created: false }),
      )
      s.expectExact(LoadDirectory.make({}), LoadUsage.make({ handle: 'reviewer' }))
        .resolve(LoadDirectory, loaded)
        .resolve(LoadUsage, usage)
      // The save reads the directory back, and the editor draws the models again: acknowledge the drag it runs.
      s.expectMount(listDrag)
    }),
  )

  it.effect('Start thread asks the page for a new thread that runs the agent', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AgentsNoDeps, {})
      s.expectExact(LoadDirectory.make({})).resolve(LoadDirectory, loaded)
      s.click(rowButton('reviewer')).expectMount(listDrag)
      s.expectExact(LoadUsage.make({ handle: 'reviewer' }), reviewerPlan)
        .resolve(LoadUsage, usage)
        .resolve(PlanRoutes, unplanned)
      s.click(Locator.attr('data-agent-action', 'start')).emitted(IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: '', agent: 'reviewer' } }))
    }),
  )

  it.effect('two panels keep their own selection and edits', () =>
    Effect.gen(function* () {
      const one = yield* HtmlScene.make(AgentsNoDeps, {})
      const two = yield* HtmlScene.make(AgentsNoDeps, {})
      one.expectExact(LoadDirectory.make({})).resolve(LoadDirectory, loaded)
      two.expectExact(LoadDirectory.make({})).resolve(LoadDirectory, loaded)
      one.click(rowButton('reviewer')).expectMount(listDrag)
      one
        .expectExact(LoadUsage.make({ handle: 'reviewer' }), reviewerPlan)
        .resolve(LoadUsage, usage)
        .resolve(PlanRoutes, unplanned)
      one.type(field('name'), 'Changed')
      one.expect(Locator.attr('data-agent-save-bar')).toExist()
      two.expect(Locator.attr('data-agents-welcome')).toExist()
      two.expect(Locator.attr('data-agent-row', 'reviewer')).toHaveAttribute('data-selected', 'false')
    }),
  )

  it.effect('Tool presets: a built-in edits into a home copy through update, a new one through create, and Reset deletes the copy', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AgentsNoDeps, {})
      s.expectExact(LoadDirectory.make({})).resolve(LoadDirectory, loaded)
      s.click(rowButton('reviewer')).expectMount(listDrag)
      s.expectExact(LoadUsage.make({ handle: 'reviewer' }), reviewerPlan)
        .resolve(LoadUsage, usage)
        .resolve(PlanRoutes, unplanned)
      s.click(Locator.attr('data-agent-tab', 'presets'))
      // The list says where each preset comes from and which one a person edited.
      s.expect(Locator.inside(Locator.attr('data-preset', 'careful'), Locator.attr('data-preset-badge', 'builtin'))).toHaveText('Built in')
      s.expect(Locator.inside(Locator.attr('data-preset', 'mine'), Locator.attr('data-preset-badge', 'edited'))).toHaveText('Hidden')
      s.expect(Locator.attr('data-preset-list')).toHaveText(/Careful/)
      // Editing a built-in writes a copy: the same update every other channel calls.
      s.click(Locator.attr('data-preset-open', 'careful'))
      s.expect(Locator.attr('data-agent-facts')).toHaveText('Editing it writes your copy; the built-in stays the default')
      s.type(Locator.attr('data-agent-field', 'preset-name'), 'Cautious')
      s.click(Locator.attr('data-preset-action', 'save'))
      s.expectExact(
        SavePreset.make({
          id: 'careful',
          creating: false,
          draft: { name: 'Cautious', description: 'Reads first.', allow: 'fs.read', deny: 'shell.*' },
          tools: { allow: ['fs.read'], deny: ['shell.*'] },
          instructions: 'Read before you write.',
        }),
      ).resolve(SavePreset, AgentsMessage.FinishedPreset({ notice: 'Saved Cautious.' }))
      s.expectExact(LoadDirectory.make({})).resolve(
        LoadDirectory,
        AgentsMessage.Loaded({
          ...loaded,
          presetRows: loaded.presetRows.map(row => (row.id === 'careful' ? { ...row, source: 'home' as const, shadows: ['builtin' as const] } : row)),
        }),
      )
      // Reset deletes the copy, so the built-in shows again; a hidden preset is one Enable away.
      s.click(Locator.attr('data-preset-action', 'reset'))
      s.expectExact(ResetPreset.make({ id: 'careful' })).resolve(ResetPreset, AgentsMessage.FinishedPreset({ notice: 'Reset careful to the builtin version.' }))
      s.expectExact(LoadDirectory.make({})).resolve(LoadDirectory, loaded)
      s.click(Locator.attr('data-preset-back'))
      s.click(Locator.attr('data-preset-action', 'enable-mine'))
      s.expectExact(SetPresetActive.make({ id: 'mine', active: true })).resolve(
        SetPresetActive,
        AgentsMessage.FinishedPreset({ notice: 'mine is a choice again.' }),
      )
      s.expectExact(LoadDirectory.make({})).resolve(LoadDirectory, loaded)
      // A new preset is created with an id from its name, in the same list the pickers read.
      s.click(Locator.attr('data-preset-action', 'new'))
      s.type(Locator.attr('data-agent-field', 'preset-name'), 'Docs Writer')
      s.type(Locator.attr('data-agent-field', 'preset-allow'), 'fs.read\nfs.grep')
      s.click(Locator.attr('data-preset-action', 'save'))
      s.expectExact(
        SavePreset.make({
          id: 'docs-writer',
          creating: true,
          draft: { name: 'Docs Writer', description: '', allow: 'fs.read\nfs.grep', deny: '' },
          tools: { allow: ['fs.read', 'fs.grep'] },
          instructions: '',
        }),
      ).resolve(SavePreset, AgentsMessage.FinishedPreset({ notice: 'Created Docs Writer.' }))
      s.expectExact(LoadDirectory.make({})).resolve(LoadDirectory, loaded)
    }),
  )

  it.effect('threads or history that could not be read say why on their tab, and Retry waits again', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AgentsNoDeps, {})
      s.resolve(LoadDirectory, loaded).click(rowButton('reviewer')).expectMount(listDrag).resolve(PlanRoutes, unplanned)
      const handle = 'reviewer'
      s.resolve(LoadUsage, AgentsMessage.UsageFailed({ handle, message: 'boom' }))
      s.click(Locator.attr('data-agent-tab', 'threads'))
      s.expect(Locator.text('Reading the threads…')).toExist()
      s.resolve(LoadUsage, AgentsMessage.UsageFailed({ handle, message: 'boom' }))
      s.expect(HtmlLocator.role('alert')).toHaveText(/^Couldn’t read the threads\. They are kept\.\s*Boom\.\s*Retry$/u)
      s.expect(Locator.text('Reading the threads…')).toBeAbsent()
      s.click(HtmlLocator.role('button', { name: 'Retry' })).expectExact(LoadUsage.make({ handle }))
      s.expect(Locator.text('Reading the threads…')).toExist()
      s.resolve(LoadUsage, usage)
      s.expect(Locator.attr('data-agent-threads-empty')).toExist()

      s.click(Locator.attr('data-agent-tab', 'events'))
      s.expect(Locator.text('Reading the history…')).toExist()
      s.resolve(LoadEvents, AgentsMessage.EventsFailed({ handle, message: 'boom' }))
      s.expect(HtmlLocator.role('alert')).toHaveText(/^Couldn’t read the history\. It is kept\.\s*Boom\.\s*Retry$/u)
      s.expect(Locator.text('Reading the history…')).toBeAbsent()
      s.click(HtmlLocator.role('button', { name: 'Retry' })).expectExact(LoadEvents.make({ handle }))
      s.expect(Locator.text('Reading the history…')).toExist()
      s.resolve(LoadEvents, AgentsMessage.EventsFailed({ handle, message: 'boom' }))
    }),
  )
})
